import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { sha256 } from "../util/hash.js";
import {
	checkpointStateDir,
	ensureCheckpointStateDir,
} from "./checkpoint_state.js";

export const TRANSCRIPT_STATS_SCHEMA =
	"anamnesis.checkpoint-transcript-stats.v1";
export const TRANSCRIPT_READ_BUDGET_MS = 400;
export const TRANSCRIPT_READ_MAX_BYTES = 128 * 1024 * 1024;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_PATH_LENGTH = 4096;
const MAX_RECENT_MESSAGE_IDS = 256;
const MAX_PENDING_STOPS = 256;
const MAX_TRACKED_AGENTS = 4096;
const MAX_NAME_LENGTH = 64;
const NEWLINE = 0x0a;
// comment: win32 has no O_NONBLOCK constant, so the flag is left out there.
const TRANSCRIPT_OPEN_FLAGS =
	fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);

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
].map((marker) => Buffer.from(marker, "utf8"));

const TASK_NOTIFICATION =
	/<task-notification>[\s\S]*?<task-id>([^<]+)<\/task-id>[\s\S]*?<status>([^<]+)<\/status>/gu;
const TEAMMATE_TERMINATED =
	/"type"\s*:\s*"teammate_terminated"\s*,\s*"message"\s*:\s*"(.+?) has shut down\./gu;
const RUNNING_STATUS = "running";

export const TranscriptStatsStatus = {
	Ready: "ready",
	CatchingUp: "catching_up",
	Unavailable: "unavailable",
} as const;
export type TranscriptStatsStatus =
	(typeof TranscriptStatsStatus)[keyof typeof TranscriptStatsStatus];

export const TranscriptUnavailableReason = {
	NoPath: "no transcript path",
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

const transcriptStatsStateSchema = z
	.object({
		schema_version: z.literal(TRANSCRIPT_STATS_SCHEMA),
		path_hash: z.string(),
		ino: z.number().nonnegative(),
		offset: z.number().int().nonnegative(),
		skip_to_newline: z.boolean(),
		usage: usageTotalsSchema,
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
	since: UsageTotals;
	since_at: string | null;
}

export interface TranscriptStatsInput {
	state_root: string;
	key: string;
	session_id: string;
	transcript_path: unknown;
	now: string;
	budget_ms?: number;
	max_bytes?: number;
	clock?: () => number;
}

export function transcriptStatsPath(stateRoot: string, key: string): string {
	return path.join(checkpointStateDir(stateRoot), `stats-${key}.json`);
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
	};
}

export function collectTranscriptStats(
	input: TranscriptStatsInput,
): TranscriptStats {
	if (input.transcript_path === undefined || input.transcript_path === null) {
		return unavailable(TranscriptUnavailableReason.NoPath);
	}
	const transcript = acceptedTranscriptPath(
		input.transcript_path,
		input.session_id,
	);
	if (!transcript) return unavailable(TranscriptUnavailableReason.InvalidPath);
	let fd: number;
	try {
		// comment: O_NONBLOCK keeps a FIFO open from waiting for a writer; fstat below then rejects anything but a regular file.
		fd = fs.openSync(transcript, TRANSCRIPT_OPEN_FLAGS);
	} catch {
		return unavailable(TranscriptUnavailableReason.ReadFailed);
	}
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) {
			return unavailable(TranscriptUnavailableReason.ReadFailed);
		}
		const pathHash = sha256(transcript);
		const saved = readTranscriptStatsState(input.state_root, input.key);
		const restarted =
			saved !== null &&
			(saved.path_hash !== pathHash ||
				saved.ino !== stat.ino ||
				stat.size < saved.offset);
		const state = saved && !restarted ? saved : newState(pathHash, stat.ino);
		const read = readNewLines(fd, state, stat.size, input);
		const caughtUp = !read.stopped_early;
		const totals = state.usage;
		const result: TranscriptStats = {
			status: caughtUp
				? TranscriptStatsStatus.Ready
				: TranscriptStatsStatus.CatchingUp,
			reason: null,
			note: restarted ? TranscriptStatsNote.Restarted : null,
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
			since: subtractUsage(totals, state.baseline),
			since_at: state.baseline_at,
		};
		const next = caughtUp
			? { ...state, baseline: { ...totals }, baseline_at: input.now }
			: state;
		writeTranscriptStatsState(input.state_root, input.key, next);
		return result;
	} catch {
		return unavailable(TranscriptUnavailableReason.ReadFailed);
	} finally {
		fs.closeSync(fd);
	}
}

function subtractUsage(
	totals: UsageTotals,
	baseline: UsageTotals | null,
): UsageTotals {
	if (!baseline) return { ...totals };
	return {
		input: Math.max(0, totals.input - baseline.input),
		cache_read: Math.max(0, totals.cache_read - baseline.cache_read),
		cache_creation: Math.max(
			0,
			totals.cache_creation - baseline.cache_creation,
		),
	};
}

function readNewLines(
	fd: number,
	state: TranscriptStatsState,
	size: number,
	input: TranscriptStatsInput,
): { stopped_early: boolean } {
	const clock = input.clock ?? Date.now;
	const started = clock();
	const budgetMs = input.budget_ms ?? TRANSCRIPT_READ_BUDGET_MS;
	const maxBytes = input.max_bytes ?? TRANSCRIPT_READ_MAX_BYTES;
	let consumed = 0;
	let carry: Buffer = Buffer.alloc(0);
	while (state.offset + carry.length < size) {
		if (consumed >= maxBytes || clock() - started >= budgetMs) {
			return { stopped_early: true };
		}
		const position = state.offset + carry.length;
		const length = Math.min(
			READ_CHUNK_BYTES,
			size - position,
			maxBytes - consumed,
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
			if (state.skip_to_newline) {
				state.skip_to_newline = false;
			} else {
				foldLine(state, buffer.subarray(start, newline));
			}
			state.offset += newline + 1 - start;
			start = newline + 1;
			newline = buffer.indexOf(NEWLINE, start);
		}
		carry = buffer.subarray(start);
		// comment: a single line longer than one chunk is skipped, so a huge tool output can never stall the offset.
		if (carry.length >= READ_CHUNK_BYTES) {
			state.offset += carry.length;
			state.skip_to_newline = true;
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
		state.usage = {
			input: state.usage.input + tokenCount(usage.input_tokens),
			cache_read:
				state.usage.cache_read + tokenCount(usage.cache_read_input_tokens),
			cache_creation:
				state.usage.cache_creation +
				tokenCount(usage.cache_creation_input_tokens),
		};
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
	state.teammates_ended = Math.max(
		0,
		state.teammates_ended + (ended ? 1 : -1),
	);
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
