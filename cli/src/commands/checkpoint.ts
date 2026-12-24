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
import {
	type CheckpointProgress,
	checkpointProgress,
} from "../core/checkpoint_progress.js";
import {
	type CheckpointSessionState,
	type CheckpointSessionTarget,
	ensureCheckpointStateDir,
	idleWakesPaused,
	markWakeDue,
	newCheckpointSessionState,
	pausedCheckpointState,
	readCheckpointSessionState,
	recordWake,
	resolveCheckpointSession,
	resumedCheckpointState,
	unproductiveCount,
	writeCheckpointSessionState,
} from "../core/checkpoint_state.js";
import {
	acquireWaitLock,
	processIsAlive,
	releaseWaitLock,
	stopWaitLock,
	type WaitLock,
	waitLockPath,
} from "../core/checkpoint_wait_lock.js";
import { supportedIsoDuration } from "../core/work_policy.js";
import { parseIsoDurationMilliseconds } from "../core/work_reconciliation.js";
import { resolveWorkStateRoot } from "../core/work_storage.js";
import { sha256 } from "../util/hash.js";
import {
	CHECKPOINT_BRIEFING_LINE,
	CHECKPOINT_CLIENT_KEY,
	CHECKPOINT_RECHECK_LINE,
	CHECKPOINT_SCOPE_LINE,
	checkpointItemsLines,
	checkpointWaitCommand,
	sessionWorkState,
} from "./checkpoint_hook.js";

export interface CheckpointSessionView {
	session_id: string | null;
	paused: boolean;
	next_probe_at: string;
	idle_wakes: number;
	max_idle_wakes: number;
	unproductive_count: number;
	max_unproductive: number;
}

export interface CheckpointShowResult {
	schema_version: "anamnesis.checkpoint-show.v1";
	policy: CheckpointPolicy;
	sources: CheckpointSources;
	prompt_hash: string;
	session: CheckpointSessionView | null;
}

export interface CheckpointTargetInput {
	state_root?: string;
	session_id?: string | null;
}

function checkpointTarget(
	projectRoot: string,
	input: CheckpointTargetInput,
): { state_root: string; target: CheckpointSessionTarget } {
	const stateRoot = resolveWorkStateRoot(
		projectRoot,
		input.state_root,
	).state_root;
	return {
		state_root: stateRoot,
		target: resolveCheckpointSession(
			stateRoot,
			CHECKPOINT_CLIENT_KEY,
			input.session_id ?? null,
		),
	};
}

function sessionView(
	target: CheckpointSessionTarget,
	state: CheckpointSessionState,
	policy: CheckpointPolicy,
): CheckpointSessionView {
	return {
		session_id: target.session_id,
		paused: state.paused,
		next_probe_at: state.next_probe_at,
		idle_wakes: state.idle_wakes,
		max_idle_wakes: policy.max_idle_wakes,
		unproductive_count: state.unproductive_count,
		max_unproductive: policy.max_unproductive,
	};
}

export function showCheckpoint(
	projectRoot: string,
	env: NodeJS.ProcessEnv = process.env,
	input: CheckpointTargetInput = {},
): CheckpointShowResult {
	const resolved = resolveCheckpointPolicy(projectRoot, env);
	const { state_root, target } = checkpointTarget(projectRoot, input);
	const state = readCheckpointSessionState(state_root, target.key);
	return {
		schema_version: "anamnesis.checkpoint-show.v1",
		policy: resolved.policy,
		sources: resolved.sources,
		prompt_hash: sha256(resolved.policy.prompt),
		session: state ? sessionView(target, state, resolved.policy) : null,
	};
}

function sessionLabel(sessionId: string | null): string {
	return sessionId ? `session ${sessionId}` : "project (no session)";
}

