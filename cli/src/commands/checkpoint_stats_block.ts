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
export const CHECKPOINT_NO_END_RECORD_LINE =
	"No end record does not prove it is running; check with ListAgents, then TaskStop each finished one.";
const MAX_LISTED_NAMES = 40;
const MB = 1024 * 1024;

export interface CheckpointStatsInput {
	state_root: string;
	key: string;
	session_id: string;
	payload: Record<string, unknown> | null;
	now: string;
}

export function checkpointStatsBlock(input: CheckpointStatsInput): string {
	let stats: TranscriptStats;
	try {
		stats = collectTranscriptStats({
			state_root: input.state_root,
			key: input.key,
			session_id: input.session_id,
			transcript_path: input.payload?.[CHECKPOINT_TRANSCRIPT_PATH_FIELD],
			now: input.now,
		});
	} catch {
		return renderNotChecked("transcript not readable");
	}
	return renderCheckpointStats(stats);
}

export function renderCheckpointStats(stats: TranscriptStats): string {
	if (stats.status === TranscriptStatsStatus.Unavailable) {
		return renderNotChecked(stats.reason ?? "transcript not readable");
	}
	const note = stats.note ? [`- Note: ${stats.note}.`] : [];
	if (stats.status === TranscriptStatsStatus.CatchingUp) {
		return [
			renderNotChecked(
				`reading the transcript: ${megabytes(stats.read_bytes)} of ${megabytes(stats.total_bytes)} MB; the next check continues`,
			),
			...note,
		].join("\n");
	}
	const open = groupNames(stats.teammates_open.map(displayName));
	const listed = open.slice(0, MAX_LISTED_NAMES);
	const more = open.length - listed.length;
	const openText =
		stats.teammates_open.length === 0
			? "No end record: 0."
			: `No end record: ${stats.teammates_open.length}: ${listed.join(", ")}${more > 0 ? ` (+${more} more)` : ""}. ${CHECKPOINT_NO_END_RECORD_LINE}`;
	const stops = stats.stop_results;
	return [
		CHECKPOINT_STATS_HEADER,
		`- Teammates started: ${stats.teammates_started}. Ended (TaskStop or shutdown notice): ${stats.teammates_ended}. ${openText}`,
		`- Background subagents started: ${stats.subagents_started}. Finished: ${stats.subagents_ended}.`,
		`- TaskStop results: stopped ${stops.stopped}, no task found ${stops.no_task}, not running ${stops.not_running}, other errors ${stops.other_error}.`,
		`- Cache hit rate (lead only): since last check${stats.since_at ? ` (${stats.since_at})` : " (first check, whole session)"} ${hitRate(stats.since)}, whole session ${hitRate(stats.session)}.`,
		...note,
	].join("\n");
}

function groupNames(names: string[]): string[] {
	const counts = new Map<string, number>();
	for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
	return [...counts].map(([name, count]) =>
		count > 1 ? `${name} ×${count}` : name,
	);
}

function renderNotChecked(reason: string): string {
	return [
		CHECKPOINT_STATS_HEADER,
		`- Teammates, subagents, TaskStop results: not checked (${reason}).`,
		`- Cache hit rate: not checked (${reason}).`,
	].join("\n");
}

export function hitRate(usage: UsageTotals): string {
	const total = usage.input + usage.cache_read + usage.cache_creation;
	if (total <= 0) return "not checked (no token usage)";
	return `${((usage.cache_read / total) * 100).toFixed(1)}%`;
}

function megabytes(bytes: number): string {
	return (bytes / MB).toFixed(0);
}
