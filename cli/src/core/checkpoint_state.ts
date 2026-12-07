import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { sha256 } from "../util/hash.js";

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
	})
	.strict();

export type CheckpointSessionState = z.infer<
	typeof checkpointSessionStateSchema
>;

export function checkpointSessionKey(client: string, sessionId: string): string {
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

export function recordCheckpoint(
	state: CheckpointSessionState,
	input: { now: string; prompt_hash: string },
): CheckpointSessionState {
	return {
		...state,
		last_checkpoint_at: input.now,
		prompt_hash: input.prompt_hash,
	};
}

export function recordWake(
	state: CheckpointSessionState,
	input: { now: string; prompt_hash: string; progress: string; start_progress: string },
): CheckpointSessionState {
	const previous = state.wake_progress ?? input.start_progress;
	return {
		...recordCheckpoint(state, input),
		wake_progress: input.progress,
		idle_wakes: previous === input.progress ? state.idle_wakes + 1 : 0,
	};
}

export function idleWakesPaused(
	state: CheckpointSessionState,
	progress: string,
	maxIdleWakes: number,
): boolean {
	return state.wake_progress === progress && state.idle_wakes >= maxIdleWakes;
}

export function unproductiveCount(
	state: CheckpointSessionState,
	progress: string,
): number {
	return state.progress_at_checkpoint === progress ? state.unproductive_count : 0;
}

export function recordStopBlock(
	state: CheckpointSessionState,
	input: { now: string; progress: string; prompt_hash: string; turn: string | null },
): CheckpointSessionState {
	return {
		...recordCheckpoint(state, input),
		progress_at_checkpoint: input.progress,
		unproductive_count: unproductiveCount(state, input.progress) + 1,
		last_block_turn: input.turn,
		last_block_progress: input.progress,
	};
}
