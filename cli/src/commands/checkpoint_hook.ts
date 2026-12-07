import {
	type CheckpointPolicy,
	checkpointIntervalMs,
} from "../core/checkpoint_config.js";
import {
	type CheckpointLocation,
	resolveCheckpointLocation,
} from "../core/checkpoint_location.js";
import { resolveCheckpointPolicy } from "../core/checkpoint_policy.js";
import {
	type CheckpointProgress,
	checkpointProgress,
} from "../core/checkpoint_progress.js";
import {
	type CheckpointSessionState,
	checkpointDue,
	checkpointSessionKey,
	checkpointStateDir,
	ensureCheckpointStateDir,
	idleWakesPaused,
	newCheckpointSessionState,
	readCheckpointSessionState,
	rearmUsed,
	recordCheckpoint,
	recordStopBlock,
	sameBlockProgress,
	unproductiveCount,
	writeCheckpointSessionState,
} from "../core/checkpoint_state.js";
import { stopLockPath, withStopLock } from "../core/checkpoint_stop_lock.js";
import { hasLiveWaitLock, waitLockPath } from "../core/checkpoint_wait_lock.js";
import { readWorkCursor } from "../core/work_cursor.js";
import { readWorkLedger } from "../core/work_ledger.js";
import {
	foldWorkProjection,
	type WorkProjection,
} from "../core/work_projection.js";
import { sha256 } from "../util/hash.js";
import { workLocations } from "./work_command_input.js";
import {
	deriveWorkHookCursorId,
	handleWorkPostToolBoundary,
	type WorkHookClient,
	type WorkHookResult,
} from "./work_hook.js";

export const CHECKPOINT_CLIENT_KEY = "claude";
const DISABLED_PROBE_MS = 5 * 60_000;
const MAX_STABLE_ID_LENGTH = 512;

export const CheckpointBatchStatus = {
	Injected: "injected",
	NotDue: "not_due",
	Disabled: "disabled",
	Paused: "paused",
	Unavailable: "unavailable",
} as const;
export type CheckpointBatchStatus =
	(typeof CheckpointBatchStatus)[keyof typeof CheckpointBatchStatus];

export const CheckpointStopDecision = {
	Block: "block",
	Allow: "allow",
} as const;
export type CheckpointStopDecision =
	(typeof CheckpointStopDecision)[keyof typeof CheckpointStopDecision];

export const CheckpointStopReason = {
	Blocked: "blocked",
	InvalidPayload: "invalid_payload",
	StopHookActive: "stop_hook_active",
	EndsWithQuestion: "ends_with_question",
	Disabled: "disabled",
	StopContinueOff: "stop_continue_off",
	WorkNotOpen: "work_not_open",
	WaitingForUser: "waiting_for_user",
	AlreadyBlockedThisTurn: "already_blocked_this_turn",
	StopInProgress: "stop_in_progress",
	UntrackedLimit: "untracked_progress_limit",
	SameProgress: "same_progress",
	Unproductive: "unproductive_limit",
	Paused: "paused",
	RearmTimer: "rearm_timer",
	WithinInterval: "within_interval",
	Unavailable: "unavailable",
} as const;
export type CheckpointStopReason =
	(typeof CheckpointStopReason)[keyof typeof CheckpointStopReason];

export interface CheckpointHookInput {
	project_root: string;
	state_root?: string;
	client: WorkHookClient;
	payload: unknown;
	now?: string;
	env?: NodeJS.ProcessEnv;
	progress?: (ledgerHead: string | null) => CheckpointProgress;
}

export interface CheckpointBatchResult {
	schema_version: "anamnesis.checkpoint-batch-result.v1";
	checkpoint: CheckpointBatchStatus;
	work: WorkHookResult | null;
	context: string | null;
}

export interface CheckpointStopResult {
	schema_version: "anamnesis.checkpoint-stop-result.v1";
	decision: CheckpointStopDecision;
	reason: CheckpointStopReason;
	block_reason: string | null;
}

