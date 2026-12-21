import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { accountHome, changeNight, nightPath } from "./night_state.js";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sha256 } from "../util/hash.js";
import {
	bindNightTerminal,
	recoverNightTerminal,
	handledHandoff,
	wakeNightTerminal,
} from "./night_orca.js";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
const run = vi.mocked(execFileSync);
const digest = sha256("ready");
let agent: Record<string, unknown>;
let terminal: Record<string, unknown>;
let sent: string[][];
beforeEach(() => {
	vi.stubEnv("ORCA_TERMINAL_HANDLE", "term_sender");
	sent = [];
	terminal = {
		connected: true,
		writable: true,
		orphaned: false,
		worktreeId: "w",
		worktreePath: process.cwd(),
		tabId: "tab",
		leafId: "leaf",
		agentIdentity: "codex",
		incarnationId: "one",
	};
	agent = {
		kind: "terminal",
		worktreeId: "w",
		paneKey: "tab:leaf",
		agent: "codex",
		orcaSessionId: "session",
		state: "done",
		lastAssistantMessage: " ready\n",
	};
	run.mockImplementation((_, args) => {
		const argv = args as string[];
		const handle = argv[3];
		if (argv[0] === "orchestration") sent.push(argv);
		return JSON.stringify({
			ok: true,
			result:
				argv[0] === "terminal"
					? {
							terminal: {
								...terminal,
								leafId: handle === "term_sender" ? "other" : terminal.leafId,
								handle,
								incarnationId:
									handle === "term_sender" ? "one" : terminal.incarnationId,
							},
						}
					: argv[0] === "agent"
						? { agents: [agent] }
						: { messageId: "receipt" },
		});
	});
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetAllMocks();
});
const bind = () => bindNightTerminal(".", "term_worker");

it("delivers only after the bound worker finishes the matching turn", () => {
	agent.state = "working";
	const target = bind();
	expect(wakeNightTerminal(target, digest, "continue")).toBe(false);
	agent.state = "done";
	expect(wakeNightTerminal(target, digest, "continue")).toBe(true);
	expect(sent).toEqual([
		[
			"orchestration",
			"send",
			"--from",
			"term_sender",
			"--to",
			"term_worker",
			"--type",
			"handoff",
			"--delivery",
			"immediate",
			"--subject",
			"Codex Work night mode",
			"--body",
			"continue",
			"--json",
		],
	]);
});
it("rejects a missing or self coordinator", () => {
	expect(() => bindNightTerminal(".", "term_sender")).toThrow();
	vi.stubEnv("ORCA_TERMINAL_HANDLE", undefined);
	expect(bind).toThrow();
	expect(run).not.toHaveBeenCalled();
});
it.each([
	{ state: "waiting" },
	{ outcome: "failed" },
	{ lastAssistantMessage: "different" },
	{ orcaSessionId: "new" },
	{ paneKey: "other" },
	{ agent: "claude" },
])("refuses agent change %j", (change) => {
	const target = bind();
	Object.assign(agent, change);
	expect(wakeNightTerminal(target, digest, "continue")).toBe(false);
	expect(sent).toEqual([]);
});
it.each([
	{ incarnationId: "new" },
	{ worktreePath: "/" },
	{ agentWait: {} },
	{ writable: false },
])("refuses terminal change %j", (change) => {
	const target = bind();
	Object.assign(terminal, change);
	expect(wakeNightTerminal(target, digest, "continue")).toBe(false);
	expect(sent).toEqual([]);
});
it("does not retry an uncertain send", () => {
	const target = bind();
	const original = run.getMockImplementation()!;
	run.mockImplementation((cmd, args, options) => {
		if ((args as string[])[0] === "orchestration") throw new Error("timeout");
		return original(cmd, args, options);
	});
	expect(wakeNightTerminal(target, digest, "continue")).toBe(false);
	expect(run).toHaveBeenCalledTimes(7);
});
it("rechecks cancellation after inspecting Orca", () => {
	const target = bind();
	expect(wakeNightTerminal(target, digest, "continue", () => false)).toBe(
		false,
	);
	expect(sent).toEqual([]);
});

it("requires the same handled handoff before accepting hookless activity", () => {
	const target = bind();
	let id = "";
	expect(
		wakeNightTerminal(
			target,
			digest,
			"continue",
			() => true,
			(value) => {
				id = value;
			},
		),
	).toBe(true);
	expect(id).toBe("receipt");
	const row = {
		id,
		type: "handoff",
		handled: true,
		from: target.sender,
		to: target.handle,
	};
	for (const patch of [
		{ handled: false },
		{ id: "other" },
		{ to: "other" },
		{ from: "other" },
		{ type: "status" },
		{},
	]) {
		run.mockReturnValueOnce(
			JSON.stringify({
				ok: true,
				result: { messages: [{ ...row, ...patch }] },
			}),
		);
		expect(handledHandoff(target, id)).toBe(!Object.keys(patch).length);
	}
});

it("recovers only a previously authorized, freshly verified terminal pair", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "night-recover-"));
	vi.stubEnv("HOME", home);
	try {
		const target = bind();
		const id = randomUUID();
		const file = nightPath("session");
		expect(file.startsWith(home + "/")).toBe(true);
		const prior = {
			root: target.root,
			accountHome: accountHome(),
			id,
			work: "w",
			terminal: target.handle,
			binding: sha256(JSON.stringify(target)),
			until: 1,
			holds: 0,
			wakes: 0,
			progress: "",
			stalled: 0,
		};
		changeNight(file, () => [prior, null]);
		const recover = () => recoverNightTerminal(target.root, "session", "w");
		expect(recoverNightTerminal(target.root, "other", "w")).toBeUndefined();
		expect(
			recoverNightTerminal(target.root, "session", "other"),
		).toBeUndefined();
		expect(recover()).toEqual({ id, target });
		terminal.incarnationId = "changed";
		expect(recover).toThrow("identity changed");
		changeNight(file, () => [{ ...prior, expecting: 1 }, null]);
		expect(recover).toThrow("전달 상태");
		expect(sent).toEqual([]);
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});
