import {
	type CheckpointPolicy,
	checkpointIntervalMs,
	DEFAULT_CHECKPOINT_PROMPT,
} from "../core/checkpoint_config.js";
import { resolveCheckpointPolicy } from "../core/checkpoint_policy.js";
import {
	type CheckpointProgress,
	checkpointProgress,
} from "../core/checkpoint_progress.js";
import {
	type BriefingPending,
	type CheckpointSessionState,
	checkpointDue,
	checkpointSessionKey,
	checkpointStateDir,
	discardBriefingPending,
	idleWakesPaused,
	markBriefingToolUse,
	newCheckpointSessionState,
	pruneBriefingPending,
	readCheckpointSessionState,
	rearmUsed,
	recordCheckpoint,
	recordStopBlock,
	sameBlockProgress,
	takeBriefingPending,
	unproductiveCount,
	writeBriefingPending,
	writeCheckpointSessionState,
} from "../core/checkpoint_state.js";
import { hasLiveWaitLock, waitLockPath } from "../core/checkpoint_wait_lock.js";
import { readWorkCursor } from "../core/work_cursor.js";
import { readWorkLedger } from "../core/work_ledger.js";
import {
	foldWorkProjection,
	type WorkProjection,
} from "../core/work_projection.js";
import {
	resolveWorkStateRoot,
	type WorkStateRoot,
} from "../core/work_storage.js";
import { sha256 } from "../util/hash.js";
import { checkpointStatsBlock } from "./checkpoint_stats_block.js";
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
// comment: a fixed floor keeps a pending file without expires_at (older CLI) from being deleted by a session with a shorter interval.
const BRIEFING_PENDING_MAX_AGE_MS = 24 * 60 * 60_000;
// comment: only a PostToolBatch hook that reports later batches sets this, so an older installed hook never causes an evidence hold.
export const CHECKPOINT_TOOL_TRACKING_FIELD = "checkpoint_tool_tracking";
// comment: the hook sends only this flag, never the command text, when every call of the batch is an anamnesis checkpoint command.
export const CHECKPOINT_ONLY_BATCH_FIELD = "checkpoint_only_batch";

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
	BriefingMissing: "briefing_missing",
	EvidenceMissing: "evidence_missing",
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
	state: WorkStateRoot;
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
		const turn = validStableId(payload?.prompt_id);
		if (turn && payload?.[CHECKPOINT_ONLY_BATCH_FIELD] !== true) {
			markToolUse(session, sha256(turn));
		}
		const policy = resolveCheckpointPolicy(
			input.project_root,
			input.env,
		).policy;
		const current =
			readCheckpointSessionState(session.state.state_root, session.key) ??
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
		if (
			current.wake_due_at === null &&
			Date.parse(now) - Date.parse(anchor) < intervalMs
		) {
			writeState(session, {
				...current,
				checked_at: now,
				next_probe_at: addMs(anchor, intervalMs),
			});
			return { status: CheckpointBatchStatus.NotDue, context: null };
		}
		const stats = statsBlock(input, session, payload, now);
		const next = recordCheckpoint(current, {
			now,
			prompt_hash: sha256(policy.prompt),
		});
		writeState(session, {
			...next,
			checked_at: now,
			next_probe_at: addMs(now, intervalMs),
		});
		prunePending(session, now, intervalMs);
		if (turn && policy.stop_continue) {
			try {
				writeBriefingPending(session.state.state_root, session.key, {
					turn: sha256(turn),
					injected_at: now,
					expires_at: addMs(now, pendingMaxAgeMs(intervalMs)),
					...(payload?.[CHECKPOINT_TOOL_TRACKING_FIELD] === true
						? { tool_after_injection: false }
						: {}),
				});
			} catch {
				// comment: the report check is optional; a failed pending write must not drop this interval's checkpoint text.
			}
		}
		return {
			status: CheckpointBatchStatus.Injected,
			context: renderCheckpointContext(policy, stats),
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
		// comment: no cleanup here, because finding the state root runs git on every Stop; the next enabled PostToolBatch prunes the file.
		if (!policy.enabled) return allow(CheckpointStopReason.Disabled);
		if (!policy.stop_continue) {
			discardPending(input, sessionId);
			return allow(CheckpointStopReason.StopContinueOff);
		}
		const session = sessionContext(input, sessionId);
		const intervalMs = checkpointIntervalMs(policy);
		const turn = validStableId(payload.prompt_id);
		const turnKey = turn ? sha256(turn) : null;
		const pending = takePending(session);
		const reportHold =
			turnKey !== null &&
			pending?.turn === turnKey &&
			Date.parse(now) - Date.parse(pending.injected_at) <= intervalMs
				? reportHoldReason(pending, payload.briefing_present)
				: null;
		const projection = linkedWorkProjection(input, session);
		const workReason = projection ? stopWorkReason(projection) : null;
		if (workReason) return allow(workReason);
		const current =
			readCheckpointSessionState(session.state.state_root, session.key) ??
			newCheckpointSessionState(now);
		if (current.paused) return allow(CheckpointStopReason.Paused);
		if (turnKey !== null && current.last_block_turn === turnKey) {
			return allow(CheckpointStopReason.AlreadyBlockedThisTurn);
		}
		if (reportHold) {
			const stats = statsBlock(input, session, payload, now);
			writeState(session, {
				...current,
				last_block_turn: turnKey,
				last_rearm_at: policy.wake_timer ? now : current.last_rearm_at,
				checked_at: now,
			});
			return {
				schema_version: "anamnesis.checkpoint-stop-result.v1",
				decision: CheckpointStopDecision.Block,
				reason: reportHold,
				block_reason:
					reportHold === CheckpointStopReason.BriefingMissing
						? renderBriefingReason(policy, sessionId, stats)
						: renderEvidenceReason(policy, sessionId, stats),
			};
		}
		const ledgerHead = projection?.ledger_head ?? null;
		const progress = input.progress
			? input.progress(ledgerHead)
			: checkpointProgress({
					project_root: input.project_root,
					ledger_head: ledgerHead,
				});
		if (unproductiveCount(current, progress) >= policy.max_unproductive) {
			return allow(CheckpointStopReason.Unproductive);
		}
		const wakeDue = current.wake_due_at !== null;
		const sameProgress = !wakeDue && sameBlockProgress(current, progress);
		const rearm =
			!wakeDue && (sameProgress || !checkpointDue(current, now, intervalMs));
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
		const stats = rearm ? null : statsBlock(input, session, payload, now);
		const next = recordStopBlock(current, {
			now,
			progress,
			prompt_hash: sha256(policy.prompt),
			turn: turnKey,
			full: !rearm,
			wake: wakeDue,
			// comment: before wakes marked the check due, the stop after an idle-paused wake was allowed without a count, so it stays uncounted.
			count: !(
				wakeDue && idleWakesPaused(current, progress, policy.max_idle_wakes)
			),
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
				: renderStopReason(policy, sessionId, stats),
		};
	} catch {
		return allow(CheckpointStopReason.Unavailable);
	}
}

