import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { sha256 } from "../util/hash.js";
import type { CheckpointProgress } from "./checkpoint_progress.js";

export const CHECKPOINT_STATE_DIRNAME = "checkpoints";
export const CHECKPOINT_SESSION_SCHEMA = "anamnesis.checkpoint-session.v1";
const SELF_IGNORE = "# anamnesis: local checkpoint timer state\n*\n";

const checkpointSessionStateSchema = z
	.object({
		schema_version: z.literal(CHECKPOINT_SESSION_SCHEMA),
		first_seen_at: z.string(),
		checked_at: z.string(),
		next_probe_at: z.string(),
		last_checkpoint_at: z.string().nullable(),
		progress_at_checkpoint: z.string().nullable(),
		unproductive_count: z.number().int().nonnegative(),
		last_block_turn: z.string().nullable(),
		last_block_progress: z.string().nullable(),
		prompt_hash: z.string().nullable(),
		wake_progress: z.string().nullable().default(null),
		idle_wakes: z.number().int().nonnegative().default(0),
		paused: z.boolean().default(false),
		session_id: z.string().nullable().default(null),
		last_rearm_at: z.string().nullable().default(null),
		wake_due_at: z.string().nullable().default(null),
	})
	.strict();

export type CheckpointSessionState = z.infer<
	typeof checkpointSessionStateSchema
>;

export function checkpointSessionKey(
	client: string,
	sessionId: string,
): string {
	return sha256(`${client}\0${sessionId}`).slice("sha256:".length);
}

export function checkpointStateDir(stateRoot: string): string {
	return path.join(stateRoot, CHECKPOINT_STATE_DIRNAME);
}

export function checkpointSessionPath(stateRoot: string, key: string): string {
	return path.join(checkpointStateDir(stateRoot), `session-${key}.json`);
}

export function ensureCheckpointStateDir(stateRoot: string): string {
	const dir = checkpointStateDir(stateRoot);
	fs.mkdirSync(dir, { recursive: true });
	const ignore = path.join(dir, ".gitignore");
	if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, SELF_IGNORE, "utf8");
	return dir;
}

export function newCheckpointSessionState(now: string): CheckpointSessionState {
	return {
		schema_version: CHECKPOINT_SESSION_SCHEMA,
		first_seen_at: now,
		checked_at: now,
		next_probe_at: now,
		last_checkpoint_at: null,
		progress_at_checkpoint: null,
		unproductive_count: 0,
		last_block_turn: null,
		last_block_progress: null,
		prompt_hash: null,
		wake_progress: null,
		idle_wakes: 0,
		paused: false,
		session_id: null,
		last_rearm_at: null,
		wake_due_at: null,
	};
}

