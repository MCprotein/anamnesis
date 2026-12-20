import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	acceptedTranscriptPath,
	collectTranscriptStats,
	locateMissPath,
	openTranscript,
	readTranscriptStatsState,
	type TranscriptStats,
	type TranscriptStatsInput,
	TranscriptStatsNote,
	TranscriptStatsStatus,
	TranscriptUnavailableReason,
	transcriptStatsPath,
} from "./checkpoint_transcript_stats.js";

const SESSION = "11111111-2222-3333-4444-555555555555";
const KEY = "abc123";
const roots: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function setup(): { stateRoot: string; transcript: string } {
	const root = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-ckpt-stats-")),
	);
	roots.push(root);
	const stateRoot = path.join(root, "state");
	const transcript = path.join(root, "projects", `${SESSION}.jsonl`);
	fs.mkdirSync(path.dirname(transcript), { recursive: true });
	fs.writeFileSync(transcript, "");
	return { stateRoot, transcript };
}

function append(file: string, records: unknown[]): void {
	fs.appendFileSync(
		file,
		records.map((record) => `${JSON.stringify(record)}\n`).join(""),
	);
}

function collect(
	fixture: { stateRoot: string; transcript: string },
	now = "2026-12-16T00:00:00.000Z",
	extra: Partial<TranscriptStatsInput> = {},
): TranscriptStats {
	return collectTranscriptStats({
		state_root: fixture.stateRoot,
		key: KEY,
		session_id: SESSION,
		transcript_path: fixture.transcript,
		now,
		...extra,
	});
}

function assistant(
	id: string,
	usage: { input: number; read: number; create: number },
	content: unknown[] = [],
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		type: "assistant",
		isSidechain: false,
		requestId: `req_${id}`,
		message: {
			id,
			role: "assistant",
			content,
			usage: {
				input_tokens: usage.input,
				cache_read_input_tokens: usage.read,
				cache_creation_input_tokens: usage.create,
				output_tokens: 5,
			},
		},
		...extra,
	};
}

function toolResult(
	toolUseId: string,
	result: unknown,
	content: unknown = "ok",
	isError = false,
): Record<string, unknown> {
	return {
		type: "user",
		isSidechain: false,
		message: {
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: toolUseId,
					content,
					...(isError ? { is_error: true } : {}),
				},
			],
		},
		toolUseResult: result,
	};
}

function spawnTeammate(
	name: string,
	useId: string,
	agentId = `a${name}-0011`,
): Record<string, unknown> {
	return toolResult(useId, {
		status: "teammate_spawned",
		prompt: "PRIVATE prompt body",
		agentId,
		agent_id: agentId,
		teammate_id: `${name}@session-1`,
		name,
		team_name: "session-1",
	});
}

function taskStopUse(useId: string, target: string): Record<string, unknown> {
	return assistant(`msg_${useId}`, { input: 0, read: 0, create: 0 }, [
		{
			type: "tool_use",
			id: useId,
			name: "TaskStop",
			input: { task_id: target },
		},
	]);
}

function taskStopOk(
	useId: string,
	internalId: string,
): Record<string, unknown> {
	const payload = {
		message: `Successfully stopped task: ${internalId} (PRIVATE description)`,
		task_id: internalId,
		task_type: "in_process_teammate",
		command: "PRIVATE description",
	};
	return toolResult(useId, payload, JSON.stringify(payload));
}

function taskStopError(useId: string, text: string): Record<string, unknown> {
	return toolResult(
		useId,
		`Error: ${text}`,
		`<tool_use_error>${text}</tool_use_error>`,
		true,
	);
}

function userText(text: string): Record<string, unknown> {
	return {
		type: "user",
		isSidechain: false,
		message: { role: "user", content: text },
	};
}

