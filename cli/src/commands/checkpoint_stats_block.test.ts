import { describe, expect, it } from "vitest";
import {
	type TranscriptStats,
	TranscriptStatsNote,
	TranscriptStatsStatus,
	TranscriptUnavailableReason,
} from "../core/checkpoint_transcript_stats.js";
import {
	CHECKPOINT_LOCATED_LINE,
	CHECKPOINT_STATS_HEADER,
	hitRate,
	renderCheckpointStats,
} from "./checkpoint_stats_block.js";

const MB = 1024 * 1024;

function stats(overrides: Partial<TranscriptStats>): TranscriptStats {
	return {
		status: TranscriptStatsStatus.Ready,
		reason: null,
		note: null,
		read_bytes: 0,
		total_bytes: 0,
		teammates_started: 0,
		teammates_ended: 0,
		teammates_open: [],
		subagents_started: 0,
		subagents_ended: 0,
		stop_results: { stopped: 0, no_task: 0, not_running: 0, other_error: 0 },
		session: { input: 0, cache_read: 0, cache_creation: 0 },
		since: { input: 0, cache_read: 0, cache_creation: 0 },
		since_at: null,
		since_first: false,
		since_messages: null,
		since_read_bytes: 0,
		since_total_bytes: 0,
		read_until_at: null,
		transcript_path: null,
		located: false,
		...overrides,
	};
}

describe("checkpoint stats block", () => {
	it("lists at most 40 names and cleans control characters", () => {
		const names = Array.from({ length: 45 }, (_, index) => `w${index}`);
		names[0] = "bad\nname";
		const text = renderCheckpointStats(
			stats({ teammates_started: 45, teammates_open: names }),
		);
		expect(text.split("\n")[0]).toBe(CHECKPOINT_STATS_HEADER);
		expect(text).toContain("No end record: 45: badname, w1,");
		expect(text).toContain("w39 (+5 more).");
		expect(text).not.toContain("w40");
	});

	it("shows a name spawned again without an end once with a count and adds the replaced note", () => {
		const text = renderCheckpointStats(
			stats({
				teammates_started: 3,
				teammates_open: ["alpha", "beta", "alpha"],
				note: TranscriptStatsNote.Restarted,
			}),
		);
		expect(text).toContain("No end record: 3: alpha ×2, beta.");
		expect(text.split("\n").at(-1)).toBe(
			"- Note: transcript was replaced; counted again from the start.",
		);
	});

	it("writes not checked only for a zero denominator or a missing transcript", () => {
		expect(hitRate({ input: 0, cache_read: 0, cache_creation: 0 })).toBe(
			"not checked (no token usage)",
		);
		expect(hitRate({ input: 1, cache_read: 2, cache_creation: 0 })).toBe(
			"66.7%",
		);
		expect(
			renderCheckpointStats(stats({ since_at: "2026-12-16T00:00:00.000Z" })),
		).toContain("since last check (2026-12-16T00:00:00.000Z) not checked");
		const missing = renderCheckpointStats(
			stats({
				status: TranscriptStatsStatus.Unavailable,
				reason: TranscriptUnavailableReason.NotFound,
			}),
			"sess-9",
		);
		expect(missing.split("\n")).toEqual([
			CHECKPOINT_STATS_HEADER,
			"- Teammates, subagents, TaskStop results: not checked (no transcript path, and no transcript found for this session id).",
			"- Cache hit rate: not checked (no transcript path, and no transcript found for this session id).",
			"- To count them now, run `anamnesis checkpoint stats --session sess-9`.",
		]);
	});

	it("shows partial numbers with their range while the transcript is still read", () => {
		const text = renderCheckpointStats(
			stats({
				status: TranscriptStatsStatus.CatchingUp,
				read_bytes: 120 * MB,
				total_bytes: 311 * MB,
				read_until_at: "2026-12-16T03:02:00.000Z",
				teammates_started: 2,
				session: { input: 10, cache_read: 30, cache_creation: 10 },
				since: { input: 1, cache_read: 9, cache_creation: 0 },
				since_at: "2026-12-16T04:00:00.000Z",
				since_messages: 12,
				since_read_bytes: 2 * MB,
				since_total_bytes: 2 * MB,
			}),
		);
		expect(text).not.toContain("not checked");
		expect(text).toContain(
			"- Cache hit rate (lead only): since last check (2026-12-16T04:00:00.000Z) 90.0%, whole session 60.0% (first 38% of transcript read, up to 2026-12-16T03:02:00.000Z).",
		);
		expect(text).toContain(
			"- Partial: the first 38% of the transcript is read (120.0 of 311.0 MB, up to 2026-12-16T03:02:00.000Z); the counts above cover that part, and the next check continues.",
		);
		const first = renderCheckpointStats(
			stats({
				status: TranscriptStatsStatus.CatchingUp,
				since_first: true,
				read_bytes: 1,
				total_bytes: 2,
				session: { input: 1, cache_read: 1, cache_creation: 0 },
			}),
		);
		expect(first).toContain(
			"since last check (first check) see whole session, whole session 50.0% (first 50% of transcript read).",
		);
	});

	it("marks a cut interval, few messages, and a transcript found by session id", () => {
		const text = renderCheckpointStats(
			stats({
				session: { input: 1, cache_read: 3, cache_creation: 0 },
				since: { input: 1, cache_read: 1, cache_creation: 0 },
				since_at: "2026-12-16T04:00:00.000Z",
				since_messages: 2,
				since_read_bytes: 64 * MB,
				since_total_bytes: 80 * MB,
				located: true,
			}),
		);
		expect(text).toContain(
			"since last check (2026-12-16T04:00:00.000Z) 50.0% (2 messages) (first 64.0 of 80.0 MB of this interval), whole session 75.0%.",
		);
		expect(text).toContain(CHECKPOINT_LOCATED_LINE);
	});

	it("names the stats command when the session token total is 0", () => {
		const empty = renderCheckpointStats(stats({}), "sess-9");
		expect(empty).toContain("whole session not checked (no token usage).");
		expect(empty.split("\n").at(-1)).toBe(
			"- To count them now, run `anamnesis checkpoint stats --session sess-9`.",
		);
		const counted = renderCheckpointStats(
			stats({ session: { input: 1, cache_read: 1, cache_creation: 0 } }),
			"sess-9",
		);
		expect(counted).not.toContain("anamnesis checkpoint stats");
		expect(renderCheckpointStats(stats({}))).not.toContain(
			"anamnesis checkpoint stats",
		);
	});
});
