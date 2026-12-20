import type { TranscriptLocateInput } from "../core/checkpoint_transcript_locate.js";
import {
	collectTranscriptStats,
	displayName,
	type TranscriptStats,
	TranscriptStatsStatus,
	type UsageTotals,
} from "../core/checkpoint_transcript_stats.js";

export const CHECKPOINT_TRANSCRIPT_PATH_FIELD = "checkpoint_transcript_path";
export const CHECKPOINT_STATS_HEADER =
	"Counted by the hook from this session's transcript (lead session file):";
export const CHECKPOINT_STATS_COMMAND_HEADER =
	"Counted by `anamnesis checkpoint stats` from the whole transcript (lead session file):";
export const CHECKPOINT_NO_END_RECORD_LINE =
	"No end record does not prove it is running; check with ListAgents, then TaskStop each finished one.";
export const CHECKPOINT_LOCATED_LINE =
	"- Note: transcript found by session id; the hook wrapper is old (run `anamnesis apply --allow-exec-adapters`).";
export function checkpointStatsCommandLine(sessionId: string): string {
	return `- To count them now, run \`anamnesis checkpoint stats --session ${sessionId}\`.`;
}
const MAX_LISTED_NAMES = 40;
const FEW_MESSAGES = 5;
const MB = 1024 * 1024;

export function overBudget(stats: TranscriptStats): boolean {
	const b = stats.budget;
	return !!b && ((b.latest ?? 0) >= 200_000 || b.input >= 10_000_000);
}
export interface CheckpointStatsInput {
	onStats?: (stats: TranscriptStats) => void;
	persist?: boolean;
	state_root: string;
	key: string;
	session_id: string;
	payload: Record<string, unknown> | null;
	now: string;
	locate?: Omit<TranscriptLocateInput, "session_id">;
}

export function checkpointStatsBlock(input: CheckpointStatsInput): string {
	let stats: TranscriptStats;
	try {
		stats = collectTranscriptStats({
			state_root: input.state_root,
			persist: input.persist ?? true,
			key: input.key,
			session_id: input.session_id,
			transcript_path: input.payload?.[CHECKPOINT_TRANSCRIPT_PATH_FIELD],
			now: input.now,
			...(input.locate ? { locate: input.locate } : {}),
		});
	} catch {
		return renderNotChecked("transcript not readable", input.session_id);
	}
	input.onStats?.(stats);
	return renderCheckpointStats(stats, input.session_id);
}

export function renderCheckpointStats(
	stats: TranscriptStats,
	sessionId: string | null = null,
	header: string = CHECKPOINT_STATS_HEADER,
): string {
	if (stats.status === TranscriptStatsStatus.Unavailable) {
		return renderNotChecked(
			stats.reason ?? "transcript not readable",
			sessionId,
			header,
		);
	}
	const partial = stats.status === TranscriptStatsStatus.CatchingUp;
	const open = groupNames(stats.teammates_open.map(displayName));
	const listed = open.slice(0, MAX_LISTED_NAMES);
	const more = open.length - listed.length;
	const openText =
		stats.teammates_open.length === 0
			? "No end record: 0."
			: `No end record: ${stats.teammates_open.length}: ${listed.join(", ")}${more > 0 ? ` (+${more} more)` : ""}. ${CHECKPOINT_NO_END_RECORD_LINE}`;
	const stops = stats.stop_results;
	return [
		header,
		`- Teammates started: ${stats.teammates_started}. Ended (TaskStop or shutdown notice): ${stats.teammates_ended}. ${openText}`,
		`- Background subagents started: ${stats.subagents_started}. Finished: ${stats.subagents_ended}.`,
		`- TaskStop results: stopped ${stops.stopped}, no task found ${stops.no_task}, not running ${stops.not_running}, other errors ${stops.other_error}.`,
		`- Cache hit rate (lead only): since last check ${sinceText(stats, partial)}, whole session ${wholeText(stats, partial)}.`,
		...(stats.budget
			? [
					`- Lead input tokens (cache included): latest request ${stats.budget.latest ?? "unknown"}; observed in last 60 minute buckets ${stats.budget.calls ? stats.budget.input + " across " + stats.budget.calls + " calls" : "unknown"}. Not billed usage.`,
				]
			: []),
		...(overBudget(stats)
			? [
					"Input budget reached. Save Work progress and handoff; avoid polling, new delegation and timer rearming.",
				]
			: []),
		...(partial
			? [
					`- Partial: the first ${percent(stats.read_bytes, stats.total_bytes)}% of the transcript is read (${megabytes(stats.read_bytes)} of ${megabytes(stats.total_bytes)} MB${stats.read_until_at ? `, up to ${stats.read_until_at}` : ""}); the counts above cover that part, and the next check continues.`,
				]
			: []),
		...(stats.located ? [CHECKPOINT_LOCATED_LINE] : []),
		...(stats.note ? [`- Note: ${stats.note}.`] : []),
		...(sessionId && usageTotal(stats.session) <= 0
			? [checkpointStatsCommandLine(sessionId)]
			: []),
	].join("\n");
}

function sinceText(stats: TranscriptStats, partial: boolean): string {
	if (stats.since_first) {
		return partial
			? "(first check) see whole session"
			: `(first check, whole session) ${hitRate(stats.since)}`;
	}
	const at = stats.since_at ? `(${stats.since_at}) ` : "";
	const messages =
		stats.since_messages !== null &&
		stats.since_messages < FEW_MESSAGES &&
		usageTotal(stats.since) > 0
			? ` (${stats.since_messages} messages)`
			: "";
	const cut =
		stats.since_read_bytes < stats.since_total_bytes
			? ` (first ${megabytes(stats.since_read_bytes)} of ${megabytes(stats.since_total_bytes)} MB of this interval)`
			: "";
	return `${at}${hitRate(stats.since)}${messages}${cut}`;
}

function wholeText(stats: TranscriptStats, partial: boolean): string {
	if (!partial) return hitRate(stats.session);
	const until = stats.read_until_at ? `, up to ${stats.read_until_at}` : "";
	return `${hitRate(stats.session)} (first ${percent(stats.read_bytes, stats.total_bytes)}% of transcript read${until})`;
}

function groupNames(names: string[]): string[] {
	const counts = new Map<string, number>();
	for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
	return [...counts].map(([name, count]) =>
		count > 1 ? `${name} ×${count}` : name,
	);
}

function renderNotChecked(
	reason: string,
	sessionId: string | null,
	header: string = CHECKPOINT_STATS_HEADER,
): string {
	return [
		header,
		`- Teammates, subagents, TaskStop results: not checked (${reason}).`,
		`- Cache hit rate: not checked (${reason}).`,
		...(sessionId ? [checkpointStatsCommandLine(sessionId)] : []),
	].join("\n");
}

function usageTotal(usage: UsageTotals): number {
	return usage.input + usage.cache_read + usage.cache_creation;
}

export function hitRate(usage: UsageTotals): string {
	const total = usageTotal(usage);
	if (total <= 0) return "not checked (no token usage)";
	return `${((usage.cache_read / total) * 100).toFixed(1)}%`;
}

function percent(part: number, whole: number): string {
	return whole > 0 ? Math.floor((part / whole) * 100).toString() : "0";
}

function megabytes(bytes: number): string {
	return (bytes / MB).toFixed(1);
}