describe("checkpoint transcript stats", () => {
	it("counts each message id once and reports cache hit rate since the last check", () => {
		const fixture = setup();
		append(fixture.transcript, [
			assistant("msg_1", { input: 10, read: 80, create: 10 }),
			assistant("msg_1", { input: 10, read: 80, create: 10 }),
			assistant("msg_2", { input: 0, read: 100, create: 0 }),
			assistant("msg_side", { input: 1000, read: 0, create: 0 }, [], {
				isSidechain: true,
			}),
			{ type: "assistant", message: { usage: { input_tokens: 999 } } },
		]);
		const first = collect(fixture);
		expect(first.status).toBe(TranscriptStatsStatus.Ready);
		expect(first.session).toEqual({
			input: 10,
			cache_read: 180,
			cache_creation: 10,
		});
		expect(first.since_at).toBeNull();
		append(fixture.transcript, [
			assistant("msg_3", { input: 50, read: 50, create: 0 }),
		]);
		const second = collect(fixture, "2026-12-16T00:20:00.000Z");
		expect(second.since).toEqual({
			input: 50,
			cache_read: 50,
			cache_creation: 0,
		});
		expect(second.since_at).toBe("2026-12-16T00:00:00.000Z");
		expect(second.session.cache_read).toBe(230);
	});

	it("lists teammates without an end record and sorts TaskStop results", () => {
		const fixture = setup();
		append(fixture.transcript, [
			spawnTeammate("alpha", "toolu_a"),
			spawnTeammate("beta", "toolu_b"),
			spawnTeammate("gamma", "toolu_c"),
			spawnTeammate("delta", "toolu_d"),
			taskStopUse("toolu_s1", "alpha"),
			taskStopOk("toolu_s1", "t1internal"),
			taskStopUse("toolu_s2", "missing"),
			taskStopError(
				"toolu_s2",
				"No task found with ID: missing. Running teammates: beta@session-1",
			),
			taskStopUse("toolu_s3", "aold"),
			taskStopError("toolu_s3", "Task aold is not running (status: completed)"),
			taskStopUse("toolu_s4", "gamma"),
			taskStopError("toolu_s4", "Permission denied"),
			userText(
				'Another Claude session sent a message:\n<teammate-message teammate_id="system">\n{"type":"teammate_terminated","message":"delta has shut down."}\n</teammate-message>',
			),
		]);
		const stats = collect(fixture);
		expect(stats.teammates_started).toBe(4);
		expect(stats.teammates_ended).toBe(2);
		expect(stats.teammates_open).toEqual(["beta", "gamma"]);
		expect(stats.stop_results).toEqual({
			stopped: 1,
			no_task: 1,
			not_running: 1,
			other_error: 1,
		});
	});

	it("starts a new generation when a name is spawned again and reopens a resumed agent", () => {
		const fixture = setup();
		append(fixture.transcript, [
			spawnTeammate("alpha", "toolu_a"),
			taskStopUse("toolu_s1", "alpha"),
			taskStopOk("toolu_s1", "t1"),
			spawnTeammate("alpha", "toolu_a2"),
			toolResult("toolu_bg", {
				isAsync: true,
				status: "async_launched",
				agentId: "a0bg1",
				description: "PRIVATE",
			}),
			toolResult("toolu_bg2", { status: "async_launched", agentId: "a0bg2" }),
			toolResult("toolu_sync", { status: "completed", agentId: "a0sync" }),
			userText(
				"<task-notification>\n<task-id>a0bg1</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>",
			),
			userText(
				"<task-notification>\n<task-id>a0bg2</task-id>\n<status>completed</status>\n</task-notification>",
			),
			toolResult("toolu_send", {
				message: "Resuming agent worker",
				pin: { id: "a0bg2", name: "worker", ref: "abc123" },
				resumedAgentId: "a0bg2",
				revivedAgentId: "a0bg2",
				success: true,
			}),
			toolResult("toolu_send2", {
				resumedAgentId: "a0bg1",
				success: false,
			}),
		]);
		const stats = collect(fixture);
		expect(stats.teammates_started).toBe(2);
		expect(stats.teammates_open).toEqual(["alpha"]);
		expect(stats.teammates_ended).toBe(1);
		expect(stats.subagents_started).toBe(3);
		expect(stats.subagents_ended).toBe(2);
	});

	it("reads only new complete lines and keeps a partial last line for the next check", () => {
		const fixture = setup();
		append(fixture.transcript, [
			assistant("msg_1", { input: 1, read: 1, create: 0 }),
		]);
		const partial = JSON.stringify(
			assistant("msg_2", { input: 0, read: 9, create: 0 }),
		);
		fs.appendFileSync(fixture.transcript, partial.slice(0, 20));
		const first = collect(fixture);
		expect(first.session.cache_read).toBe(1);
		fs.appendFileSync(fixture.transcript, `${partial.slice(20)}\n`);
		const second = collect(fixture, "2026-12-16T00:20:00.000Z");
		expect(second.session.cache_read).toBe(10);
		expect(readTranscriptStatsState(fixture.stateRoot, KEY)?.offset).toBe(
			fs.statSync(fixture.transcript).size,
		);
	});

	it("catches up over several checks when one read reaches its limit", () => {
		const fixture = setup();
		const records = Array.from({ length: 40 }, (_, index) =>
			assistant(`msg_${index}`, { input: 1, read: 3, create: 0 }),
		);
		append(fixture.transcript, records);
		const size = fs.statSync(fixture.transcript).size;
		const first = collect(fixture, "2026-12-16T00:00:00.000Z", {
			max_bytes: Math.floor(size / 3),
		});
		expect(first.status).toBe(TranscriptStatsStatus.CatchingUp);
		expect(first.total_bytes).toBe(size);
		let last = first;
		for (
			let round = 0;
			round < 10 && last.status !== TranscriptStatsStatus.Ready;
			round += 1
		) {
			last = collect(fixture, "2026-12-16T00:20:00.000Z", {
				max_bytes: Math.floor(size / 3),
			});
		}
		expect(last.status).toBe(TranscriptStatsStatus.Ready);
		expect(last.session).toEqual({
			input: 40,
			cache_read: 120,
			cache_creation: 0,
		});
		expect(last.since_first).toBe(false);
		expect(last.since).toEqual({ input: 0, cache_read: 0, cache_creation: 0 });
	});

	it("counts again from the start when the transcript is replaced or shorter", () => {
		const fixture = setup();
		append(fixture.transcript, [
			assistant("msg_1", { input: 1, read: 1, create: 0 }),
			assistant("msg_2", { input: 1, read: 1, create: 0 }),
		]);
		collect(fixture);
		fs.writeFileSync(fixture.transcript, "");
		append(fixture.transcript, [
			assistant("msg_9", { input: 0, read: 4, create: 0 }),
		]);
		const replaced = collect(fixture, "2026-12-16T00:20:00.000Z");
		expect(replaced.status).toBe(TranscriptStatsStatus.Ready);
		expect(replaced.reason).toBeNull();
		expect(replaced.note).toBe(TranscriptStatsNote.Restarted);
		expect(replaced.session).toEqual({
			input: 0,
			cache_read: 4,
			cache_creation: 0,
		});
		const next = collect(fixture, "2026-12-16T00:40:00.000Z");
		expect(next.status).toBe(TranscriptStatsStatus.Ready);
		expect(next.note).toBeNull();
		expect(next.session).toEqual(replaced.session);
		expect(next.since_at).toBe("2026-12-16T00:20:00.000Z");
	});

	it("counts again from the start in the same check when the inode changes", () => {
		const fixture = setup();
		append(fixture.transcript, [
			assistant("msg_1", { input: 1, read: 1, create: 0 }),
		]);
		collect(fixture);
		const oldIno = fs.statSync(fixture.transcript).ino;
		const swap = `${fixture.transcript}.new`;
		fs.writeFileSync(swap, "");
		append(swap, [
			assistant("msg_7", { input: 0, read: 5, create: 0 }),
			assistant("msg_8", { input: 0, read: 6, create: 0 }),
		]);
		fs.renameSync(swap, fixture.transcript);
		expect(fs.statSync(fixture.transcript).ino).not.toBe(oldIno);
		const replaced = collect(fixture, "2026-12-16T00:20:00.000Z");
		expect(replaced.status).toBe(TranscriptStatsStatus.Ready);
		expect(replaced.note).toBe(TranscriptStatsNote.Restarted);
		expect(replaced.session).toEqual({
			input: 0,
			cache_read: 11,
			cache_creation: 0,
		});
	});

	it("keeps an earlier open generation when a name is spawned again and counts real end events", () => {
		const fixture = setup();
		append(fixture.transcript, [
			spawnTeammate("alpha", "toolu_a"),
			spawnTeammate("alpha", "toolu_a2"),
		]);
		const both = collect(fixture);
		expect(both.teammates_started).toBe(2);
		expect(both.teammates_ended).toBe(0);
		expect(both.teammates_open).toEqual(["alpha", "alpha"]);
		append(fixture.transcript, [
			taskStopUse("toolu_s1", "alpha@session-1"),
			taskStopOk("toolu_s1", "t1"),
		]);
		const one = collect(fixture, "2026-12-16T00:20:00.000Z");
		expect(one.teammates_ended).toBe(1);
		expect(one.teammates_open).toEqual(["alpha"]);
		append(fixture.transcript, [
			userText(
				'<teammate-message teammate_id="system">\n{"type":"teammate_terminated","message":"alpha has shut down."}\n</teammate-message>',
			),
			userText(
				'<teammate-message teammate_id="system">\n{"type":"teammate_terminated","message":"alpha has shut down."}\n</teammate-message>',
			),
		]);
		const done = collect(fixture, "2026-12-16T00:40:00.000Z");
		expect(done.teammates_ended).toBe(2);
		expect(done.teammates_open).toEqual([]);
	});

	it("reopens an ended generation by id after the same name is spawned again", () => {
		const fixture = setup();
		append(fixture.transcript, [
			spawnTeammate("alpha", "toolu_a1", "a1alpha"),
			taskStopUse("toolu_s1", "alpha"),
			taskStopOk("toolu_s1", "t1"),
			spawnTeammate("alpha", "toolu_a2", "a2alpha"),
			toolResult("toolu_send", {
				pin: { id: "a1alpha", name: "alpha" },
				resumedAgentId: "a1alpha",
				success: true,
			}),
		]);
		const reopened = collect(fixture);
		expect(reopened.teammates_started).toBe(2);
		expect(reopened.teammates_ended).toBe(0);
		expect(reopened.teammates_open).toEqual(["alpha", "alpha"]);
		append(fixture.transcript, [
			userText(
				'<teammate-message teammate_id="system">\n{"type":"teammate_terminated","message":"alpha has shut down."}\n</teammate-message>',
			),
		]);
		const one = collect(fixture, "2026-12-16T00:20:00.000Z");
		expect(one.teammates_ended).toBe(1);
		expect(one.teammates_open).toEqual(["alpha"]);
	});

	it("counts one end when a teammate ends, is resumed, and ends again", () => {
		const fixture = setup();
		append(fixture.transcript, [
			spawnTeammate("alpha", "toolu_a"),
			taskStopUse("toolu_s1", "alpha"),
			taskStopOk("toolu_s1", "t1"),
		]);
		expect(collect(fixture).teammates_ended).toBe(1);
		append(fixture.transcript, [
			toolResult("toolu_send", {
				pin: { id: "aalpha-0011", name: "alpha" },
				resumedAgentId: "aalpha-0011",
				success: true,
			}),
		]);
		const resumed = collect(fixture, "2026-12-16T00:20:00.000Z");
		expect(resumed.teammates_ended).toBe(0);
		expect(resumed.teammates_open).toEqual(["alpha"]);
		append(fixture.transcript, [
			userText(
				'<teammate-message teammate_id="system">\n{"type":"teammate_terminated","message":"alpha has shut down."}\n</teammate-message>',
			),
		]);
		const ended = collect(fixture, "2026-12-16T00:40:00.000Z");
		expect(ended.teammates_started).toBe(1);
		expect(ended.teammates_ended).toBe(1);
		expect(ended.teammates_open).toEqual([]);
	});

	it("ends a teammate stopped by a name@team target", () => {
		const fixture = setup();
		append(fixture.transcript, [
			spawnTeammate("worker", "toolu_w"),
			spawnTeammate("other", "toolu_o"),
			taskStopUse("toolu_s1", "worker@session-1"),
			taskStopOk("toolu_s1", "t1"),
		]);
		const stats = collect(fixture);
		expect(stats.teammates_ended).toBe(1);
		expect(stats.teammates_open).toEqual(["other"]);
	});

	it("skips a line longer than one 4 MB chunk, also when the skip continues into the next check", () => {
		const fixture = setup();
		append(fixture.transcript, [
			assistant("msg_1", { input: 1, read: 1, create: 0 }),
			assistant("msg_huge", { input: 1000, read: 1000, create: 0 }, [
				{ type: "text", text: "x".repeat(9 * 1024 * 1024) },
			]),
			assistant("msg_3", { input: 2, read: 2, create: 0 }),
		]);
		const first = collect(fixture, "2026-12-16T00:00:00.000Z", {
			max_bytes: 5 * 1024 * 1024,
		});
		expect(first.status).toBe(TranscriptStatsStatus.CatchingUp);
		expect(
			readTranscriptStatsState(fixture.stateRoot, KEY)?.skip_to_newline,
		).toBe(true);
		const second = collect(fixture, "2026-12-16T00:20:00.000Z");
		expect(second.status).toBe(TranscriptStatsStatus.Ready);
		expect(second.session).toEqual({
			input: 3,
			cache_read: 3,
			cache_creation: 0,
		});
		expect(
			readTranscriptStatsState(fixture.stateRoot, KEY)?.skip_to_newline,
		).toBe(false);
	});

	it("stops at the time budget and continues on the next check", () => {
		const fixture = setup();
		append(fixture.transcript, [
			assistant("msg_1", { input: 1, read: 1, create: 0 }),
		]);
		let now = 0;
		const slow = collect(fixture, "2026-12-16T00:00:00.000Z", {
			budget_ms: 400,
			clock: () => {
				now += 500;
				return now;
			},
		});
		expect(slow.status).toBe(TranscriptStatsStatus.CatchingUp);
		expect(slow.read_bytes).toBe(0);
		const next = collect(fixture, "2026-12-16T00:20:00.000Z");
		expect(next.status).toBe(TranscriptStatsStatus.Ready);
		expect(next.session.cache_read).toBe(1);
	});

	it.skipIf(process.platform === "win32")(
		"does not open a FIFO at the transcript path",
		() => {
			const fixture = setup();
			fs.rmSync(fixture.transcript);
			execFileSync("mkfifo", [fixture.transcript]);
			const stats = collect(fixture);
			expect(stats.status).toBe(TranscriptStatsStatus.Unavailable);
			expect(stats.reason).toBe(TranscriptUnavailableReason.ReadFailed);
		},
	);

	it("keeps offset and totals together when an older writer wins the last write", () => {
		const fixture = setup();
		append(fixture.transcript, [
			assistant("msg_1", { input: 1, read: 1, create: 0 }),
		]);
		collect(fixture);
		const older = fs.readFileSync(
			transcriptStatsPath(fixture.stateRoot, KEY),
			"utf8",
		);
		append(fixture.transcript, [
			assistant("msg_2", { input: 2, read: 2, create: 0 }),
		]);
		collect(fixture, "2026-12-16T00:20:00.000Z");
		fs.writeFileSync(transcriptStatsPath(fixture.stateRoot, KEY), older);
		const after = collect(fixture, "2026-12-16T00:40:00.000Z");
		expect(after.session).toEqual({
			input: 3,
			cache_read: 3,
			cache_creation: 0,
		});
	});

	it("accepts only an absolute path named after the session and stores no message text", () => {
		const fixture = setup();
		expect(acceptedTranscriptPath(fixture.transcript, SESSION)).toBe(
			fixture.transcript,
		);
		expect(acceptedTranscriptPath("relative.jsonl", SESSION)).toBeNull();
		expect(
			acceptedTranscriptPath(
				path.join(path.dirname(fixture.transcript), "other.jsonl"),
				SESSION,
			),
		).toBeNull();
		expect(
			collect(fixture, undefined, { transcript_path: undefined }).reason,
		).toBe(TranscriptUnavailableReason.NoPath);
		expect(
			collect(fixture, undefined, { transcript_path: "/etc/passwd" }).reason,
		).toBe(TranscriptUnavailableReason.InvalidPath);
		fs.rmSync(fixture.transcript);
		expect(collect(fixture).reason).toBe(
			TranscriptUnavailableReason.ReadFailed,
		);
		fs.writeFileSync(fixture.transcript, "not json\n{\n");
		append(fixture.transcript, [
			spawnTeammate("alpha", "toolu_a"),
			taskStopUse("toolu_s1", "alpha"),
			taskStopOk("toolu_s1", "t1"),
		]);
		const parsed = collect(fixture, "2026-12-16T01:00:00.000Z");
		expect(parsed.status).toBe(TranscriptStatsStatus.Ready);
		expect(parsed.teammates_ended).toBe(1);
		const stored = fs.readFileSync(
			transcriptStatsPath(fixture.stateRoot, KEY),
			"utf8",
		);
		expect(stored).not.toContain("PRIVATE");
		expect(stored).not.toContain(fixture.transcript);
	});
});