function reportHoldReason(
	pending: BriefingPending,
	briefingPresent: unknown,
): CheckpointStopReason | null {
	if (briefingPresent === false) return CheckpointStopReason.BriefingMissing;
	if (briefingPresent === true && pending.tool_after_injection === false) {
		return CheckpointStopReason.EvidenceMissing;
	}
	return null;
}

function statsBlock(
	input: CheckpointHookInput,
	session: SessionContext,
	payload: Record<string, unknown> | null,
	now: string,
): string {
	const env = input.env ?? process.env;
	return checkpointStatsBlock({
		state_root: session.state.state_root,
		key: session.key,
		session_id: session.sessionId,
		payload,
		now,
		// comment: a wrapper older than 1.28.7 sends no transcript path, so a Claude Code session is found by its id.
		...(input.client === "codex"
			? {}
			: {
					locate: {
						env,
						project_dirs: [env.CLAUDE_PROJECT_DIR, input.project_root],
					},
				}),
	});
}

function markToolUse(session: SessionContext, turn: string): void {
	try {
		markBriefingToolUse(session.state.state_root, session.key, turn);
	} catch {
		// comment: a failed mark can only cause one extra report hold; it must not drop the checkpoint text.
	}
}

function takePending(session: SessionContext): BriefingPending | null {
	try {
		return takeBriefingPending(session.state.state_root, session.key);
	} catch {
		return null;
	}
}