interface SessionContext {
	location: CheckpointLocation;
	key: string;
	sessionId: string;
}

export function handleCheckpointPostToolBatch(
	input: CheckpointHookInput,
): CheckpointBatchResult {
	const payload = objectPayload(input.payload);
	const events = Array.isArray(payload?.events) ? payload.events : [];
	let work: WorkHookResult | null = null;
	if (events.length > 0) {
		try {
			work = handleWorkPostToolBoundary(input);
		} catch {
			work = null;
		}
	}
	const checkpoint = evaluateBatchCheckpoint(input, payload);
	const context =
		[work?.context ?? null, checkpoint.context]
			.filter((item): item is string => Boolean(item))
			.join("\n\n") || null;
	return {
		schema_version: "anamnesis.checkpoint-batch-result.v1",
		checkpoint: checkpoint.status,
		work,
		context,
	};
}

function evaluateBatchCheckpoint(
	input: CheckpointHookInput,
	payload: Record<string, unknown> | null,
): { status: CheckpointBatchStatus; context: string | null } {
	const unavailable = {
		status: CheckpointBatchStatus.Unavailable,
		context: null,
	};
	const sessionId = validStableId(payload?.session_id);
	if (!sessionId) return unavailable;
	try {
		const now = input.now ?? new Date().toISOString();
		const session = sessionContext(input, sessionId);
		const policy = resolveCheckpointPolicy(
			input.project_root,
			input.env,
		).policy;
		const current =
			readCheckpointSessionState(session.location.state_root, session.key) ??
			newCheckpointSessionState(now);
		if (!policy.enabled || current.paused) {
			writeState(session, {
				...current,
				checked_at: now,
				next_probe_at: addMs(now, DISABLED_PROBE_MS),
			});
			return {
				status: current.paused
					? CheckpointBatchStatus.Paused
					: CheckpointBatchStatus.Disabled,
				context: null,
			};
		}
		const intervalMs = checkpointIntervalMs(policy);
		const anchor = current.last_checkpoint_at ?? current.first_seen_at;
		if (Date.parse(now) - Date.parse(anchor) < intervalMs) {
			writeState(session, {
				...current,
				checked_at: now,
				next_probe_at: addMs(anchor, intervalMs),
			});
			return { status: CheckpointBatchStatus.NotDue, context: null };
		}
		const next = recordCheckpoint(current, {
			now,
			prompt_hash: sha256(policy.prompt),
		});
		writeState(session, {
			...next,
			checked_at: now,
			next_probe_at: addMs(now, intervalMs),
		});
		return {
			status: CheckpointBatchStatus.Injected,
			context: renderCheckpointContext(policy),
		};
	} catch {
		return unavailable;
	}
}

export function handleCheckpointStop(
	input: CheckpointHookInput,
): CheckpointStopResult {
	const payload = objectPayload(input.payload);
	const sessionId = validStableId(payload?.session_id);
	if (!payload || !sessionId) return allow(CheckpointStopReason.InvalidPayload);
	if (payload.stop_hook_active === true) {
		return allow(CheckpointStopReason.StopHookActive);
	}
	if (payload.ends_with_question === true) {
		return allow(CheckpointStopReason.EndsWithQuestion);
	}
	try {
		const now = input.now ?? new Date().toISOString();
		const policy = resolveCheckpointPolicy(
			input.project_root,
			input.env,
		).policy;
		if (!policy.enabled) return allow(CheckpointStopReason.Disabled);
		if (!policy.stop_continue)
			return allow(CheckpointStopReason.StopContinueOff);
		const session = sessionContext(input, sessionId);
		return withStopLock(
			stopLockPath(
				ensureCheckpointStateDir(session.location.state_root),
				session.key,
			),
			() => allow(CheckpointStopReason.StopInProgress),
			() => evaluateStop(input, payload, session, policy, now),
		);
	} catch {
		return allow(CheckpointStopReason.Unavailable);
	}
}

