import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { sha256 } from "../util/hash.js";
import {
	checkpointStateDir,
	ensureCheckpointStateDir,
} from "./checkpoint_state.js";
import {
	acceptedLocatedTranscript,
	locateClaudeTranscript,
	type TranscriptLocateInput,
} from "./checkpoint_transcript_locate.js";

export const TRANSCRIPT_STATS_SCHEMA =
	"anamnesis.checkpoint-transcript-stats.v1";
export const TRANSCRIPT_READ_BUDGET_MS = 400;
export const TRANSCRIPT_READ_MAX_BYTES = 128 * 1024 * 1024;
export const INTERVAL_READ_BUDGET_MS = 150;
export const INTERVAL_READ_MAX_BYTES = 64 * 1024 * 1024;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_SEAM_MESSAGE_IDS = 16;
const USAGE_MARKER = Buffer.from('"usage"', "utf8");
const MAX_PATH_LENGTH = 4096;
const MAX_RECENT_MESSAGE_IDS = 256;
const MAX_PENDING_STOPS = 256;
const MAX_TRACKED_AGENTS = 4096;
const MAX_NAME_LENGTH = 64;
const NEWLINE = 0x0a;
export const LOCATE_MISS_TTL_MS = 10 * 60_000;
// comment: win32 has no O_NONBLOCK or O_NOFOLLOW constant, so those flags are left out there.
const TRANSCRIPT_OPEN_FLAGS =
	fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
const LOCATED_OPEN_FLAGS =
	TRANSCRIPT_OPEN_FLAGS | (fs.constants.O_NOFOLLOW ?? 0);

// comment: only lines with one of these markers are parsed, so large lines such as tool output or request blobs cost a byte scan only.
const LINE_MARKERS = [
	'"usage"',
	"teammate_spawned",
	"async_launched",
	'"agentId"',
	"TaskStop",
	"Successfully stopped",
	"No task found",
	"is not running",
	"tool_use_error",
	"task-notification",
	"teammate_terminated",
	"resumedAgentId",
	"revivedAgentId",
	"queued_command",
].map((marker) => Buffer.from(marker, "utf8"));

const TASK_NOTIFICATION =
	/<task-notification>[\s\S]*?<task-id>([^<]+)<\/task-id>[\s\S]*?<status>([^<]+)<\/status>/gu;
const TEAMMATE_TERMINATED =
	/"type"\s*:\s*"teammate_terminated"\s*,\s*"message"\s*:\s*"(.+?) has shut down\./gu;
const RUNNING_STATUS = "running";
const QUEUED_COMMAND = "queued_command";
const TASK_NOTIFICATION_MODE = "task-notification";

export const TranscriptStatsStatus = {
	Ready: "ready",
	CatchingUp: "catching_up",
	Unavailable: "unavailable",
} as const;
export type TranscriptStatsStatus =
	(typeof TranscriptStatsStatus)[keyof typeof TranscriptStatsStatus];

export const TranscriptUnavailableReason = {
	NoPath: "no transcript path",
	NotFound: "no transcript path, and no transcript found for this session id",
	InvalidPath: "transcript path not accepted",
	ReadFailed: "transcript not readable",
} as const;
export type TranscriptUnavailableReason =
	(typeof TranscriptUnavailableReason)[keyof typeof TranscriptUnavailableReason];

export const TranscriptStatsNote = {
	Restarted: "transcript was replaced; counted again from the start",
} as const;
export type TranscriptStatsNote =
	(typeof TranscriptStatsNote)[keyof typeof TranscriptStatsNote];

const usageTotalsSchema = z
	.object({
		input: z.number().nonnegative(),
		cache_read: z.number().nonnegative(),
		cache_creation: z.number().nonnegative(),
	})
	.strict();

export type UsageTotals = z.infer<typeof usageTotalsSchema>;

const teammateSchema = z
	.object({
		name: z.string(),
		agent_id: z.string().nullable(),
		generation: z.number().int().positive(),
		ended: z.boolean(),
	})
	.strict();

const subagentSchema = z
	.object({
		agent_id: z.string(),
		name: z.string().nullable(),
		ended: z.boolean(),
	})
	.strict();

