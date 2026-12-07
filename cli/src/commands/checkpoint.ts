import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
	CHECKPOINT_FIELDS,
	CheckpointField,
	type CheckpointPolicy,
} from "../core/checkpoint_config.js";
import {
	type CheckpointSources,
	resolveCheckpointPolicy,
} from "../core/checkpoint_policy.js";
import { checkpointProgressFingerprint } from "../core/checkpoint_progress.js";
import {
	checkpointSessionKey,
	ensureCheckpointStateDir,
	newCheckpointSessionState,
	readCheckpointSessionState,
	recordCheckpoint,
	writeCheckpointSessionState,
} from "../core/checkpoint_state.js";
import { supportedIsoDuration } from "../core/work_policy.js";
import { parseIsoDurationMilliseconds } from "../core/work_reconciliation.js";
import { resolveWorkStateRoot } from "../core/work_storage.js";
import { sha256 } from "../util/hash.js";
import { CHECKPOINT_CLIENT_KEY, sessionLedgerHead } from "./checkpoint_hook.js";

export interface CheckpointShowResult {
	schema_version: "anamnesis.checkpoint-show.v1";
	policy: CheckpointPolicy;
	sources: CheckpointSources;
	prompt_hash: string;
}

export function showCheckpoint(
	projectRoot: string,
	env: NodeJS.ProcessEnv = process.env,
): CheckpointShowResult {
	const resolved = resolveCheckpointPolicy(projectRoot, env);
	return {
		schema_version: "anamnesis.checkpoint-show.v1",
		policy: resolved.policy,
		sources: resolved.sources,
		prompt_hash: sha256(resolved.policy.prompt),
	};
}

export function formatCheckpointShow(result: CheckpointShowResult): string {
	const width = Math.max(...CHECKPOINT_FIELDS.map((field) => field.length));
	const rows = CHECKPOINT_FIELDS.filter((field) => field !== CheckpointField.Prompt).map(
		(field) =>
			`  ${field.padEnd(width)}  ${String(result.policy[field])}  (${result.sources[field]})`,
	);
	return [
		"anamnesis checkpoint",
		...rows,
		`  ${"prompt".padEnd(width)}  (${result.sources.prompt}, ${result.policy.prompt.length} chars, ${result.prompt_hash.slice(0, 19)})`,
		...result.policy.prompt
			.trimEnd()
			.split("\n")
			.map((line) => `    ${line}`),
	].join("\n");
}

export const CheckpointWaitStatus = {
	Disabled: "disabled",
	Paused: "paused",
	AlreadyRunning: "already_running",
	Woke: "woke",
	DisabledAfterWake: "disabled_after_wake",
} as const;
export type CheckpointWaitStatus =
	(typeof CheckpointWaitStatus)[keyof typeof CheckpointWaitStatus];

export interface CheckpointWaitInput {
	project_root: string;
	state_root?: string;
	session_id: string | null;
	for_duration: string | null;
	env?: NodeJS.ProcessEnv;
	clock?: () => number;
	sleep?: (ms: number) => Promise<void>;
	pid?: number;
	is_alive?: (pid: number) => boolean;
}

export interface CheckpointWaitResult {
	status: CheckpointWaitStatus;
	output: string | null;
	lock_path: string | null;
}

const waitLockSchema = z
	.object({
		pid: z.number().int().positive(),
		session_id: z.string().nullable(),
		started_at: z.string(),
		duration_ms: z.number().int().positive(),
	})
	.strict();
type WaitLock = z.infer<typeof waitLockSchema>;

export function parseWaitDuration(value: string): number {
	if (!supportedIsoDuration.safeParse(value).success) {
		throw new Error(`--for must be an ISO duration such as PT20M: ${value}`);
	}
	return parseIsoDurationMilliseconds(value);
}