function discardPending(input: CheckpointHookInput, sessionId: string): void {
	try {
		const session = sessionContext(input, sessionId);
		discardBriefingPending(session.state.state_root, session.key);
	} catch {
		// comment: cleanup is best effort; the stop decision does not depend on it.
	}
}

function prunePending(
	session: SessionContext,
	now: string,
	intervalMs: number,
): void {
	try {
		pruneBriefingPending(
			session.state.state_root,
			Date.parse(now),
			pendingMaxAgeMs(intervalMs),
		);
	} catch {
		// comment: cleanup is best effort; it must not drop this interval's checkpoint text.
	}
}

function pendingMaxAgeMs(intervalMs: number): number {
	return Math.max(intervalMs * 2, BRIEFING_PENDING_MAX_AGE_MS);
}

function sessionWaitLockLive(
	session: SessionContext,
	now: string,
	policy: CheckpointPolicy,
): boolean {
	return hasLiveWaitLock(
		waitLockPath(checkpointStateDir(session.state.state_root), session.key),
		Date.parse(now),
		checkpointIntervalMs(policy),
	);
}

export const CHECKPOINT_RECHECK_LINE =
	"Re-check the current state with tools. Base every answer on what you find now, not on an earlier answer.";

export const CHECKPOINT_EVIDENCE_LINE =
	"For each claim, write the tool you ran in this check and its result (a count or an ID). If you did not check it with a tool in this check, write that it is not checked. Fix a violation first, then report what you fixed.";

export const CHECKPOINT_ITEMS_LINE =
	"Answer each item of the check separately: what you found and what you did. Do not skip or merge an item because nothing changed.";

// comment: a prompt that the user wrote decides its own report format, for example only what changed, so the per-item line goes only with the default prompt.
export function checkpointItemsLines(policy: CheckpointPolicy): string[] {
	return policy.prompt.trimEnd() === DEFAULT_CHECKPOINT_PROMPT
		? [CHECKPOINT_ITEMS_LINE]
		: [];
}

export const CHECKPOINT_SCOPE_LINE =
	"The user set this check. It is not a notification, so a rule to answer notifications in one line does not apply to this report.";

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

export const CHECKPOINT_BRIEFING_MARKER = "[checkpoint]";

const BRIEFING_TAG_LINE = `Start it with a line that begins with ${CHECKPOINT_BRIEFING_MARKER}. Keep that tag as it is and write the rest in the user's language.`;

export const CHECKPOINT_BRIEFING_LINE = `Write the report in your reply to the user. ${BRIEFING_TAG_LINE}`;

function statsLines(stats: string | null): string[] {
	return stats === null ? [] : [stats];
}

export function renderCheckpointContext(
	policy: CheckpointPolicy,
	stats: string | null = null,
): string {
	return [
		`anamnesis checkpoint (every ${policy.interval}): the user set this check. Run it now and report the result to the user.`,
		CHECKPOINT_RECHECK_LINE,
		policy.prompt.trimEnd(),
		...statsLines(stats),
		...checkpointItemsLines(policy),
		CHECKPOINT_EVIDENCE_LINE,
		`Write the report as visible text to the user before you continue the task. ${BRIEFING_TAG_LINE}`,
		CHECKPOINT_SCOPE_LINE,
		"Then continue the current task. Do not stop only because of this check.",
		`When this turn ends, start your final reply with one ${CHECKPOINT_BRIEFING_MARKER} status line. This line does not replace the report.`,
	].join("\n");
}

