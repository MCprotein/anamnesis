import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { sha256 } from "../util/hash.js";

import { accountHome, nightPath, readNight } from "./night_state.js";

export interface NightTarget {
	root: string;
	handle: string;
	sender: string;
	senderIncarnationId: string;
	senderPaneKey: string;
	incarnationId: string;
	tabId: string;
	leafId: string;
	paneKey: string;
	orcaSessionId: string;
}

type Row = Record<string, unknown>;

export class OrcaReadError extends Error {}
function orca(...args: string[]): Row {
	const command =
		process.env.ORCA_CLI_COMMAND ||
		(process.env.ORCA_DEV_REPO_ROOT
			? "orca-dev"
			: process.platform === "linux"
				? "orca-ide"
				: "orca");
	try {
		const response = JSON.parse(
			execFileSync(command, [...args, "--json"], {
				encoding: "utf8",
				timeout: 5000,
				stdio: ["ignore", "pipe", "pipe"],
			}),
		);
		if (response.ok !== true || !response.result)
			throw new Error("Orca request failed");
		return response.result;
	} catch (error) {
		if (args[1] === "show" || args[1] === "list")
			throw new OrcaReadError("Orca status unavailable");
		throw error;
	}
}

function required(value: unknown): string {
	if (typeof value !== "string" || !value.trim())
		throw new Error("Missing Orca identity");
	return value;
}

function terminal(handle: string): Row {
	const row = orca("terminal", "show", "--terminal", handle).terminal as Row;
	if (
		row.handle !== handle ||
		row.connected !== true ||
		row.orphaned !== false ||
		row.writable !== true ||
		row.agentWait != null
	)
		throw new Error("Orca terminal unavailable");
	return row;
}

function inspect(root: string, handle: string) {
	const sender = required(process.env.ORCA_TERMINAL_HANDLE);
	if (sender === required(handle))
		throw new Error("Night mode requires a separate coordinator");
	const coordinator = terminal(sender);
	const senderIncarnationId = required(coordinator.incarnationId);
	const senderPaneKey = `${required(coordinator.tabId)}:${required(coordinator.leafId)}`;
	const row = terminal(handle);
	const incarnationId = required(row.incarnationId);
	const tabId = required(row.tabId);
	const leafId = required(row.leafId);
	const paneKey = `${tabId}:${leafId}`;
	const path = realpathSync(root);
	if (
		senderPaneKey === paneKey ||
		row.agentIdentity !== "codex" ||
		realpathSync(required(row.worktreePath)) !== path
	)
		throw new Error("Unexpected Orca target");
	const listing = orca("agent", "list");
	const matches = (listing.agents as Row[]).filter(
		(a) =>
			a.kind === "terminal" &&
			a.worktreeId === required(row.worktreeId) &&
			a.paneKey === paneKey,
	);
	const agent = matches[0];
	if (
		listing.truncated ||
		matches.length !== 1 ||
		!agent ||
		agent.agent !== "codex" ||
		(agent.state !== "working" && agent.state !== "done")
	)
		throw new Error("No unique active Codex agent");
	const target: NightTarget = {
		root: path,
		handle,
		sender,
		senderIncarnationId,
		senderPaneKey,
		incarnationId,
		tabId,
		leafId,
		paneKey,
		orcaSessionId: required(agent.orcaSessionId),
	};
	return { target, agent };
}

export function bindNightTerminal(root: string, handle: string): NightTarget {
	return inspect(root, handle).target;
}

// Reuse only the exact pair explicitly authorized for this session and Work.
export function recoverNightTerminal(
	root: string,
	session: string,
	work: string,
) {
	const prior = readNight(nightPath(session));
	if (
		!prior?.terminal ||
		prior.root !== root ||
		prior.accountHome !== accountHome() ||
		prior.work !== work ||
		(!prior.reason && prior.until > Date.now())
	)
		return;
	if (!prior.binding || prior.pending || prior.expecting !== undefined)
		throw new Error(
			"기존 Watch 연결을 안전하게 복구할 수 없습니다. 이전 전달 상태와 --terminal 대상을 확인하세요.",
		);
	const target = bindNightTerminal(root, prior.terminal);
	if (sha256(JSON.stringify(target)) !== prior.binding)
		throw new Error("Orca identity changed. --terminal 대상을 확인하세요.");
	return { target, id: prior.id };
}

export function wakeNightTerminal(
	target: NightTarget,
	digest: string,
	message: string,
	canSend: () => boolean = () => true,
	onReceipt?: (id: string) => void,
	onSuperseded?: (status: ReturnType<typeof observeNightTerminal>) => void,
): boolean {
	try {
		const status = observeNightTerminal(target);
		if (status.working || sha256(status.message) !== digest) {
			onSuperseded?.(status);
			return false;
		}
		if (!canSend()) return false;
		const receipt = orca(
			"orchestration",
			"send",
			"--from",
			target.sender,
			"--to",
			target.handle,
			"--type",
			"handoff",
			"--delivery",
			"immediate",
			"--subject",
			"Codex Work night mode",
			"--body",
			message,
		);
		const id = required(
			receipt.messageId ??
				(receipt.message as Row | undefined)?.id ??
				receipt.id,
		);
		onReceipt?.(id);
		return true;
	} catch {
		// Delivery may already have occurred when the CLI times out.
		return false;
	}
}

// Inspect the exact coordinator and worker again. Never use a stale listing.
export function observeNightTerminal(target: NightTarget) {
	const current = inspect(target.root, target.handle);
	if (!isDeepStrictEqual(current.target, target))
		throw new Error("Orca identity changed");
	const a = current.agent;
	if (a.state === "working")
		return {
			working: true as const,
			digest:
				typeof a.lastAssistantMessage === "string"
					? sha256(a.lastAssistantMessage.trim())
					: undefined,
		};
	if (a.outcome !== undefined && a.outcome !== "success")
		throw new Error("Unsuccessful turn");
	return {
		working: false as const,
		message: required(a.lastAssistantMessage).trim(),
	};
}

export function handledHandoff(target: NightTarget, id: string) {
	const rows = orca(
		"orchestration",
		"inbox",
		"--terminal",
		target.handle,
		"--limit",
		"10",
	).messages;
	return (
		Array.isArray(rows) &&
		rows.some(
			(r) =>
				r?.id === id &&
				r.handled === true &&
				r.type === "handoff" &&
				r.from === target.sender &&
				r.to === target.handle,
		)
	);
}