describe("checkpoint transcript stats on a large or old-wrapper session", () => {
	it("shows partial whole-session numbers and an exact since-last-check value while catching up", () => {
		const fixture = setup();
		append(
			fixture.transcript,
			Array.from({ length: 60 }, (_, index) =>
				assistant(`msg_${index}`, { input: 1, read: 3, create: 0 }, [], {
					timestamp: `2026-12-16T00:00:${String(index).padStart(2, "0")}.000Z`,
				}),
			),
		);
		const size = fs.statSync(fixture.transcript).size;
		const limit = { max_bytes: Math.floor(size / 4) };
		const first = collect(fixture, "2026-12-16T01:00:00.000Z", limit);
		expect(first.status).toBe(TranscriptStatsStatus.CatchingUp);
		expect(first.since_first).toBe(true);
		expect(first.session.cache_read).toBeGreaterThan(0);
		expect(first.read_until_at).toMatch(/^2026-12-16T00:00:/u);
		append(fixture.transcript, [
			assistant("msg_new", { input: 1, read: 9, create: 0 }),
			assistant("msg_new", { input: 1, read: 9, create: 0 }),
		]);
		const second = collect(fixture, "2026-12-16T01:20:00.000Z", limit);
		expect(second.status).toBe(TranscriptStatsStatus.CatchingUp);
		expect(second.since_first).toBe(false);
		expect(second.since_at).toBe("2026-12-16T01:00:00.000Z");
		expect(second.since).toEqual({
			input: 1,
			cache_read: 9,
			cache_creation: 0,
		});
		expect(second.since_messages).toBe(1);
		expect(second.since_read_bytes).toBe(second.since_total_bytes);
		const third = collect(fixture, "2026-12-16T01:40:00.000Z", limit);
		expect(third.since).toEqual({ input: 0, cache_read: 0, cache_creation: 0 });
	});

	it("does not count a message split over the interval seam twice", () => {
		const fixture = setup();
		append(
			fixture.transcript,
			Array.from({ length: 20 }, (_, index) =>
				assistant(`msg_${index}`, { input: 1, read: 1, create: 0 }),
			),
		);
		append(fixture.transcript, [
			assistant("msg_split", { input: 5, read: 5, create: 0 }),
		]);
		const size = fs.statSync(fixture.transcript).size;
		collect(fixture, "2026-12-16T01:00:00.000Z", { max_bytes: 100 });
		append(fixture.transcript, [
			assistant("msg_split", { input: 5, read: 5, create: 0 }),
			assistant("msg_after", { input: 0, read: 7, create: 0 }),
		]);
		const next = collect(fixture, "2026-12-16T01:20:00.000Z", {
			max_bytes: 100,
		});
		expect(size).toBeGreaterThan(100);
		expect(next.since).toEqual({ input: 0, cache_read: 7, cache_creation: 0 });
	});

	it("marks an interval cut by its byte limit and starts the next interval at the file end", () => {
		const fixture = setup();
		append(fixture.transcript, [
			assistant("msg_0", { input: 1, read: 1, create: 0 }),
		]);
		collect(fixture);
		append(
			fixture.transcript,
			Array.from({ length: 30 }, (_, index) =>
				assistant(`msg_i${index}`, { input: 0, read: 2, create: 0 }),
			),
		);
		const cut = collect(fixture, "2026-12-16T00:20:00.000Z", {
			interval_max_bytes: 1000,
		});
		expect(cut.status).toBe(TranscriptStatsStatus.Ready);
		expect(cut.since_read_bytes).toBeLessThan(cut.since_total_bytes);
		expect(cut.since.cache_read).toBeGreaterThan(0);
		append(fixture.transcript, [
			assistant("msg_last", { input: 0, read: 4, create: 0 }),
		]);
		const next = collect(fixture, "2026-12-16T00:40:00.000Z");
		expect(next.since).toEqual({ input: 0, cache_read: 4, cache_creation: 0 });
	});

	it("reads a stats state written before check_cursor existed", () => {
		const fixture = setup();
		append(fixture.transcript, [
			assistant("msg_1", { input: 1, read: 1, create: 0 }),
		]);
		collect(fixture);
		const saved = readTranscriptStatsState(fixture.stateRoot, KEY);
		if (!saved) throw new Error("no state");
		const {
			check_cursor: _cursor,
			check_at: _at,
			check_message_ids: _ids,
			...older
		} = saved;
		fs.writeFileSync(
			transcriptStatsPath(fixture.stateRoot, KEY),
			`${JSON.stringify(older)}\n`,
		);
		append(fixture.transcript, [
			assistant("msg_2", { input: 0, read: 3, create: 0 }),
		]);
		const next = collect(fixture, "2026-12-16T00:20:00.000Z");
		expect(next.since_at).toBe("2026-12-16T00:00:00.000Z");
		expect(next.since).toEqual({ input: 0, cache_read: 3, cache_creation: 0 });
	});

	it("counts a background agent finished only by a queued task-notification attachment once", () => {
		const fixture = setup();
		const notice = (id: string): string =>
			`<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<summary>Agent finished</summary>\n</task-notification>`;
		append(fixture.transcript, [
			toolResult("toolu_a", { status: "async_launched", agentId: "agent-a" }),
			toolResult("toolu_b", { status: "async_launched", agentId: "agent-b" }),
			toolResult("toolu_c", { status: "async_launched", agentId: "agent-c" }),
			{
				type: "attachment",
				isSidechain: false,
				attachment: {
					type: "queued_command",
					commandMode: "task-notification",
					prompt: notice("agent-a"),
				},
			},
			{
				type: "attachment",
				isSidechain: false,
				attachment: {
					type: "queued_command",
					commandMode: "task-notification",
					prompt: notice("agent-b"),
				},
			},
			userText(notice("agent-b")),
			{
				type: "attachment",
				isSidechain: false,
				attachment: {
					type: "queued_command",
					commandMode: "prompt",
					prompt: notice("agent-c"),
				},
			},
			{
				type: "queue-operation",
				operation: "enqueue",
				content: notice("agent-c"),
			},
		]);
		const stats = collect(fixture);
		expect(stats.subagents_started).toBe(3);
		expect(stats.subagents_ended).toBe(2);
		append(fixture.transcript, [userText(notice("agent-a"))]);
		expect(collect(fixture, "2026-12-16T00:20:00.000Z").subagents_ended).toBe(
			2,
		);
	});

	it("finds the transcript by session id, remembers it, and does not write state when persist is off", () => {
		const fixture = setup();
		const config = path.join(path.dirname(fixture.stateRoot), "config");
		const project = path.join(config, "projects", "-some-project");
		fs.mkdirSync(project, { recursive: true });
		const located = path.join(project, `${SESSION}.jsonl`);
		fs.renameSync(fixture.transcript, located);
		append(located, [assistant("msg_1", { input: 1, read: 3, create: 0 })]);
		const locate = {
			env: { CLAUDE_CONFIG_DIR: config },
			project_dirs: ["/elsewhere/sub"],
		};
		const readOnly = collect(fixture, undefined, {
			transcript_path: undefined,
			locate,
			persist: false,
		});
		expect(readOnly.located).toBe(true);
		expect(readOnly.session.cache_read).toBe(3);
		expect(fs.existsSync(transcriptStatsPath(fixture.stateRoot, KEY))).toBe(
			false,
		);
		const found = collect(fixture, undefined, {
			transcript_path: undefined,
			locate,
		});
		expect(found.transcript_path).toBe(located);
		expect(readTranscriptStatsState(fixture.stateRoot, KEY)?.located_path).toBe(
			located,
		);
		fs.rmSync(transcriptStatsPath(fixture.stateRoot, KEY));
		const missing = collect(fixture, undefined, {
			transcript_path: undefined,
			locate: { ...locate, env: { CLAUDE_CONFIG_DIR: fixture.stateRoot } },
		});
		expect(missing.reason).toBe(TranscriptUnavailableReason.NotFound);
	});

	it("skips the project scan for 10 minutes after a miss and finds the file after that", () => {
		const fixture = setup();
		const config = path.join(path.dirname(fixture.stateRoot), "config");
		fs.mkdirSync(path.join(config, "projects"), { recursive: true });
		const locate = {
			env: { CLAUDE_CONFIG_DIR: config },
			project_dirs: ["/elsewhere/sub"],
		};
		const lookup = (now: string, extra: Partial<TranscriptStatsInput> = {}) =>
			collect(fixture, now, { transcript_path: undefined, locate, ...extra });
		expect(lookup("2026-12-16T00:00:00.000Z").reason).toBe(
			TranscriptUnavailableReason.NotFound,
		);
		expect(fs.existsSync(locateMissPath(fixture.stateRoot, KEY))).toBe(true);
		const project = path.join(config, "projects", "-some-project");
		fs.mkdirSync(project);
		const located = path.join(project, `${SESSION}.jsonl`);
		fs.renameSync(fixture.transcript, located);
		append(located, [assistant("msg_1", { input: 1, read: 3, create: 0 })]);
		expect(lookup("2026-12-16T00:05:00.000Z").reason).toBe(
			TranscriptUnavailableReason.NotFound,
		);
		expect(
			lookup("2026-12-16T00:05:00.000Z", { fresh: true, persist: false })
				.transcript_path,
		).toBe(located);
		const later = lookup("2026-12-16T00:11:00.000Z");
		expect(later.transcript_path).toBe(located);
		expect(fs.existsSync(locateMissPath(fixture.stateRoot, KEY))).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"opens a located transcript without following a link and only when the current user owns it",
		() => {
			const fixture = setup();
			const link = path.join(path.dirname(fixture.transcript), "link.jsonl");
			fs.symlinkSync(fixture.transcript, link);
			expect(openTranscript(link, true)).toBeNull();
			const followed = openTranscript(link, false);
			expect(followed).not.toBeNull();
			if (followed !== null) fs.closeSync(followed);
			const owner = fs.statSync(fixture.transcript).uid;
			vi.spyOn(process, "getuid").mockReturnValue(owner + 1);
			expect(openTranscript(fixture.transcript, true)).toBeNull();
			const given = openTranscript(fixture.transcript, false);
			expect(given).not.toBeNull();
			if (given !== null) fs.closeSync(given);
		},
	);

	it("does not use an old state offset left inside a backlog as the last check position", () => {
		const fixture = setup();
		append(fixture.transcript, [
			assistant("msg_1", { input: 1, read: 1, create: 0 }),
		]);
		collect(fixture);
		append(
			fixture.transcript,
			Array.from({ length: 20 }, (_, index) =>
				assistant(`msg_b${index}`, { input: 1, read: 1, create: 0 }),
			),
		);
		collect(fixture, "2026-12-16T00:20:00.000Z", { max_bytes: 300 });
		const saved = readTranscriptStatsState(fixture.stateRoot, KEY);
		if (!saved) throw new Error("no state");
		expect(saved.usage).not.toEqual(saved.baseline);
		const {
			check_cursor: _cursor,
			check_at: _at,
			check_message_ids: _ids,
			...older
		} = saved;
		fs.writeFileSync(
			transcriptStatsPath(fixture.stateRoot, KEY),
			`${JSON.stringify(older)}\n`,
		);
		const next = collect(fixture, "2026-12-16T00:40:00.000Z", {
			max_bytes: 300,
		});
		expect(next.since_first).toBe(true);
		expect(next.since_at).toBeNull();
	});
});

it("counts cached inputs once, excludes sidechains and expires old minutes", () => {
	const f = setup();
	const a = assistant("m1", { input: 2, read: 90000, create: 8 }, [], {
		timestamp: "2026-12-15T23:59:50Z",
	});
	append(f.transcript, [
		a,
		a,
		{
			...a,
			isSidechain: true,
			message: { id: "worker", usage: { input_tokens: 999999 } },
		},
	]);
	expect(collect(f).budget).toEqual({ latest: 90010, input: 90010, calls: 1 });
	append(f.transcript, [
		assistant("m2", { input: 50, read: 20, create: 0 }, [], {
			timestamp: "2026-12-16T00:58:01Z",
		}),
	]);
	expect(collect(f, "2026-12-16T00:59:00Z").budget).toEqual({
		latest: 70,
		input: 70,
		calls: 1,
	});
});