export function renderStopReason(
	policy: CheckpointPolicy,
	sessionId: string | null,
	stats: string | null = null,
): string {
	return [
		"anamnesis checkpoint (Stop): this stop is held once so you can check the work and continue it.",
		CHECKPOINT_RECHECK_LINE,
		policy.prompt.trimEnd(),
		...statsLines(stats),
		...checkpointItemsLines(policy),
		CHECKPOINT_EVIDENCE_LINE,
		CHECKPOINT_SCOPE_LINE,
		`Write the report as visible text to the user. ${BRIEFING_TAG_LINE}`,
		CHECKPOINT_CONTINUE_LINE,
		...waitLine(policy, sessionId),
	].join("\n");
}

export const CHECKPOINT_CONTINUE_LINE =
	"Then continue the task if work that you can do now remains. Stop only when you need the user's answer, wait for other work, or have nothing left to do.";

export const CHECKPOINT_REPORT_TOOLS_LINE =
	`Re-check the items with tools and write the report first. ${CHECKPOINT_CONTINUE_LINE} If you need the user's answer, put the question at the end.`;

export function renderBriefingReason(
	policy: CheckpointPolicy,
	sessionId: string | null,
	stats: string | null = null,
): string {
	return [
		"anamnesis checkpoint (Stop): your final reply has no checkpoint report for the user.",
		`Write the report now as visible text to the user. ${BRIEFING_TAG_LINE}`,
		CHECKPOINT_RECHECK_LINE,
		policy.prompt.trimEnd(),
		...statsLines(stats),
		...checkpointItemsLines(policy),
		CHECKPOINT_EVIDENCE_LINE,
		CHECKPOINT_SCOPE_LINE,
		CHECKPOINT_REPORT_TOOLS_LINE,
		...waitLine(policy, sessionId),
	].join("\n");
}

export function renderEvidenceReason(
	policy: CheckpointPolicy,
	sessionId: string | null,
	stats: string | null = null,
): string {
	return [
		"anamnesis checkpoint (Stop): you wrote the checkpoint report without any tool call after the checkpoint text.",
		`Re-check each item with tools in this check now, then write the report again as visible text to the user. ${BRIEFING_TAG_LINE}`,
		CHECKPOINT_RECHECK_LINE,
		CHECKPOINT_EVIDENCE_LINE,
		policy.prompt.trimEnd(),
		...statsLines(stats),
		...checkpointItemsLines(policy),
		CHECKPOINT_SCOPE_LINE,
		CHECKPOINT_REPORT_TOOLS_LINE,
		...waitLine(policy, sessionId),
	].join("\n");
}

function waitLine(
	policy: CheckpointPolicy,
	sessionId: string | null,
): string[] {
	return policy.wake_timer
		? [
				`If you are waiting for other work, run \`${checkpointWaitCommand(sessionId)}\` in the background and stop.`,
			]
		: [];
}

export function renderRearmReason(sessionId: string | null): string {
	return [
		"anamnesis checkpoint (Stop): no wake timer is running.",
		CHECKPOINT_RECHECK_LINE,
		"If work that you can do now remains, continue it.",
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

export function sessionStateFor(
	projectRoot: string,
	sessionId: string,
	stateRootOverride?: string,
): { state: WorkStateRoot; key: string } {
	return {
		state: resolveWorkStateRoot(projectRoot, stateRootOverride),
		key: checkpointSessionKey(CHECKPOINT_CLIENT_KEY, sessionId),
	};
}

function sessionContext(
	input: CheckpointHookInput,
	sessionId: string,
): SessionContext {
	return {
		...sessionStateFor(input.project_root, sessionId, input.state_root),
		sessionId,
	};
}

function linkedWorkProjection(
	input: CheckpointHookInput,
	session: SessionContext,
): WorkProjection | null {
	const cursorId = deriveWorkHookCursorId(input.client, session.sessionId);
	const read = readWorkCursor(
		session.state.state_root,
		cursorId,
		undefined,
		session.state.worktree_fingerprint,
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
	input: Pick<CheckpointHookInput, "project_root" | "state_root" | "client">,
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
	writeCheckpointSessionState(session.state.state_root, session.key, {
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