function evaluateStop(
	input: CheckpointHookInput,
	payload: Record<string, unknown>,
	session: SessionContext,
	policy: CheckpointPolicy,
	now: string,
): CheckpointStopResult {
	const sessionId = session.sessionId;
	const projection = linkedWorkProjection(input, session);
	const workReason = projection ? stopWorkReason(projection) : null;
	if (workReason) return allow(workReason);
	const ledgerHead = projection?.ledger_head ?? null;
	const untracked =
		!input.progress && !session.location.git_progress && projection === null;
	const progress = input.progress
		? input.progress(ledgerHead)
		: checkpointProgress({
				project_root: input.project_root,
				ledger_head: ledgerHead,
				git: session.location.git_progress,
			});
	const current =
		readCheckpointSessionState(session.location.state_root, session.key) ??
		newCheckpointSessionState(now);
	if (current.paused) return allow(CheckpointStopReason.Paused);
	const turn = validStableId(payload.prompt_id);
	const turnKey = turn ? sha256(turn) : null;
	if (turnKey !== null && current.last_block_turn === turnKey) {
		return allow(CheckpointStopReason.AlreadyBlockedThisTurn);
	}
	const intervalMs = checkpointIntervalMs(policy);
	// comment: without Git or a linked Work no progress can be seen, so one held stop per session bounds the loop.
	if (untracked && current.unproductive_count > 0) {
		return allow(CheckpointStopReason.UntrackedLimit);
	}
	if (untracked && !checkpointDue(current, now, intervalMs)) {
		return allow(CheckpointStopReason.WithinInterval);
	}
	if (unproductiveCount(current, progress) >= policy.max_unproductive) {
		return allow(CheckpointStopReason.Unproductive);
	}
	const sameProgress = sameBlockProgress(current, progress);
	const rearm = sameProgress || !checkpointDue(current, now, intervalMs);
	if (
		rearm &&
		(!policy.wake_timer ||
			rearmUsed(current) ||
			sessionWaitLockLive(session, now, policy) ||
			idleWakesPaused(current, progress, policy.max_idle_wakes))
	) {
		return allow(
			sameProgress
				? CheckpointStopReason.SameProgress
				: CheckpointStopReason.WithinInterval,
		);
	}
	const next = recordStopBlock(current, {
		now,
		progress,
		prompt_hash: sha256(policy.prompt),
		turn: turnKey,
		full: !rearm,
	});
	writeState(session, {
		...next,
		checked_at: now,
		next_probe_at: addMs(next.last_checkpoint_at ?? now, intervalMs),
	});
	return {
		schema_version: "anamnesis.checkpoint-stop-result.v1",
		decision: CheckpointStopDecision.Block,
		reason: rearm
			? CheckpointStopReason.RearmTimer
			: CheckpointStopReason.Blocked,
		block_reason: rearm
			? renderRearmReason(sessionId)
			: renderStopReason(policy, sessionId),
	};
}

function sessionWaitLockLive(
	session: SessionContext,
	now: string,
	policy: CheckpointPolicy,
): boolean {
	return hasLiveWaitLock(
		waitLockPath(checkpointStateDir(session.location.state_root), session.key),
		Date.parse(now),
		checkpointIntervalMs(policy),
	);
}

export const CHECKPOINT_RECHECK_LINE =
	"Re-check the current state with tools. Do not repeat your previous answer.";

export function checkpointWaitCommand(
	sessionId: string | null,
	forDuration: string | null = null,
): string {
	return [
		"anamnesis checkpoint wait",
		...(sessionId === null ? [] : [`--session ${shellQuote(sessionId)}`]),
		...(forDuration === null ? [] : [`--for ${forDuration}`]),
	].join(" ");
}

export function renderCheckpointContext(policy: CheckpointPolicy): string {
	return [
		`anamnesis checkpoint (every ${policy.interval}): run this check now, then continue the current task.`,
		CHECKPOINT_RECHECK_LINE,
		policy.prompt.trimEnd(),
	].join("\n");
}

