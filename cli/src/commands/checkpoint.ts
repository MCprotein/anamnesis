import { setTimeout as delay } from "node:timers/promises";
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
	idleWakesPaused,
	recordWake,
	unproductiveCount,
	writeCheckpointSessionState,
} from "../core/checkpoint_state.js";
import {
	acquireWaitLock,
	processIsAlive,
	releaseWaitLock,
	type WaitLock,
	waitLockPath,
} from "../core/checkpoint_wait_lock.js";
import { supportedIsoDuration } from "../core/work_policy.js";
import { parseIsoDurationMilliseconds } from "../core/work_reconciliation.js";
import { resolveWorkStateRoot } from "../core/work_storage.js";
import { sha256 } from "../util/hash.js";
import {
	CHECKPOINT_CLIENT_KEY,
	CHECKPOINT_RECHECK_LINE,
	checkpointWaitCommand,
	sessionWorkState,
} from "./checkpoint_hook.js";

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
	const rows = CHECKPOINT_FIELDS.filter(
		(field) => field !== CheckpointField.Prompt,
	).map(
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
	WokeIdlePaused: "woke_idle_paused",
	WokeWorkWaiting: "woke_work_waiting",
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
	const sleep =
		input.sleep ?? ((ms: number) => delay(ms).then(() => undefined));
	const before = resolveCheckpointPolicy(input.project_root, env).policy;
	if (!before.enabled) {
		return {
			status: CheckpointWaitStatus.Disabled,
			output: null,
			lock_path: null,
		};
	}
	const durationMs = input.for_duration
		? parseWaitDuration(input.for_duration)
		: parseIsoDurationMilliseconds(before.interval);
	const state = resolveWorkStateRoot(input.project_root, input.state_root);
	const key = input.session_id
		? checkpointSessionKey(CHECKPOINT_CLIENT_KEY, input.session_id)
		: null;
	const session = key
		? readCheckpointSessionState(state.state_root, key)
		: null;
	const progressNow = (): string =>
		checkpointProgressFingerprint({
			project_root: input.project_root,
			ledger_head: input.session_id
				? sessionWorkState(
						{
							project_root: input.project_root,
							state_root: input.state_root,
							client: "claude-code",
						},
						input.session_id,
					).ledger_head
				: null,
		});
	const startProgress = progressNow();
	if (input.session_id && session) {
		const count = unproductiveCount(session, startProgress);
		if (count >= before.max_unproductive) {
			return {
				status: CheckpointWaitStatus.Paused,
				output: `anamnesis checkpoint: paused after ${count} held stops without progress; no timer started.`,
				lock_path: null,
			};
		}
	}
	const lockPath = waitLockPath(
		ensureCheckpointStateDir(state.state_root),
		key,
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
	const now = new Date(clock()).toISOString();
	const progress = progressNow();
	const current =
		(key ? readCheckpointSessionState(state.state_root, key) : null) ??
		newCheckpointSessionState(now);
	const next = recordWake(current, {
		now,
		prompt_hash: sha256(after.prompt),
		progress,
		start_progress: startProgress,
	});
	if (key) {
		writeCheckpointSessionState(state.state_root, key, {
			...next,
			checked_at: now,
			next_probe_at: new Date(
				clock() + parseIsoDurationMilliseconds(after.interval),
			).toISOString(),
		});
	}
	const workStop = input.session_id
		? sessionWorkState(
				{
					project_root: input.project_root,
					state_root: input.state_root,
					client: "claude-code",
				},
				input.session_id,
			).stop_reason
		: null;
	const idle = idleWakesPaused(next, progress, after.max_idle_wakes);
	const status = workStop
		? CheckpointWaitStatus.WokeWorkWaiting
		: idle
			? CheckpointWaitStatus.WokeIdlePaused
			: CheckpointWaitStatus.Woke;
	const lastLine =
		status === CheckpointWaitStatus.WokeWorkWaiting
			? "anamnesis checkpoint: the linked Work is closed or waits for the user; no next timer."
			: status === CheckpointWaitStatus.WokeIdlePaused
				? `anamnesis checkpoint: paused: no progress for ${next.idle_wakes} wakes; no next timer.`
				: `To wait again, run \`${checkpointWaitCommand(input.session_id, input.for_duration)}\` in the background and stop.`;
	return {
		status,
		output: [
			`anamnesis checkpoint (wake timer, ${input.for_duration ?? after.interval}): run this check now, then continue or wait again.`,
			CHECKPOINT_RECHECK_LINE,
			after.prompt.trimEnd(),
			lastLine,
		].join("\n"),
		lock_path: lockPath,
	};
}
