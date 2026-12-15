import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	acceptedTranscriptPath,
	collectTranscriptStats,
	readTranscriptStatsState,
	type TranscriptStats,
	TranscriptStatsNote,
	TranscriptStatsStatus,
	TranscriptUnavailableReason,
	transcriptStatsPath,
} from "./checkpoint_transcript_stats.js";

const SESSION = "11111111-2222-3333-4444-555555555555";
const KEY = "abc123";
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function setup(): { stateRoot: string; transcript: string } {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-ckpt-stats-"));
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
	extra: {
		max_bytes?: number;
		transcript_path?: unknown;
		budget_ms?: number;
		clock?: () => number;
	} = {},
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
		expect(last.since_at).toBeNull();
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
			assistant(
				"msg_huge",
				{ input: 1000, read: 1000, create: 0 },
				[{ type: "text", text: "x".repeat(9 * 1024 * 1024) }],
			),
			assistant("msg_3", { input: 2, read: 2, create: 0 }),
		]);
		const first = collect(fixture, "2026-12-16T00:00:00.000Z", {
			max_bytes: 5 * 1024 * 1024,
		});
		expect(first.status).toBe(TranscriptStatsStatus.CatchingUp);
		expect(readTranscriptStatsState(fixture.stateRoot, KEY)?.skip_to_newline).toBe(
			true,
		);
		const second = collect(fixture, "2026-12-16T00:20:00.000Z");
		expect(second.status).toBe(TranscriptStatsStatus.Ready);
		expect(second.session).toEqual({
			input: 3,
			cache_read: 3,
			cache_creation: 0,
		});
		expect(readTranscriptStatsState(fixture.stateRoot, KEY)?.skip_to_newline).toBe(
			false,
		);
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