export function renderStopReason(
	policy: CheckpointPolicy,
	sessionId: string | null,
): string {
	return [
		"anamnesis checkpoint (Stop): this stop is held once so you can check the work before you stop.",
		CHECKPOINT_RECHECK_LINE,
		policy.prompt.trimEnd(),
		"If you need the user's answer, leave the question and stop.",
		...(policy.wake_timer
			? [
					`If you are waiting for other work, run \`${checkpointWaitCommand(sessionId)}\` in the background and stop.`,
				]
			: []),
	].join("\n");
}

export function renderRearmReason(sessionId: string | null): string {
	return [
		"anamnesis checkpoint (Stop): no wake timer is running.",
		CHECKPOINT_RECHECK_LINE,
		`If you are waiting for other work, run \`${checkpointWaitCommand(sessionId)}\` in the background and stop.`,
	].join(" ");
}

export function stopWorkReason(
	projection: WorkProjection,
): CheckpointStopReason | null {
	if (projection.lifecycle !== "open") return CheckpointStopReason.WorkNotOpen;
	const progress = projection.progress;
	const waitingForUser =
		progress.blocked > 0 ||
		projection.conflicts.length > 0 ||
		projection.review_gates.some(
			(gate) => gate.state === "ask" || gate.state === "blocked_unavailable",
		) ||
		projection.parallelism.recorded_state === "ask";
	return waitingForUser ? CheckpointStopReason.WaitingForUser : null;
}

function sessionContext(
	input: CheckpointHookInput,
	sessionId: string,
): SessionContext {
	return {
		location: resolveCheckpointLocation(
			input.project_root,
			input.state_root,
			input.env,
		),
		key: checkpointSessionKey(CHECKPOINT_CLIENT_KEY, sessionId),
		sessionId,
	};
}

function linkedWorkProjection(
	input: CheckpointHookInput,
	session: SessionContext,
): WorkProjection | null {
	const work = session.location.work;
	if (!work) return null;
	const cursorId = deriveWorkHookCursorId(input.client, session.sessionId);
	const read = readWorkCursor(
		work.state_root,
		cursorId,
		undefined,
		work.worktree_fingerprint,
	);
	if (!read.cursor || read.status === "switched") return null;
	const locations = workLocations({
		project_root: input.project_root,
		state_root: input.state_root,
		work_id: read.cursor.work_id,
	});
	const projection = foldWorkProjection(
		readWorkLedger(locations.ledgerPath).records,
	);
	return projection.work_id === read.cursor.work_id ? projection : null;
}

export interface SessionWorkState {
	ledger_head: string | null;
	stop_reason: CheckpointStopReason | null;
}

export function sessionWorkState(
	input: Pick<
		CheckpointHookInput,
		"project_root" | "state_root" | "client" | "env"
	>,
	sessionId: string,
): SessionWorkState {
	try {
		const session = sessionContext({ ...input, payload: null }, sessionId);
		const projection = linkedWorkProjection(
			{ ...input, payload: null },
			session,
		);
		return {
			ledger_head: projection?.ledger_head ?? null,
			stop_reason: projection ? stopWorkReason(projection) : null,
		};
	} catch {
		return { ledger_head: null, stop_reason: null };
	}
}

function writeState(
	session: SessionContext,
	state: CheckpointSessionState,
): void {
	writeCheckpointSessionState(session.location.state_root, session.key, {
		...state,
		session_id: session.sessionId,
	});
}

function allow(reason: CheckpointStopReason): CheckpointStopResult {
	return {
		schema_version: "anamnesis.checkpoint-stop-result.v1",
		decision: CheckpointStopDecision.Allow,
		reason,
		block_reason: null,
	};
}

function addMs(iso: string, ms: number): string {
	return new Date(Date.parse(iso) + ms).toISOString();
}

function objectPayload(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function validStableId(value: unknown): string | null {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > MAX_STABLE_ID_LENGTH ||
		/[\u0000-\u001f\u007f]/.test(value)
	) {
		return null;
	}
	return value;
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}