export async function waitCheckpoint(
	input: CheckpointWaitInput,
): Promise<CheckpointWaitResult> {
	const env = input.env ?? process.env;
	const clock = input.clock ?? Date.now;
	const pid = input.pid ?? process.pid;
	const isAlive = input.is_alive ?? processIsAlive;
	const sleep = input.sleep ?? ((ms: number) => delay(ms).then(() => undefined));
	const before = resolveCheckpointPolicy(input.project_root, env).policy;
	if (!before.enabled) {
		return { status: CheckpointWaitStatus.Disabled, output: null, lock_path: null };
	}
	const durationMs = input.for_duration
		? parseWaitDuration(input.for_duration)
		: parseIsoDurationMilliseconds(before.interval);
	const state = resolveWorkStateRoot(input.project_root, input.state_root);
	const key = input.session_id
		? checkpointSessionKey(CHECKPOINT_CLIENT_KEY, input.session_id)
		: null;
	if (key) {
		const session = readCheckpointSessionState(state.state_root, key);
		if (session && session.unproductive_count >= before.max_unproductive) {
			return {
				status: CheckpointWaitStatus.Paused,
				output: `anamnesis checkpoint: paused after ${session.unproductive_count} checks without progress; no timer started.`,
				lock_path: null,
			};
		}
	}
	const lockPath = path.join(
		ensureCheckpointStateDir(state.state_root),
		`wait-${key ?? "project"}.lock`,
	);
	const record: WaitLock = {
		pid,
		session_id: input.session_id,
		started_at: new Date(clock()).toISOString(),
		duration_ms: durationMs,
	};
	const held = acquireWaitLock(lockPath, record, clock(), isAlive);
	if (held) {
		const owner = held.holder
			? `pid ${held.holder.pid}, since ${held.holder.started_at}`
			: "lock file unreadable";
		return {
			status: CheckpointWaitStatus.AlreadyRunning,
			output: `anamnesis checkpoint: a wait timer is already running (${owner}); no second timer started.`,
			lock_path: lockPath,
		};
	}
	try {
		await sleep(durationMs);
	} finally {
		releaseWaitLock(lockPath, record);
	}
	const after = resolveCheckpointPolicy(input.project_root, env).policy;
	if (!after.enabled) {
		return {
			status: CheckpointWaitStatus.DisabledAfterWake,
			output: null,
			lock_path: lockPath,
		};
	}
	if (input.session_id && key) {
		const now = new Date(clock()).toISOString();
		const current =
			readCheckpointSessionState(state.state_root, key) ??
			newCheckpointSessionState(now);
		const next = recordCheckpoint(current, {
			now,
			progress: checkpointProgressFingerprint({
				project_root: input.project_root,
				ledger_head: sessionLedgerHead(
					{
						project_root: input.project_root,
						state_root: input.state_root,
						client: "claude-code",
					},
					input.session_id,
				),
			}),
			prompt_hash: sha256(after.prompt),
		});
		writeCheckpointSessionState(state.state_root, key, {
			...next,
			checked_at: now,
			next_probe_at: new Date(
				clock() + parseIsoDurationMilliseconds(after.interval),
			).toISOString(),
		});
	}
	return {
		status: CheckpointWaitStatus.Woke,
		output: [
			`anamnesis checkpoint (wake timer, ${input.for_duration ?? after.interval}): run this check now, then continue or wait again.`,
			after.prompt.trimEnd(),
		].join("\n"),
		lock_path: lockPath,
	};
}

export interface WaitLockHeld {
	holder: WaitLock | null;
}

export function acquireWaitLock(
	lockPath: string,
	record: WaitLock,
	nowMs: number,
	isAlive: (pid: number) => boolean,
): WaitLockHeld | null {
	const temp = `${lockPath}.${record.pid}.${nowMs}.tmp`;
	fs.writeFileSync(temp, `${JSON.stringify(record)}\n`, "utf8");
	try {
		for (let attempt = 0; attempt < 2; attempt += 1) {
			try {
				// comment: link fails when the lock exists, so a complete lock file appears in one step.
				fs.linkSync(temp, lockPath);
				return null;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const holder = readWaitLock(lockPath);
			const stale = holder
				? waitLockIsStale(holder, nowMs, isAlive)
				: unreadableLockIsStale(lockPath, nowMs, record.duration_ms);
			if (!stale) return { holder };
			fs.rmSync(lockPath, { force: true });
		}
		return { holder: readWaitLock(lockPath) };
	} finally {
		fs.rmSync(temp, { force: true });
	}
}

function unreadableLockIsStale(
	lockPath: string,
	nowMs: number,
	durationMs: number,
): boolean {
	try {
		return nowMs - fs.statSync(lockPath).mtimeMs > durationMs * 2;
	} catch {
		return true;
	}
}

export function waitLockIsStale(
	holder: WaitLock,
	nowMs: number,
	isAlive: (pid: number) => boolean,
): boolean {
	const startedMs = Date.parse(holder.started_at);
	return (
		!isAlive(holder.pid) ||
		!Number.isFinite(startedMs) ||
		nowMs - startedMs > holder.duration_ms * 2
	);
}

function readWaitLock(lockPath: string): WaitLock | null {
	try {
		const parsed = waitLockSchema.safeParse(
			JSON.parse(fs.readFileSync(lockPath, "utf8")),
		);
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

function releaseWaitLock(lockPath: string, record: WaitLock): void {
	const holder = readWaitLock(lockPath);
	if (
		holder &&
		holder.pid === record.pid &&
		holder.started_at === record.started_at
	) {
		fs.rmSync(lockPath, { force: true });
	}
}

function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
