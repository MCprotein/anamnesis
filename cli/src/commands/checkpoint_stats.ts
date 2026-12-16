import * as path from "node:path";
import {
	MAX_LISTED_TRANSCRIPTS,
	projectTranscripts,
	safeSessionId,
	type TranscriptFile,
} from "../core/checkpoint_transcript_locate.js";
import {
	collectTranscriptStats,
	type TranscriptStats,
} from "../core/checkpoint_transcript_stats.js";
import { sessionStateFor } from "./checkpoint_hook.js";
import {
	CHECKPOINT_STATS_COMMAND_HEADER,
	renderCheckpointStats,
} from "./checkpoint_stats_block.js";

export const CHECKPOINT_STATS_SCHEMA = "anamnesis.checkpoint-stats.v1";
const RECENT_WINDOW_MS = 10 * 60_000;

export const StatsSessionSource = {
	Session: "session",
	Transcript: "transcript",
	Newest: "newest",
} as const;
export type StatsSessionSource =
	(typeof StatsSessionSource)[keyof typeof StatsSessionSource];

export interface CheckpointStatsCommandInput {
	project_root: string;
	state_root?: string;
	session_id: string | null;
	transcript_path: string | null;
	env: NodeJS.ProcessEnv;
	now: string;
	clock_ms?: number;
}

export interface CheckpointStatsCommandResult {
	schema_version: typeof CHECKPOINT_STATS_SCHEMA;
	ok: boolean;
	session_id: string | null;
	session_source: StatsSessionSource | null;
	transcript_path: string | null;
	candidates: Array<{ session_id: string; modified_at: string }>;
	stats: TranscriptStats | null;
	output: string;
}

interface Selected {
	session_id: string;
	source: StatsSessionSource;
	transcript_path: string | null;
	line: string | null;
}

function failure(
	output: string,
	candidates: TranscriptFile[] = [],
): CheckpointStatsCommandResult {
	return {
		schema_version: CHECKPOINT_STATS_SCHEMA,
		ok: false,
		session_id: null,
		session_source: null,
		transcript_path: null,
		candidates: candidates.map((file) => ({
			session_id: file.session_id,
			modified_at: new Date(file.mtime_ms).toISOString(),
		})),
		stats: null,
		output,
	};
}

function selectSession(
	input: CheckpointStatsCommandInput,
	projectDirs: Array<string | undefined>,
): Selected | CheckpointStatsCommandResult {
	if (input.transcript_path !== null) {
		const name = path.basename(input.transcript_path);
		const sessionId = name.endsWith(".jsonl")
			? name.slice(0, -".jsonl".length)
			: "";
		if (
			!path.isAbsolute(input.transcript_path) ||
			!safeSessionId(sessionId) ||
			(input.session_id !== null && input.session_id !== sessionId)
		) {
			return failure(
				"anamnesis checkpoint stats: --transcript must be an absolute path named <session id>.jsonl (and match --session when both are given).",
			);
		}
		return {
			session_id: sessionId,
			source: StatsSessionSource.Transcript,
			transcript_path: input.transcript_path,
			line: null,
		};
	}
	if (input.session_id !== null) {
		if (!safeSessionId(input.session_id)) {
			return failure(
				"anamnesis checkpoint stats: --session is not a valid session id.",
			);
		}
		return {
			session_id: input.session_id,
			source: StatsSessionSource.Session,
			transcript_path: null,
			line: null,
		};
	}
	const { files, too_many } = projectTranscripts(input.env, projectDirs);
	if (too_many) {
		return failure(
			`anamnesis checkpoint stats: this folder has more than ${MAX_LISTED_TRANSCRIPTS} transcripts, so the newest one is not picked; pass --session <id>.`,
		);
	}
	const newest = files[0];
	if (!newest) {
		return failure(
			"anamnesis checkpoint stats: no Claude Code transcript found for this folder. Pass --session <id> or --transcript <path>.",
		);
	}
	const now = input.clock_ms ?? Date.now();
	const recent = files.filter(
		(file) => now - file.mtime_ms <= RECENT_WINDOW_MS,
	);
	// comment: several sessions can run in one project, so a guess between recent transcripts could report another session.
	if (recent.length > 1) {
		return failure(
			[
				`anamnesis checkpoint stats: ${recent.length} transcripts of this folder changed in the last 10 minutes; pass --session <id>.`,
				...recent.map(
					(file) =>
						`  ${file.session_id}  modified ${new Date(file.mtime_ms).toISOString()}`,
				),
			].join("\n"),
			recent,
		);
	}
	return {
		session_id: newest.session_id,
		source: StatsSessionSource.Newest,
		transcript_path: newest.path,
		line: `Session ${newest.session_id} (newest transcript in ${path.dirname(newest.path)}; pass --session to choose).`,
	};
}

export function checkpointStats(
	input: CheckpointStatsCommandInput,
): CheckpointStatsCommandResult {
	const projectDirs = [input.env.CLAUDE_PROJECT_DIR, input.project_root];
	const selected = selectSession(input, projectDirs);
	if ("schema_version" in selected) return selected;
	const session = sessionStateFor(
		input.project_root,
		selected.session_id,
		input.state_root,
	);
	const stats = collectTranscriptStats({
		state_root: session.state.state_root,
		key: session.key,
		session_id: selected.session_id,
		transcript_path: selected.transcript_path,
		...(selected.transcript_path === null
			? { locate: { env: input.env, project_dirs: projectDirs } }
			: {}),
		now: input.now,
		persist: false,
		fresh: true,
		budget_ms: Number.POSITIVE_INFINITY,
		max_bytes: Number.POSITIVE_INFINITY,
		interval_budget_ms: Number.POSITIVE_INFINITY,
		interval_max_bytes: Number.POSITIVE_INFINITY,
	});
	const output = [
		...(selected.line ? [selected.line] : []),
		...(stats.transcript_path ? [`Transcript: ${stats.transcript_path}`] : []),
		renderCheckpointStats(
			{ ...stats, located: false },
			null,
			CHECKPOINT_STATS_COMMAND_HEADER,
		),
	].join("\n");
	return {
		schema_version: CHECKPOINT_STATS_SCHEMA,
		ok: stats.transcript_path !== null,
		session_id: selected.session_id,
		session_source: selected.source,
		transcript_path: stats.transcript_path,
		candidates: [],
		stats,
		output,
	};
}