const stopResultsSchema = z
	.object({
		stopped: z.number().int().nonnegative(),
		no_task: z.number().int().nonnegative(),
		not_running: z.number().int().nonnegative(),
		other_error: z.number().int().nonnegative(),
	})
	.strict();

export type StopResults = z.infer<typeof stopResultsSchema>;

const readCursorSchema = z
	.object({
		offset: z.number().int().nonnegative(),
		skip_to_newline: z.boolean(),
	})
	.strict();

type ReadCursor = z.infer<typeof readCursorSchema>;

const transcriptStatsStateSchema = z
	.object({
		schema_version: z.literal(TRANSCRIPT_STATS_SCHEMA),
		path_hash: z.string(),
		ino: z.number().nonnegative(),
		offset: z.number().int().nonnegative(),
		skip_to_newline: z.boolean(),
		located_path: z.string().optional(),
		read_until_at: z.string().nullable().optional(),
		check_cursor: readCursorSchema.optional(),
		check_at: z.string().optional(),
		check_message_ids: z.array(z.string()).optional(),
		usage: usageTotalsSchema,
		latest_input: z.number().nonnegative().optional(),
		minutes: z
			.array(
				z.object({
					minute: z.number().int(),
					tokens: z.number().nonnegative(),
					calls: z.number().int().positive(),
				}),
			)
			.max(60)
			.optional(),
		baseline: usageTotalsSchema.nullable(),
		baseline_at: z.string().nullable(),
		recent_message_ids: z.array(z.string()),
		teammates: z.array(teammateSchema),
		teammates_started: z.number().int().nonnegative(),
		teammates_ended: z.number().int().nonnegative(),
		subagents: z.array(subagentSchema),
		subagents_started: z.number().int().nonnegative(),
		pending_stops: z.array(
			z.object({ tool_use_id: z.string(), target: z.string() }).strict(),
		),
		stop_results: stopResultsSchema,
	})
	.strict();

export type TranscriptStatsState = z.infer<typeof transcriptStatsStateSchema>;

export interface TranscriptStats {
	status: TranscriptStatsStatus;
	reason: TranscriptUnavailableReason | null;
	note: TranscriptStatsNote | null;
	read_bytes: number;
	total_bytes: number;
	teammates_started: number;
	teammates_ended: number;
	teammates_open: string[];
	subagents_started: number;
	subagents_ended: number;
	stop_results: StopResults;
	session: UsageTotals;
	budget?: { latest: number | null; input: number; calls: number };
	since: UsageTotals;
	since_at: string | null;
	since_first: boolean;
	since_messages: number | null;
	since_read_bytes: number;
	since_total_bytes: number;
	read_until_at: string | null;
	transcript_path: string | null;
	located: boolean;
}

export interface TranscriptStatsInput {
	state_root: string;
	key: string;
	session_id: string;
	transcript_path: unknown;
	now: string;
	locate?: Omit<TranscriptLocateInput, "session_id">;
	persist?: boolean;
	fresh?: boolean;
	budget_ms?: number;
	max_bytes?: number;
	interval_budget_ms?: number;
	interval_max_bytes?: number;
	clock?: () => number;
}

interface ReadLimits {
	started: number;
	budget_ms: number;
	max_bytes: number;
	clock: () => number;
}

interface IntervalUsage {
	usage: UsageTotals;
	messages: number;
	ids: string[];
	read_bytes: number;
	total_bytes: number;
	cursor: ReadCursor;
	complete: boolean;
}

export function transcriptStatsPath(stateRoot: string, key: string): string {
	return path.join(checkpointStateDir(stateRoot), `stats-${key}.json`);
}

export function locateMissPath(stateRoot: string, key: string): string {
	return path.join(checkpointStateDir(stateRoot), `locate-miss-${key}.json`);
}

function recentLocateMiss(
	stateRoot: string,
	key: string,
	now: string,
): boolean {
	try {
		const parsed: unknown = JSON.parse(
			fs.readFileSync(locateMissPath(stateRoot, key), "utf8"),
		);
		const at = Date.parse(String(asObject(parsed)?.at ?? ""));
		const age = Date.parse(now) - at;
		return Number.isFinite(age) && age >= 0 && age < LOCATE_MISS_TTL_MS;
	} catch {
		return false;
	}
}