export function readCheckpointSessionState(
	stateRoot: string,
	key: string,
): CheckpointSessionState | null {
	let raw: string;
	try {
		raw = fs.readFileSync(checkpointSessionPath(stateRoot, key), "utf8");
	} catch {
		return null;
	}
	try {
		const parsed = checkpointSessionStateSchema.safeParse(JSON.parse(raw));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

export interface LatestCheckpointSession {
	key: string;
	session_id: string;
	state: CheckpointSessionState;
}

export function latestCheckpointSession(
	stateRoot: string,
): LatestCheckpointSession | null {
	let names: string[];
	try {
		names = fs.readdirSync(checkpointStateDir(stateRoot));
	} catch {
		return null;
	}
	let latest: LatestCheckpointSession | null = null;
	for (const name of names) {
		const match = /^session-([0-9a-f]+)\.json$/u.exec(name);
		if (!match?.[1]) continue;
		const state = readCheckpointSessionState(stateRoot, match[1]);
		if (!state?.session_id) continue;
		if (
			!latest ||
			Date.parse(state.checked_at) > Date.parse(latest.state.checked_at)
		) {
			latest = { key: match[1], session_id: state.session_id, state };
		}
	}
	return latest;
}

export function writeCheckpointSessionState(
	stateRoot: string,
	key: string,
	state: CheckpointSessionState,
): void {
	ensureCheckpointStateDir(stateRoot);
	const target = checkpointSessionPath(stateRoot, key);
	const temp = `${target}.${process.pid}.tmp`;
	fs.writeFileSync(
		temp,
		`${JSON.stringify(checkpointSessionStateSchema.parse(state))}\n`,
		"utf8",
	);
	fs.renameSync(temp, target);
}

const briefingPendingSchema = z
	.object({
		turn: z.string(),
		injected_at: z.string(),
		expires_at: z.string().optional(),
		tool_after_injection: z.boolean().optional(),
	})
	.strict();

export type BriefingPending = z.infer<typeof briefingPendingSchema>;

export function briefingPendingPath(stateRoot: string, key: string): string {
	return path.join(checkpointStateDir(stateRoot), `briefing-${key}.json`);
}

export function writeBriefingPending(
	stateRoot: string,
	key: string,
	pending: BriefingPending,
): void {
	ensureCheckpointStateDir(stateRoot);
	const target = briefingPendingPath(stateRoot, key);
	const temp = `${target}.${process.pid}.tmp`;
	try {
		fs.writeFileSync(
			temp,
			`${JSON.stringify(briefingPendingSchema.parse(pending))}\n`,
			"utf8",
		);
		fs.renameSync(temp, target);
	} finally {
		fs.rmSync(temp, { force: true });
	}
}

export function takeBriefingPending(
	stateRoot: string,
	key: string,
): BriefingPending | null {
	const target = briefingPendingPath(stateRoot, key);
	const taken = `${target}.${process.pid}.take`;
	let raw: string;
	try {
		fs.renameSync(target, taken);
	} catch {
		return null;
	}
	try {
		raw = fs.readFileSync(taken, "utf8");
	} catch {
		return null;
	} finally {
		fs.rmSync(taken, { force: true, recursive: true });
	}
	try {
		const parsed = briefingPendingSchema.safeParse(JSON.parse(raw));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

export function markBriefingToolUse(
	stateRoot: string,
	key: string,
	turn: string,
): boolean {
	let pending: BriefingPending;
	try {
		const parsed = briefingPendingSchema.safeParse(
			JSON.parse(fs.readFileSync(briefingPendingPath(stateRoot, key), "utf8")),
		);
		if (!parsed.success) return false;
		pending = parsed.data;
	} catch {
		return false;
	}
	if (pending.turn !== turn || pending.tool_after_injection !== false) {
		return false;
	}
	writeBriefingPending(stateRoot, key, {
		...pending,
		tool_after_injection: true,
	});
	return true;
}

const BRIEFING_PENDING_FILE = /^briefing-[0-9a-f]+\.json$/u;
const BRIEFING_PENDING_SCRATCH = /^briefing-[0-9a-f]+\.json\.\d+\.(tmp|take)$/u;
const BRIEFING_SCRATCH_MAX_AGE_MS = 60 * 60_000;

export function discardBriefingPending(stateRoot: string, key: string): void {
	fs.rmSync(briefingPendingPath(stateRoot, key), { force: true });
}

export function pruneBriefingPending(
	stateRoot: string,
	nowMs: number,
	fallbackMaxAgeMs: number,
): void {
	const dir = checkpointStateDir(stateRoot);
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		const file = path.join(dir, name);
		try {
			if (BRIEFING_PENDING_FILE.test(name)) {
				prunePendingFile(file, nowMs, fallbackMaxAgeMs);
			} else if (BRIEFING_PENDING_SCRATCH.test(name)) {
				const stat = fs.statSync(file);
				// comment: rename keeps mtime, so a fresh .take of an old pending file is aged by ctime.
				const changedMs = Math.max(stat.mtimeMs, stat.ctimeMs);
				if (nowMs - changedMs >= BRIEFING_SCRATCH_MAX_AGE_MS) {
					fs.rmSync(file, { force: true });
				}
			}
		} catch {}
	}
}

function prunePendingFile(
	file: string,
	nowMs: number,
	fallbackMaxAgeMs: number,
): void {
	const before = fs.statSync(file);
	const expiresMs = pendingExpiresMs(file);
	const expired =
		expiresMs === null
			? nowMs - before.mtimeMs >= fallbackMaxAgeMs
			: nowMs >= expiresMs;
	if (!expired) return;
	const after = fs.statSync(file);
	// comment: a session that rewrote the file after the read keeps its new file.
	if (after.ino !== before.ino || after.mtimeMs !== before.mtimeMs) return;
	fs.rmSync(file, { force: true });
}

function pendingExpiresMs(file: string): number | null {
	try {
		const parsed = briefingPendingSchema.safeParse(
			JSON.parse(fs.readFileSync(file, "utf8")),
		);
		if (!parsed.success || parsed.data.expires_at === undefined) return null;
		const expiresMs = Date.parse(parsed.data.expires_at);
		return Number.isFinite(expiresMs) ? expiresMs : null;
	} catch {
		return null;
	}
}

export function recordCheckpoint(
	state: CheckpointSessionState,
	input: { now: string; prompt_hash: string },
): CheckpointSessionState {
	return {
		...state,
		last_checkpoint_at: input.now,
		prompt_hash: input.prompt_hash,
		wake_due_at: null,
	};
}

export function recordWakeProgress(
	state: CheckpointSessionState,
	input: {
		progress: CheckpointProgress;
		start_progress: CheckpointProgress;
	},
): CheckpointSessionState {
	// comment: a partial fingerprint cannot prove progress, so it counts as idle and keeps the last full fingerprint as the base.
	if (input.progress.partial) {
		return { ...state, idle_wakes: state.idle_wakes + 1 };
	}
	const previous =
		state.wake_progress ??
		(input.start_progress.partial ? null : input.start_progress.fingerprint);
	return {
		...state,
		wake_progress: input.progress.fingerprint,
		idle_wakes:
			previous === input.progress.fingerprint ? state.idle_wakes + 1 : 0,
	};
}

export function recordWake(
	state: CheckpointSessionState,
	input: {
		now: string;
		prompt_hash: string;
		progress: CheckpointProgress;
		start_progress: CheckpointProgress;
	},
): CheckpointSessionState {
	return recordWakeProgress(recordCheckpoint(state, input), input);
}

export function markWakeDue(
	state: CheckpointSessionState,
	input: {
		now: string;
		progress: CheckpointProgress;
		start_progress: CheckpointProgress;
	},
): CheckpointSessionState {
	return {
		...recordWakeProgress(state, input),
		checked_at: input.now,
		next_probe_at: input.now,
		wake_due_at: input.now,
	};
}

export function idleWakesPaused(
	state: CheckpointSessionState,
	progress: CheckpointProgress,
	maxIdleWakes: number,
): boolean {
	if (state.idle_wakes < maxIdleWakes) return false;
	return progress.partial || state.wake_progress === progress.fingerprint;
}

export function unproductiveCount(
	state: CheckpointSessionState,
	progress: CheckpointProgress,
): number {
	if (progress.partial) return state.unproductive_count;
	return state.progress_at_checkpoint === progress.fingerprint
		? state.unproductive_count
		: 0;
}

export function sameBlockProgress(
	state: CheckpointSessionState,
	progress: CheckpointProgress,
): boolean {
	return progress.partial || state.last_block_progress === progress.fingerprint;
}

export function recordStopBlock(
	state: CheckpointSessionState,
	input: {
		now: string;
		progress: CheckpointProgress;
		prompt_hash: string;
		turn: string | null;
		full: boolean;
		wake?: boolean;
		count?: boolean;
	},
): CheckpointSessionState {
	const checked = input.full
		? { ...recordCheckpoint(state, input), last_block_turn: input.turn }
		: { ...state, last_block_turn: input.turn, last_rearm_at: input.now };
	if (input.count === false) return checked;
	// comment: a re-arm hold within the interval after progress is not a check without progress, so it must not reach max_unproductive.
	// comment: the stop after a wake counts as the re-arm hold did before the wake marked the check due, so max_unproductive keeps its old pace.
	if (
		(!input.full || input.wake === true) &&
		!sameBlockProgress(state, input.progress)
	) {
		return checked;
	}
	if (input.progress.partial) {
		return { ...checked, unproductive_count: state.unproductive_count + 1 };
	}
	return {
		...checked,
		progress_at_checkpoint: input.progress.fingerprint,
		unproductive_count: unproductiveCount(state, input.progress) + 1,
		last_block_progress: input.progress.fingerprint,
	};
}

export function rearmUsed(state: CheckpointSessionState): boolean {
	if (state.last_rearm_at === null) return false;
	if (state.last_checkpoint_at === null) return true;
	return (
		Date.parse(state.last_rearm_at) >= Date.parse(state.last_checkpoint_at)
	);
}

export function checkpointDue(
	state: CheckpointSessionState,
	now: string,
	intervalMs: number,
): boolean {
	if (state.last_checkpoint_at === null) return true;
	return Date.parse(now) - Date.parse(state.last_checkpoint_at) >= intervalMs;
}

export function pausedCheckpointState(
	state: CheckpointSessionState,
	now: string,
): CheckpointSessionState {
	return { ...state, paused: true, checked_at: now, wake_due_at: null };
}

export function resumedCheckpointState(
	state: CheckpointSessionState,
	now: string,
): CheckpointSessionState {
	return {
		...state,
		paused: false,
		checked_at: now,
		idle_wakes: 0,
		unproductive_count: 0,
	};
}

export interface CheckpointSessionTarget {
	key: string;
	session_id: string | null;
}

export const PROJECT_CHECKPOINT_KEY = "project";

export function resolveCheckpointSession(
	stateRoot: string,
	client: string,
	sessionId: string | null,
): CheckpointSessionTarget {
	if (sessionId) {
		return {
			key: checkpointSessionKey(client, sessionId),
			session_id: sessionId,
		};
	}
	const latest = latestCheckpointSession(stateRoot);
	return latest
		? { key: latest.key, session_id: latest.session_id }
		: { key: PROJECT_CHECKPOINT_KEY, session_id: null };
}
