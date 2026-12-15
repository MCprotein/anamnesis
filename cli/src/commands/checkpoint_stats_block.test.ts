import { describe, expect, it } from "vitest";
import {
	type TranscriptStats,
	TranscriptStatsNote,
	TranscriptStatsStatus,
} from "../core/checkpoint_transcript_stats.js";
import {
	CHECKPOINT_STATS_HEADER,
	hitRate,
	renderCheckpointStats,
} from "./checkpoint_stats_block.js";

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

	it("writes not checked for a zero denominator, catching up, and an unreadable transcript", () => {
		expect(hitRate({ input: 0, cache_read: 0, cache_creation: 0 })).toBe(
			"not checked (no token usage)",
		);
		expect(hitRate({ input: 1, cache_read: 2, cache_creation: 0 })).toBe(
			"66.7%",
		);
		expect(
			renderCheckpointStats(
				stats({
					status: TranscriptStatsStatus.CatchingUp,
					read_bytes: 120 * 1024 * 1024,
					total_bytes: 311 * 1024 * 1024,
				}),
			),
		).toContain(
			"- Cache hit rate: not checked (reading the transcript: 120 of 311 MB; the next check continues).",
		);
		expect(
			renderCheckpointStats(stats({ since_at: "2026-12-16T00:00:00.000Z" })),
		).toContain("since last check (2026-12-16T00:00:00.000Z) not checked");
	});
});