export function formatCheckpointShow(result: CheckpointShowResult): string {
	const width = Math.max(...CHECKPOINT_FIELDS.map((field) => field.length));
	const rows = CHECKPOINT_FIELDS.filter(
		(field) => field !== CheckpointField.Prompt,
	).map(
		(field) =>
			`  ${field.padEnd(width)}  ${String(result.policy[field])}  (${result.sources[field]})`,
	);
	const session = result.session;
	const sessionRows = session
		? [
				`state of ${sessionLabel(session.session_id)}`,
				`  paused             ${session.paused}`,
				`  next wake          ${session.next_probe_at}`,
				`  idle wakes         ${session.idle_wakes}/${session.max_idle_wakes}`,
				`  unproductive stops ${session.unproductive_count}/${session.max_unproductive}`,
			]
		: ["state: no session recorded yet"];
	return [
		"anamnesis checkpoint",
		...rows,
		`  ${"prompt".padEnd(width)}  (${result.sources.prompt}, ${result.policy.prompt.length} chars, ${result.prompt_hash.slice(0, 19)})`,
		...result.policy.prompt
			.trimEnd()
			.split("\n")
			.map((line) => `    ${line}`),
		...sessionRows,
	].join("\n");
}

export interface CheckpointPauseInput extends CheckpointTargetInput {
	project_root: string;
	env?: NodeJS.ProcessEnv;
	now?: string;
	is_alive?: (pid: number) => boolean;
	is_wait_process?: (pid: number) => boolean;
	signal?: (pid: number) => void;
}

export interface CheckpointPauseResult {
	session_id: string | null;
	paused: boolean;
	stopped_wait_pid: number | null;
	output: string;
}

export function pauseCheckpoint(
	input: CheckpointPauseInput,
): CheckpointPauseResult {
	const now = input.now ?? new Date().toISOString();
	const { state_root, target } = checkpointTarget(input.project_root, input);
	const current =
		readCheckpointSessionState(state_root, target.key) ??
		newCheckpointSessionState(now);
	writeCheckpointSessionState(state_root, target.key, {
		...pausedCheckpointState(current, now),
		session_id: target.session_id,
	});
	const stopped = stopWaitLock({
		lock_path: waitLockPath(ensureCheckpointStateDir(state_root), target.key),
		session_id: target.session_id,
		now_ms: Date.parse(now),
		is_alive: input.is_alive,
		is_wait_process: input.is_wait_process,
		signal: input.signal,
	});
	return {
		session_id: target.session_id,
		paused: true,
		stopped_wait_pid: stopped?.signaled ? stopped.pid : null,
		output: [
			`anamnesis checkpoint: paused ${sessionLabel(target.session_id)}.`,
			stopped?.signaled
				? `Stopped the running wait timer (pid ${stopped.pid}).`
				: stopped
					? `Removed the wait lock of pid ${stopped.pid} without a signal, because the process could not be confirmed as a checkpoint wait. That wait can wake once more; it then sees the pause and prints nothing.`
					: "No running wait timer.",
			"Run `anamnesis checkpoint resume` to start again.",
		].join("\n"),
	};
}

export function resumeCheckpoint(
	input: CheckpointPauseInput,
): CheckpointPauseResult {
	const now = input.now ?? new Date().toISOString();
	const env = input.env ?? process.env;
	const policy = resolveCheckpointPolicy(input.project_root, env).policy;
	const { state_root, target } = checkpointTarget(input.project_root, input);
	const current =
		readCheckpointSessionState(state_root, target.key) ??
		newCheckpointSessionState(now);
	writeCheckpointSessionState(state_root, target.key, {
		...resumedCheckpointState(current, now),
		session_id: target.session_id,
	});
	const lines = [
		`anamnesis checkpoint: resumed ${sessionLabel(target.session_id)}; idle and unproductive counts are 0.`,
	];
	if (policy.enabled && policy.wake_timer) {
		lines.push(
			`To wait again, run \`${checkpointWaitCommand(target.session_id, null)}\` in the background and stop.`,
		);
	}
	return {
		session_id: target.session_id,
		paused: false,
		stopped_wait_pid: null,
		output: lines.join("\n"),
	};
}