function writeLocateMiss(stateRoot: string, key: string, now: string): void {
	try {
		ensureCheckpointStateDir(stateRoot);
		fs.writeFileSync(
			locateMissPath(stateRoot, key),
			`${JSON.stringify({ at: now })}\n`,
			"utf8",
		);
	} catch {
		// comment: a lost miss record only costs one more scan at the next check.
	}
}

function clearLocateMiss(stateRoot: string, key: string): void {
	try {
		fs.rmSync(locateMissPath(stateRoot, key), { force: true });
	} catch {
		// comment: a stale miss record only skips the scan until it expires.
	}
}

export function acceptedTranscriptPath(
	value: unknown,
	sessionId: string,
): string | null {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > MAX_PATH_LENGTH ||
		/[\u0000-\u001f\u007f]/u.test(value) ||
		!path.isAbsolute(value)
	) {
		return null;
	}
	return path.basename(value) === `${sessionId}.jsonl` ? value : null;
}

export function readTranscriptStatsState(
	stateRoot: string,
	key: string,
): TranscriptStatsState | null {
	try {
		const parsed = transcriptStatsStateSchema.safeParse(
			JSON.parse(fs.readFileSync(transcriptStatsPath(stateRoot, key), "utf8")),
		);
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

export function writeTranscriptStatsState(
	stateRoot: string,
	key: string,
	state: TranscriptStatsState,
): void {
	ensureCheckpointStateDir(stateRoot);
	const target = transcriptStatsPath(stateRoot, key);
	const temp = `${target}.${process.pid}.tmp`;
	try {
		fs.writeFileSync(
			temp,
			`${JSON.stringify(transcriptStatsStateSchema.parse(state))}\n`,
			"utf8",
		);
		fs.renameSync(temp, target);
	} finally {
		fs.rmSync(temp, { force: true });
	}
}

function zeroUsage(): UsageTotals {
	return { input: 0, cache_read: 0, cache_creation: 0 };
}

function newState(pathHash: string, ino: number): TranscriptStatsState {
	return {
		schema_version: TRANSCRIPT_STATS_SCHEMA,
		path_hash: pathHash,
		ino,
		offset: 0,
		skip_to_newline: false,
		usage: zeroUsage(),
		baseline: null,
		baseline_at: null,
		recent_message_ids: [],
		teammates: [],
		teammates_started: 0,
		teammates_ended: 0,
		subagents: [],
		subagents_started: 0,
		pending_stops: [],
		stop_results: { stopped: 0, no_task: 0, not_running: 0, other_error: 0 },
	};
}

function unavailable(reason: TranscriptUnavailableReason): TranscriptStats {
	return {
		status: TranscriptStatsStatus.Unavailable,
		reason,
		note: null,
		read_bytes: 0,
		total_bytes: 0,
		teammates_started: 0,
		teammates_ended: 0,
		teammates_open: [],
		subagents_started: 0,
		subagents_ended: 0,
		stop_results: { stopped: 0, no_task: 0, not_running: 0, other_error: 0 },
		session: zeroUsage(),
		since: zeroUsage(),
		since_at: null,
		since_first: true,
		since_messages: null,
		since_read_bytes: 0,
		since_total_bytes: 0,
		read_until_at: null,
		transcript_path: null,
		located: false,
	};
}

interface PreviousCheck {
	cursor: ReadCursor;
	at: string;
	ids: string[];
}

interface ResolvedTranscript {
	path: string;
	located: boolean;
}

function resolveTranscript(
	input: TranscriptStatsInput,
	saved: TranscriptStatsState | null,
): ResolvedTranscript | TranscriptUnavailableReason {
	if (input.transcript_path !== undefined && input.transcript_path !== null) {
		const accepted = acceptedTranscriptPath(
			input.transcript_path,
			input.session_id,
		);
		return accepted
			? { path: accepted, located: false }
			: TranscriptUnavailableReason.InvalidPath;
	}
	if (!input.locate) return TranscriptUnavailableReason.NoPath;
	const remembered = saved?.located_path;
	if (
		remembered &&
		sha256(remembered) === saved?.path_hash &&
		acceptedLocatedTranscript(remembered, input.session_id)
	) {
		return { path: remembered, located: true };
	}
	const persist = input.persist !== false;
	// comment: a miss repeats until the session file appears, so the scan of every project folder runs at most once per TTL.
	const scan =
		input.fresh === true ||
		!recentLocateMiss(input.state_root, input.key, input.now);
	const found = locateClaudeTranscript({
		...input.locate,
		session_id: input.session_id,
		scan,
	});
	const accepted = found.path
		? acceptedTranscriptPath(found.path, input.session_id)
		: null;
	if (!persist) {
		return accepted
			? { path: accepted, located: true }
			: TranscriptUnavailableReason.NotFound;
	}
	if (!accepted) {
		if (found.scanned) {
			writeLocateMiss(input.state_root, input.key, input.now);
		}
		return TranscriptUnavailableReason.NotFound;
	}
	clearLocateMiss(input.state_root, input.key);
	return { path: accepted, located: true };
}

function previousCheck(
	saved: TranscriptStatsState,
	size: number,
): PreviousCheck | null {
	if (saved.check_cursor && saved.check_at) {
		return saved.check_cursor.offset <= size
			? {
					cursor: { ...saved.check_cursor },
					at: saved.check_at,
					ids: [...(saved.check_message_ids ?? [])],
				}
			: null;
	}
	// comment: a state written before check_cursor existed has its offset at the end of the last caught-up check only while the totals still equal the baseline; else the offset is inside a backlog.
	if (saved.baseline_at && sameUsage(saved.baseline, saved.usage)) {
		return {
			cursor: { offset: saved.offset, skip_to_newline: saved.skip_to_newline },
			at: saved.baseline_at,
			ids: saved.recent_message_ids.slice(-MAX_SEAM_MESSAGE_IDS),
		};
	}
	return null;
}

function sameUsage(left: UsageTotals | null, right: UsageTotals): boolean {
	return (
		left !== null &&
		left.input === right.input &&
		left.cache_read === right.cache_read &&
		left.cache_creation === right.cache_creation
	);
}

export function openTranscript(file: string, located: boolean): number | null {
	let fd: number;
	try {
		// comment: O_NONBLOCK keeps a FIFO open from waiting for a writer; O_NOFOLLOW keeps a located file swapped for a link after its check from being read.
		fd = fs.openSync(
			file,
			located ? LOCATED_OPEN_FLAGS : TRANSCRIPT_OPEN_FLAGS,
		);
	} catch {
		return null;
	}
	try {
		const stat = fs.fstatSync(fd);
		const uid = process.getuid?.();
		const owned = !located || uid === undefined || stat.uid === uid;
		if (stat.isFile() && owned) return fd;
	} catch {
		// comment: the descriptor is closed below.
	}
	fs.closeSync(fd);
	return null;
}

export function collectTranscriptStats(
	input: TranscriptStatsInput,
): TranscriptStats {
	const saved = readTranscriptStatsState(input.state_root, input.key);
	const target = resolveTranscript(input, saved);
	if (typeof target === "string") return unavailable(target);
	const transcript = target.path;
	const fd = openTranscript(transcript, target.located);
	if (fd === null) return unavailable(TranscriptUnavailableReason.ReadFailed);
	try {
		const stat = fs.fstatSync(fd);
		const pathHash = sha256(transcript);
		const sameFile =
			saved !== null &&
			saved.path_hash === pathHash &&
			saved.ino === stat.ino &&
			stat.size >= saved.offset;
		const restarted = saved !== null && !sameFile;
		const check = sameFile && saved ? previousCheck(saved, stat.size) : null;
		const state =
			sameFile && saved && input.fresh !== true
				? saved
				: newState(pathHash, stat.ino);
		const clock = input.clock ?? Date.now;
		const started = clock();
		const budgetMs = input.budget_ms ?? TRANSCRIPT_READ_BUDGET_MS;
		const interval = check
			? readInterval(fd, check, stat.size, {
					started,
					clock,
					budget_ms: Math.min(
						budgetMs,
						input.interval_budget_ms ?? INTERVAL_READ_BUDGET_MS,
					),
					max_bytes: input.interval_max_bytes ?? INTERVAL_READ_MAX_BYTES,
				})
			: null;
		const forward = readNewLines(
			fd,
			state,
			stat.size,
			{
				started,
				clock,
				budget_ms: budgetMs,
				max_bytes: input.max_bytes ?? TRANSCRIPT_READ_MAX_BYTES,
			},
			(line) => foldLine(state, line),
		);
		const caughtUp = !forward.stopped_early;
		const totals = state.usage;
		const minute = Math.floor(Date.parse(input.now) / 60000);
		const recent = (state.minutes ?? []).filter(
			(b) => b.minute <= minute && b.minute > minute - 60,
		);
		const result: TranscriptStats = {
			budget: {
				latest: caughtUp ? (state.latest_input ?? null) : null,
				input: recent.reduce((n, b) => n + b.tokens, 0),
				calls: recent.reduce((n, b) => n + b.calls, 0),
			},
			status: caughtUp
				? TranscriptStatsStatus.Ready
				: TranscriptStatsStatus.CatchingUp,
			reason: null,
			// comment: a fresh read counts from the start anyway, and its path can be spelled unlike the hook path, so a replace note would be false.
			note:
				restarted && input.fresh !== true
					? TranscriptStatsNote.Restarted
					: null,
			read_bytes: state.offset,
			total_bytes: stat.size,
			teammates_started: state.teammates_started,
			teammates_ended: state.teammates_ended,
			teammates_open: state.teammates
				.filter((item) => !item.ended)
				.map((item) => item.name),
			subagents_started: state.subagents_started,
			subagents_ended: state.subagents.filter((item) => item.ended).length,
			stop_results: { ...state.stop_results },
			session: { ...totals },
			since: interval ? { ...interval.usage } : { ...totals },
			since_at: check?.at ?? null,
			since_first: check === null,
			since_messages: interval ? interval.messages : null,
			since_read_bytes: interval?.read_bytes ?? 0,
			since_total_bytes: interval?.total_bytes ?? 0,
			read_until_at: state.read_until_at ?? null,
			transcript_path: transcript,
			located: target.located,
		};
		if (input.persist !== false) {
			const next = nextCheck(fd, stat.size, interval, caughtUp ? state : null);
			const { located_path: _previous, ...rest } = state;
			writeTranscriptStatsState(input.state_root, input.key, {
				...rest,
				...(target.located ? { located_path: transcript } : {}),
				baseline: caughtUp ? { ...totals } : state.baseline,
				baseline_at: caughtUp ? input.now : state.baseline_at,
				check_cursor: next.cursor,
				check_at: input.now,
				check_message_ids: next.ids,
			});
		}
		return result;
	} catch {
		return unavailable(TranscriptUnavailableReason.ReadFailed);
	} finally {
		fs.closeSync(fd);
	}
}

function readInterval(
	fd: number,
	check: PreviousCheck,
	size: number,
	limits: ReadLimits,
): IntervalUsage {
	const cursor = { ...check.cursor };
	const start = cursor.offset;
	const seen = [...check.ids];
	const totals = { usage: zeroUsage(), messages: 0 };
	const read = readNewLines(fd, cursor, size, limits, (line) =>
		foldUsageLine(totals, seen, line),
	);
	return {
		usage: totals.usage,
		messages: totals.messages,
		ids: seen.slice(-MAX_SEAM_MESSAGE_IDS),
		read_bytes: cursor.offset - start,
		total_bytes: size - start,
		cursor,
		complete: !read.stopped_early,
	};
}

function nextCheck(
	fd: number,
	size: number,
	interval: IntervalUsage | null,
	caughtUp: TranscriptStatsState | null,
): { cursor: ReadCursor; ids: string[] } {
	if (interval?.complete) return { cursor: interval.cursor, ids: interval.ids };
	if (caughtUp) {
		return {
			cursor: {
				offset: caughtUp.offset,
				skip_to_newline: caughtUp.skip_to_newline,
			},
			ids: caughtUp.recent_message_ids.slice(-MAX_SEAM_MESSAGE_IDS),
		};
	}
	return tailCursor(fd, size);
}

// comment: the next interval starts after the last complete line, and the ids of that tail keep a message split over the seam from counting twice.
function tailCursor(
	fd: number,
	size: number,
): { cursor: ReadCursor; ids: string[] } {
	const length = Math.min(READ_CHUNK_BYTES, size);
	const position = size - length;
	const buffer = Buffer.allocUnsafe(length);
	const bytes = length > 0 ? fs.readSync(fd, buffer, 0, length, position) : 0;
	const chunk = buffer.subarray(0, bytes);
	const last = chunk.lastIndexOf(NEWLINE);
	if (last === -1) {
		return {
			cursor:
				position === 0
					? { offset: 0, skip_to_newline: false }
					: { offset: size, skip_to_newline: true },
			ids: [],
		};
	}
	const first = position === 0 ? 0 : chunk.indexOf(NEWLINE) + 1;
	const seen: string[] = [];
	const totals = { usage: zeroUsage(), messages: 0 };
	let start = first;
	while (start <= last) {
		const end = chunk.indexOf(NEWLINE, start);
		if (end === -1) break;
		foldUsageLine(totals, seen, chunk.subarray(start, end));
		start = end + 1;
	}
	return {
		cursor: { offset: position + last + 1, skip_to_newline: false },
		ids: seen.slice(-MAX_SEAM_MESSAGE_IDS),
	};
}

function addUsage(
	totals: UsageTotals,
	usage: Record<string, unknown>,
): UsageTotals {
	return {
		input: totals.input + tokenCount(usage.input_tokens),
		cache_read: totals.cache_read + tokenCount(usage.cache_read_input_tokens),
		cache_creation:
			totals.cache_creation + tokenCount(usage.cache_creation_input_tokens),
	};
}

function foldUsageLine(
	totals: { usage: UsageTotals; messages: number },
	seen: string[],
	line: Buffer,
): void {
	if (!line.includes(USAGE_MARKER)) return;
	let record: Record<string, unknown> | null;
	try {
		record = asObject(JSON.parse(line.toString("utf8")));
	} catch {
		return;
	}
	if (!record || record.isSidechain === true || record.type !== "assistant") {
		return;
	}
	const message = asObject(record.message);
	const id = stringValue(message?.id);
	const usage = asObject(message?.usage);
	if (!id || !usage || seen.includes(id)) return;
	seen.push(id);
	if (seen.length > MAX_RECENT_MESSAGE_IDS) seen.shift();
	totals.usage = addUsage(totals.usage, usage);
	totals.messages += 1;
}

function readNewLines(
	fd: number,
	cursor: ReadCursor,
	size: number,
	limits: ReadLimits,
	onLine: (line: Buffer) => void,
): { stopped_early: boolean } {
	let consumed = 0;
	let carry: Buffer = Buffer.alloc(0);
	while (cursor.offset + carry.length < size) {
		if (
			consumed >= limits.max_bytes ||
			limits.clock() - limits.started >= limits.budget_ms
		) {
			return { stopped_early: true };
		}
		const position = cursor.offset + carry.length;
		const length = Math.min(
			READ_CHUNK_BYTES,
			size - position,
			limits.max_bytes - consumed,
		);
		const chunk = Buffer.allocUnsafe(length);
		const bytes = fs.readSync(fd, chunk, 0, length, position);
		if (bytes <= 0) break;
		consumed += bytes;
		const buffer =
			carry.length > 0
				? Buffer.concat([carry, chunk.subarray(0, bytes)])
				: chunk.subarray(0, bytes);
		let start = 0;
		let newline = buffer.indexOf(NEWLINE, start);
		while (newline !== -1) {
			if (cursor.skip_to_newline) {
				cursor.skip_to_newline = false;
			} else {
				onLine(buffer.subarray(start, newline));
			}
			cursor.offset += newline + 1 - start;
			start = newline + 1;
			newline = buffer.indexOf(NEWLINE, start);
		}
		carry = buffer.subarray(start);
		// comment: a single line longer than one chunk is skipped, so a huge tool output can never stall the offset.
		if (carry.length >= READ_CHUNK_BYTES) {
			cursor.offset += carry.length;
			cursor.skip_to_newline = true;
			carry = Buffer.alloc(0);
		}
	}
	return { stopped_early: false };
}

function foldLine(state: TranscriptStatsState, line: Buffer): void {
	if (!LINE_MARKERS.some((marker) => line.includes(marker))) return;
	let record: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(line.toString("utf8"));
		const object = asObject(parsed);
		if (!object) return;
		record = object;
	} catch {
		return;
	}
	if (record.isSidechain === true) return;
	if (record.type === "assistant") {
		foldAssistant(state, record);
	} else if (record.type === "user") {
		foldUser(state, record);
	} else if (record.type === "attachment") {
		foldAttachment(state, asObject(record.attachment));
	}
}

// comment: Claude Code can record a background agent's completion notice only as a queued-command attachment, never as a user line.
function foldAttachment(
	state: TranscriptStatsState,
	attachment: Record<string, unknown> | null,
): void {
	if (
		attachment?.type !== QUEUED_COMMAND ||
		attachment.commandMode !== TASK_NOTIFICATION_MODE
	) {
		return;
	}
	const prompt = attachment.prompt;
	if (typeof prompt === "string") {
		foldText(state, prompt);
	} else if (Array.isArray(prompt)) {
		foldText(state, blockText(prompt));
	}
}

function foldAssistant(
	state: TranscriptStatsState,
	record: Record<string, unknown>,
): void {
	const message = asObject(record.message);
	if (!message) return;
	const id = stringValue(message.id);
	const usage = asObject(message.usage);
	if (id && usage && !state.recent_message_ids.includes(id)) {
		state.recent_message_ids = [...state.recent_message_ids, id].slice(
			-MAX_RECENT_MESSAGE_IDS,
		);
		state.usage = addUsage(state.usage, usage);
		const one = addUsage(zeroUsage(), usage);
		const tokens = one.input + one.cache_read + one.cache_creation;
		if (tokens > 0) {
			state.latest_input = tokens;
			const minute = Math.floor(
				Date.parse(stringValue(record.timestamp) ?? "") / 60000,
			);
			if (Number.isFinite(minute)) {
				const bins = (state.minutes ??= []);
				const found = bins.find((b) => b.minute === minute);
				if (found) {
					found.tokens += tokens;
					found.calls++;
				} else {
					bins.push({ minute, tokens, calls: 1 });
					bins.sort((a, b) => b.minute - a.minute);
					if (bins.length > 60) bins.pop();
				}
			}
		}
		state.read_until_at = stringValue(record.timestamp) ?? state.read_until_at;
	}
	const content = Array.isArray(message.content) ? message.content : [];
	for (const raw of content) {
		const block = asObject(raw);
		if (block?.type !== "tool_use" || block.name !== "TaskStop") continue;
		const useId = stringValue(block.id);
		const target = stringValue(asObject(block.input)?.task_id);
		if (!useId || !target) continue;
		state.pending_stops = [
			...state.pending_stops.filter((item) => item.tool_use_id !== useId),
			{ tool_use_id: useId, target },
		].slice(-MAX_PENDING_STOPS);
	}
}

function foldUser(
	state: TranscriptStatsState,
	record: Record<string, unknown>,
): void {
	const message = asObject(record.message);
	const content = message?.content;
	const result = asObject(record.toolUseResult);
	if (result) foldToolUseResult(state, result);
	if (Array.isArray(content)) {
		for (const raw of content) {
			const block = asObject(raw);
			if (block?.type === "tool_result") {
				foldStopResult(state, block, result);
			} else if (block?.type === "text") {
				foldText(state, stringValue(block.text) ?? "");
			}
		}
	} else if (typeof content === "string") {
		foldText(state, content);
	}
}

function foldToolUseResult(
	state: TranscriptStatsState,
	result: Record<string, unknown>,
): void {
	const status = result.status;
	const agentId = stringValue(result.agentId) ?? stringValue(result.agent_id);
	if (status === "teammate_spawned") {
		const name = stringValue(result.name);
		if (!name) return;
		const generation = state.teammates
			.filter((item) => item.name === name)
			.reduce((highest, item) => Math.max(highest, item.generation), 0);
		state.teammates = boundAgents([
			...state.teammates,
			{ name, agent_id: agentId, generation: generation + 1, ended: false },
		]);
		state.teammates_started += 1;
		return;
	}
	if ((status === "async_launched" || status === "completed") && agentId) {
		state.subagents = boundAgents([
			...state.subagents.filter((item) => item.agent_id !== agentId),
			{
				agent_id: agentId,
				name: stringValue(result.name),
				ended: status === "completed",
			},
		]);
		state.subagents_started += 1;
		return;
	}
	const resumed =
		stringValue(result.resumedAgentId) ?? stringValue(result.revivedAgentId);
	if (resumed && result.success === true) {
		reopenAgent(state, resumed, stringValue(asObject(result.pin)?.name));
	}
}

function reopenAgent(
	state: TranscriptStatsState,
	agentId: string,
	name: string | null,
): void {
	const subagent = state.subagents.find((item) => item.agent_id === agentId);
	if (subagent) {
		subagent.ended = false;
		return;
	}
	const teammate = findTeammate(
		state,
		(item) => item.agent_id === agentId,
		(item) => name !== null && item.name === name,
		true,
	);
	if (teammate) markTeammate(state, teammate, false);
}

type Teammate = TranscriptStatsState["teammates"][number];

function findTeammate(
	state: TranscriptStatsState,
	byId: (item: Teammate) => boolean,
	byName: (item: Teammate) => boolean,
	preferEnded: boolean,
): Teammate | undefined {
	const idMatches = state.teammates.filter(byId);
	const matches =
		idMatches.length > 0 ? idMatches : state.teammates.filter(byName);
	const preferred = matches.filter((item) => item.ended === preferEnded);
	return preferred.at(-1) ?? matches.at(-1);
}

function markTeammate(
	state: TranscriptStatsState,
	teammate: Teammate,
	ended: boolean,
): void {
	if (teammate.ended === ended) return;
	teammate.ended = ended;
	state.teammates_ended = Math.max(0, state.teammates_ended + (ended ? 1 : -1));
}

function foldStopResult(
	state: TranscriptStatsState,
	block: Record<string, unknown>,
	result: Record<string, unknown> | null,
): void {
	const useId = stringValue(block.tool_use_id);
	const pending = state.pending_stops.find(
		(item) => item.tool_use_id === useId,
	);
	if (!pending) return;
	state.pending_stops = state.pending_stops.filter(
		(item) => item.tool_use_id !== useId,
	);
	const text = `${stringValue(result?.message) ?? ""}\n${blockText(block.content)}`;
	if (
		block.is_error !== true &&
		result !== null &&
		/Successfully stopped/u.test(text)
	) {
		state.stop_results.stopped += 1;
		setAgentEnded(state, pending.target, true);
	} else if (/No task found/u.test(text)) {
		state.stop_results.no_task += 1;
	} else if (/is not running/u.test(text)) {
		state.stop_results.not_running += 1;
	} else {
		state.stop_results.other_error += 1;
	}
}

function foldText(state: TranscriptStatsState, text: string): void {
	if (text.includes("<task-notification>")) {
		for (const match of text.matchAll(TASK_NOTIFICATION)) {
			const id = match[1]?.trim();
			const status = match[2]?.trim();
			if (!id || !status) continue;
			const subagent = state.subagents.find((item) => item.agent_id === id);
			if (subagent) subagent.ended = status !== RUNNING_STATUS;
		}
	}
	if (text.includes("teammate_terminated")) {
		for (const match of text.matchAll(TEAMMATE_TERMINATED)) {
			const name = match[1];
			if (name) setAgentEnded(state, name, true);
		}
	}
}

function setAgentEnded(
	state: TranscriptStatsState,
	target: string,
	ended: boolean,
): void {
	const teammate = findTeammate(
		state,
		(item) => item.agent_id === target,
		(item) => item.name === target || target.startsWith(`${item.name}@`),
		!ended,
	);
	if (teammate) {
		markTeammate(state, teammate, ended);
		return;
	}
	const subagent = state.subagents.find(
		(item) => item.agent_id === target || item.name === target,
	);
	if (subagent) subagent.ended = ended;
}

function boundAgents<T>(items: T[]): T[] {
	return items.slice(-MAX_TRACKED_AGENTS);
}

function blockText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((item) => stringValue(asObject(item)?.text) ?? "")
		.join("\n");
}

function tokenCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: 0;
}

function stringValue(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function asObject(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

export function displayName(name: string): string {
	return name.replace(/[\u0000-\u001f\u007f]/gu, "").slice(0, MAX_NAME_LENGTH);
}