export const CheckpointWaitStatus = {
	Disabled: "disabled",
	Paused: "paused",
	UserPaused: "user_paused",
	IdlePaused: "idle_paused",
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
	progress?: () => CheckpointProgress;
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

export const CHECKPOINT_WAKE_DUE_LINE =
	"the check is due now. The checkpoint hook adds the check text after your next tool call, so run a tool now (for example the wait command below, when one is shown). Then do the check, report it to the user, and continue the task if work that you can do now remains.";

const USER_PAUSED_LINE =
	"anamnesis checkpoint: paused by `anamnesis checkpoint pause`; no timer started.";

function idlePausedLine(idleWakes: number): string {
	return `anamnesis checkpoint: paused: no progress for ${idleWakes} wakes; no next timer.`;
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
	const { state_root, target } = checkpointTarget(input.project_root, input);
	const sessionId = target.session_id;
	const workState = (): ReturnType<typeof sessionWorkState> | null =>
		sessionId
			? sessionWorkState(
					{
						project_root: input.project_root,
						state_root: input.state_root,
						client: "claude-code",
					},
					sessionId,
				)
			: null;
	const progressNow =
		input.progress ??
		((): CheckpointProgress =>
			checkpointProgress({
				project_root: input.project_root,
				ledger_head: workState()?.ledger_head ?? null,
			}));
	const session = readCheckpointSessionState(state_root, target.key);
	if (session?.paused) {
		return {
			status: CheckpointWaitStatus.UserPaused,
			output: USER_PAUSED_LINE,
			lock_path: null,
		};
	}
	const startProgress = progressNow();
	if (session) {
		const count = unproductiveCount(session, startProgress);
		if (count >= before.max_unproductive) {
			return {
				status: CheckpointWaitStatus.Paused,
				output: `anamnesis checkpoint: paused after ${count} held stops without progress; no timer started.`,
				lock_path: null,
			};
		}
		if (idleWakesPaused(session, startProgress, before.max_idle_wakes)) {
			return {
				status: CheckpointWaitStatus.IdlePaused,
				output: idlePausedLine(session.idle_wakes),
				lock_path: null,
			};
		}
	}
	const lockPath = waitLockPath(
		ensureCheckpointStateDir(state_root),
		target.key,
	);
	const record: WaitLock = {
		pid,
		session_id: sessionId,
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
		readCheckpointSessionState(state_root, target.key) ??
		newCheckpointSessionState(now);
	if (current.paused) {
		return {
			status: CheckpointWaitStatus.UserPaused,
			output: null,
			lock_path: lockPath,
		};
	}
	// comment: the PostToolBatch hook reads only session state, so a project-key wait still prints the check and records it here.
	const next = sessionId
		? markWakeDue(current, {
				now,
				progress,
				start_progress: startProgress,
			})
		: {
				...recordWake(current, {
					now,
					prompt_hash: sha256(after.prompt),
					progress,
					start_progress: startProgress,
				}),
				checked_at: now,
				next_probe_at: new Date(
					clock() + parseIsoDurationMilliseconds(after.interval),
				).toISOString(),
			};
	writeCheckpointSessionState(state_root, target.key, {
		...next,
		session_id: sessionId,
	});
	const workStop = workState()?.stop_reason ?? null;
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
				? idlePausedLine(next.idle_wakes)
				: `To wait again, run \`${checkpointWaitCommand(sessionId, input.for_duration)}\` in the background and stop.`;
	if (sessionId) {
		return {
			status,
			output: [
				`anamnesis checkpoint (wake timer, ${input.for_duration ?? after.interval}): ${CHECKPOINT_WAKE_DUE_LINE}`,
				lastLine,
			].join("\n"),
			lock_path: lockPath,
		};
	}
	return {
		status,
		output: [
			`anamnesis checkpoint (wake timer, ${input.for_duration ?? after.interval}): run this check now, report the result to the user, then continue or wait again.`,
			CHECKPOINT_RECHECK_LINE,
			after.prompt.trimEnd(),
			...checkpointItemsLines(after),
			CHECKPOINT_BRIEFING_LINE,
			CHECKPOINT_SCOPE_LINE,
			lastLine,
		].join("\n"),
		lock_path: lockPath,
	};
}
