import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { claudeUsage } from "./claude_usage.js";

const now = Date.parse("2026-12-22T03:00:00Z");
const root = "/work/app";
let home = "";
let dir = "";
beforeEach(() => {
	home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-usage-"));
	dir = path.join(home, "projects", "-work-app");
	fs.mkdirSync(path.join(dir, "s1", "subagents"), { recursive: true });
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const ago = (minutes: number) => new Date(now - minutes * 60000).toISOString();
const text = (rows: unknown[]) =>
	rows.map((r) => JSON.stringify(r) + "\n").join("");
function touch(file: string, minutes: number) {
	const t = (now - minutes * 60000) / 1000;
	fs.utimesSync(file, t, t);
}
function put(name: string, rows: unknown[] | string, minutes = 0) {
	const file = path.join(dir, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, typeof rows === "string" ? rows : text(rows));
	touch(file, minutes);
	return file;
}
const reply = (id: string, minutes: number, output: number, cwd = root) => ({
	type: "assistant",
	cwd,
	timestamp: ago(minutes),
	message: {
		id,
		content: [{ type: "text", text: "PRIVATE" }],
		usage: {
			input_tokens: 10,
			cache_read_input_tokens: 100,
			cache_creation_input_tokens: 20,
			output_tokens: output,
		},
	},
});
const shellStart = (id: string, minutes: number) => ({
	type: "user",
	cwd: root,
	timestamp: ago(minutes),
	toolUseResult: { stdout: "PRIVATE", backgroundTaskId: id },
});
const notice = (id: string, extra: string) =>
	`<task-notification>\n<task-id>${id}</task-id>\n${extra}</task-notification>`;
const queued = (prompt: string, minutes: number) => ({
	type: "attachment",
	cwd: root,
	timestamp: ago(minutes),
	attachment: {
		type: "queued_command",
		commandMode: "task-notification",
		prompt,
	},
});

it("counts each response once across files, windows, projects and subagents", async () => {
	put("s1.jsonl", [
		reply("old", 90, 999),
		reply("a", 30, 1),
		reply("b", 3, 1),
		reply("b", 2, 70),
		reply("other", 2, 70, "/work/application"),
	]);
	put("s2.jsonl", [reply("b", 3, 70)]);
	put("s1/subagents/agent-a1.jsonl", [reply("b", 3, 70), reply("c", 1, 70)]);
	put("s1/subagents/workflows/wf_1/agent-a2.jsonl", [reply("d", 1, 70)]);
	put("s1/subagents/workflows/wf_1/journal.jsonl", [reply("e", 1, 70)]);
	const u = await claudeUsage(home)([root], now);
	expect(u).toMatchObject({ available: true, partial: false });
	expect(u.five.project).toEqual({ total: 600, net: 300, subagent: 400 });
	expect(u.five.local).toEqual({ total: 800, net: 400, subagent: 400 });
	expect(u.sixty.project.net).toBe(331);
	expect(JSON.stringify(u)).not.toContain("PRIVATE");
});

it("reads appended lines, waits for the newline and restarts replaced files", async () => {
	const file = put("s1.jsonl", [reply("a", 3, 70)]);
	const read = claudeUsage(home);
	expect((await read([root], now)).five.local.net).toBe(100);
	const next = text([reply("b", 2, 70)]);
	fs.appendFileSync(file, next.slice(0, 40));
	touch(file, 0);
	const waiting = await read([root], now);
	expect(waiting.five.local.net).toBe(100);
	expect(waiting.partial).toBe(false);
	fs.appendFileSync(file, next.slice(40));
	touch(file, 0);
	expect((await read([root], now)).five.local.net).toBe(200);
	const other = put("new", [reply("c", 1, 70)]);
	fs.renameSync(other, file);
	expect((await read([root], now)).five.local.net).toBe(300);
	expect((await read([root], now + 3600000)).sixty.local.net).toBe(0);
});

it("flags oversized or broken lines and continues after them", async () => {
	const big = JSON.stringify({ type: "user", x: "y".repeat(9 * 1024 * 1024) });
	put(
		"s1.jsonl",
		text([reply("a", 4, 70)]) + big + "\n" + text([reply("b", 3, 70)]),
	);
	const u = await claudeUsage(home)([root], now);
	expect(u.partial).toBe(true);
	expect(u.five.local.net).toBe(200);
	put("s1.jsonl", '{"type":"assistant","usage":\n' + text([reply("b", 3, 70)]));
	const broken = await claudeUsage(home)([root], now);
	expect(broken.partial).toBe(true);
	expect(broken.five.local.net).toBe(100);
});

it("spreads a large first read over refreshes", async () => {
	const filler = { type: "user", x: "y".repeat(1024 * 1024) };
	put("s1.jsonl", [
		reply("a", 4, 70),
		...Array.from({ length: 12 }, () => filler),
		reply("b", 3, 70),
	]);
	const read = claudeUsage(home, 6 * 1024 * 1024);
	expect((await read([root], now)).partial).toBe(true);
	await read([root], now);
	const u = await read([root], now);
	expect(u.five.local.net).toBe(100);
	// The part before the first cut stays unread, so the hour stays partial.
	expect(u.partial).toBe(true);
	expect((await read([root], now + 3600001)).partial).toBe(false);
});

it("reads the start of a window larger than 256 MiB", async () => {
	const file = put("s1.jsonl", [reply("a", 4, 70)]);
	// The gap is a sparse line, so the file uses almost no disk space.
	fs.truncateSync(file, 300 * 1024 * 1024);
	fs.appendFileSync(file, `\n${text([reply("b", 3, 70)])}`);
	expect((await claudeUsage(home)([root], now)).five.local.net).toBe(200);
});

it("ignores linked transcripts and accepts a linked projects folder", async () => {
	const real = put("s1.jsonl", [reply("a", 3, 70)]);
	const outside = path.join(home, "outside.jsonl");
	fs.writeFileSync(outside, text([reply("x", 3, 70)]));
	fs.symlinkSync(outside, path.join(dir, "link.jsonl"));
	const second = path.join(home, "second");
	fs.mkdirSync(second);
	fs.symlinkSync(path.join(home, "projects"), path.join(second, "projects"));
	expect(real).toBeTruthy();
	expect((await claudeUsage(second)([root], now)).five.local.net).toBe(100);
	const missing = await claudeUsage(path.join(home, "none"))([root], now);
	expect(missing).toMatchObject({ available: false, partial: true });
});

it("separates finished, resumed, active and unknown agents", async () => {
	const agent = (
		id: string,
		meta: object | undefined,
		minutes: number,
		metaMinutes = minutes,
	) => {
		put(`s1/subagents/agent-${id}.jsonl`, [reply(id, 20, 1)], minutes);
		if (meta)
			touch(
				put(`s1/subagents/agent-${id}.meta.json`, JSON.stringify(meta)),
				metaMinutes,
			);
	};
	agent("aaaaaa", { agentType: "reviewer", finished: true, name: "SECRET" }, 5);
	agent("bbbbbb", { agentType: "resumed", finished: true }, 0, 10);
	agent("cccccc", { agentType: "mate" }, 1);
	agent("dddddd", { agentType: "bad name" }, 30);
	agent("eeeeee", undefined, 30);
	const { agents } = await claudeUsage(home)([root], now);
	expect(agents.ended).toHaveLength(1);
	expect(agents.ended[0]).toContain("[완료] SECRET · reviewer");
	expect(agents.live.join()).toContain("[작업중] resumed");
	expect(agents.live.join()).toContain("[작업중] mate");
	expect(agents.live).toHaveLength(4);
	expect(agents.live.join()).toContain("[작업중 추정] bad name");
	expect(agents.live.join()).toContain("마지막 기록 30m0s 전");
	const elsewhere = await claudeUsage(home)(["/work/none"], now);
	expect(elsewhere.agents.live).toHaveLength(0);
});

it("ends background shells only on a real completion or stop", async () => {
	const done = "<status>completed</status>\n";
	put("s1/subagents/agent-a1.jsonl", [
		shellStart("shell-aaaaaa", 20),
		shellStart("shell-bbbbbb", 20),
		shellStart("shell-cccccc", 20),
		shellStart("shell-dddddd", 1),
		shellStart("shell-eeeeee", 20),
		shellStart("shell-ffffff", 20),
	]);
	put("s1.jsonl", [
		reply("a", 25, 1),
		queued(notice("shell-aaaaaa", done), 10),
		queued(notice("shell-bbbbbb", "<summary>progress</summary>\n"), 10),
		queued(
			notice(
				"agent-1",
				`${done}<result>${notice("shell-cccccc", done)}</result>\n`,
			),
			10,
		),
		{
			type: "user",
			timestamp: ago(10),
			message: { content: notice("shell-cccccc", done) },
		},
		{
			type: "user",
			timestamp: ago(9),
			toolUseResult: { task_id: "shell-eeeeee", task_type: "local_bash" },
		},
		{
			type: "queue-operation",
			timestamp: ago(8),
			content: notice("shell-ffffff", "<status>killed</status>\n"),
		},
	]);
	const read = claudeUsage(home);
	await read([root], now);
	const { shells } = await read([root], now);
	expect(shells.ended.map((r) => r.split(" · ")[0])).toEqual([
		"[중지] 셸 ffffff",
		"[중지] 셸 eeeeee",
		"[완료] 셸 aaaaaa",
	]);
	expect(shells.live.map((r) => r.split(" · ")[0])).toEqual([
		"[작업중 추정] 셸 bbbbbb",
		"[작업중 추정] 셸 cccccc",
		"[작업중] 셸 dddddd",
	]);
});

it("keeps agents outside the byte budget and uses the last turn", async () => {
	const end = {
		...reply("a", 2, 1),
		message: { model: "claude-opus-5-6", stop_reason: "end_turn" },
	};
	for (let i = 0; i < 11; i++) {
		const file = "s1/subagents/agent-" + i;
		put(file + ".jsonl", [
			reply("x", 12, 1),
			end,
			...(i > 1
				? [{ type: "user", timestamp: ago(1), message: { content: "PRIVATE" } }]
				: []),
			{ type: "progress" },
		]);
		put(
			file + ".meta.json",
			JSON.stringify({
				name: "dev" + i,
				agentType: "dev" + i,
				spawnedAgentType: "general-purpose",
				description: "\x1b[31m검토\n  요청\x1b[0m",
				taskKind: i === 0 ? "in_process_teammate" : "",
				model: "opus",
			}),
		);
	}
	const read = claudeUsage(home, 1);
	const { agents, partial } = await read([root], now);
	expect(partial).toBe(true);
	expect(agents.total).toBe(11);
	expect(agents.live).toHaveLength(10);
	expect(agents.waiting).toBe(1);
	expect(agents.live.join()).toContain(
		"[대기] dev0 · general-purpose · opus-5-6 (bg) · 11:48:00 → 대기 (12m0s) · 검토 요청",
	);
	expect(agents.ended[0]).toContain(
		"[완료] dev1 · general-purpose · opus-5-6 · 11:48:00 → 11:58:00 (10m0s)",
	);
	expect(JSON.stringify(agents)).not.toContain("PRIVATE");
	put("s1/subagents/agent-0.meta.json", JSON.stringify({ finished: true }));
	expect((await read([root], now)).agents.waiting).toBe(0);
});

it("links Bash and Monitor results and shows failed notices", async () => {
	put(
		"s1.jsonl",
		["Bash", "Monitor"].flatMap((name) => [
			{
				type: "assistant",
				timestamp: ago(2),
				message: {
					content: [
						{
							type: "tool_use",
							name,
							id: name,
							input: {
								description: name === "Bash" ? "테스트 실행" : "",
								command: "watch\n  logs",
							},
						},
					],
				},
			},
			{
				...shellStart(name, 1),
				message: { content: [{ tool_use_id: name }] },
				toolUseResult:
					name === "Monitor" ? { taskId: name } : { backgroundTaskId: name },
			},
			queued(notice(name, "<status>failed</status>"), 0),
		]),
	);
	const { shells } = await claudeUsage(home, undefined, true)([root], now);
	expect(shells.ended).toEqual([
		"[실패] 테스트 실행\n11:59:00 → 12:00:00 (1m0s)\nwatch logs",
		"[실패] watch (monitor)\n11:59:00 → 12:00:00 (1m0s)\nwatch logs",
	]);
	const report = (await claudeUsage(home)([root], now)).shells.ended;
	expect(report).toEqual([
		"[실패] 테스트 실행 · 11:59:00 → 12:00:00 (1m0s)",
		"[실패] watch (monitor) · 11:59:00 → 12:00:00 (1m0s)",
	]);
});

it("ends a shell when the completion is read before the start", async () => {
	put("s1/subagents/agent-a.jsonl", [
		queued(notice("shell-aaaaaa", "<status>completed</status>\n"), 5),
	]);
	const read = claudeUsage(home);
	await read([root], now);
	put("s2/subagents/agent-b.jsonl", [shellStart("shell-aaaaaa", 10)]);
	const { shells } = await read([root], now);
	expect(shells.live).toHaveLength(0);
	expect(shells.ended).toHaveLength(1);
});

it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
	"keeps other transcripts when one folder is unreadable",
	async () => {
		put("s1.jsonl", [reply("a", 3, 70)]);
		const locked = path.join(home, "projects", "-a-locked");
		fs.mkdirSync(locked);
		fs.writeFileSync(path.join(locked, "s2.jsonl"), "");
		for (const mode of [0o000, 0o400]) {
			fs.chmodSync(locked, mode);
			const u = await claudeUsage(home)([root], now);
			fs.chmodSync(locked, 0o700);
			expect(u).toMatchObject({ available: true, partial: true });
			expect(u.five.local.net).toBe(100);
		}
	},
);

it("prioritizes the project folder but checks cwd for membership", async () => {
	put("../-aaa/other.jsonl", [
		reply("other", 1, 100, "/aaa"),
		{ padding: "x".repeat(4096) },
	]);
	put("main.jsonl", [reply("local", 1, 70), shellStart("local", 1)]);
	const u = await claudeUsage(home, 1024)([root], now);
	expect(u.five.project.net).toBe(100);
	expect(u.shells.live).toHaveLength(1);
	expect(u.partial).toBe(true);
	put("s1/subagents/agent-outside.jsonl", [
		reply("outside", 1, 1, "/elsewhere"),
	]);
	expect((await claudeUsage(home, 0)([root], now)).agents.total).toBe(0);
});

it("keeps all live shells and only the latest five endings", async () => {
	put(
		"main.jsonl",
		Array.from({ length: 8 }, (_, i) => [
			shellStart("open-" + i, i + 1),
			shellStart("done-" + i, 20),
			queued(notice("done-" + i, "<status>stopped</status>"), i),
		]).flat(),
	);
	const { shells } = await claudeUsage(home)([root], now);
	expect(shells.total).toBe(16);
	expect(shells.live).toHaveLength(8);
	expect(shells.live[0]).toContain("open-7");
	expect(shells.ended).toHaveLength(5);
	expect(shells.ended[4]).toContain("[중지] 셸 done-4");
});

it("shows the effort and only the agents that were launched in the background", async () => {
	const turn = (effort: string, minutes: number) => ({
		...reply("m" + minutes, minutes, 1),
		effort,
	});
	put("s1.jsonl", [
		{
			type: "user",
			cwd: root,
			timestamp: ago(80),
			toolUseResult: { status: "async_launched", agentId: "agent1" },
		},
		{
			type: "user",
			cwd: root,
			timestamp: ago(1),
			toolUseResult: { status: "completed", agentId: "agent2" },
		},
	]);
	put("s1/subagents/agent-agent1.jsonl", [turn("medium", 90), turn("high", 1)]);
	put("s1/subagents/agent-agent2.jsonl", [turn("low", 1)]);
	const { agents } = await claudeUsage(home)([root], now);
	expect(agents.live).toHaveLength(2);
	expect(agents.live[0]).toContain(
		"[작업중] agent agent1 · high (bg) · 10:30:00 → 진행 (1h30m)",
	);
	expect(agents.live[1]).toContain("[작업중] agent agent2 · low · ");
});

it("ends a teammate that accepted a shutdown until it works again", async () => {
	const answer = (approve: boolean) => ({
		...reply("a", 20, 1),
		message: {
			stop_reason: "tool_use",
			content: [
				{
					type: "tool_use",
					id: "t",
					name: "SendMessage",
					input: { message: { type: "shutdown_response", approve } },
				},
			],
		},
	});
	const file = "s1/subagents/agent-mate";
	put(
		file + ".meta.json",
		JSON.stringify({ name: "mate", taskKind: "in_process_teammate" }),
	);
	put(file + ".jsonl", [reply("x", 30, 1), answer(true)], 20);
	const first = (await claudeUsage(home)([root], now)).agents;
	expect(first.live).toHaveLength(0);
	expect(first.ended[0]).toContain("[완료] mate");
	const result = (extra: object) => ({
		type: "user",
		timestamp: ago(20),
		message: { content: [{ type: "tool_result", tool_use_id: "t", ...extra }] },
	});
	const text = answer(true);
	Object.assign(text.message.content[0]!.input, {
		message: JSON.stringify({ type: "shutdown_response", approve: true }),
	});
	for (const last of [answer(true), text]) {
		put(file + ".jsonl", [reply("x", 30, 1), last, result({})], 20);
		expect((await claudeUsage(home)([root], now)).agents.ended).toHaveLength(1);
	}
	put(file + ".jsonl", [answer(true), result({ is_error: true })], 20);
	expect((await claudeUsage(home)([root], now)).agents.live).toHaveLength(1);
	put(file + ".jsonl", [reply("x", 30, 1), answer(false)], 20);
	expect((await claudeUsage(home)([root], now)).agents.live).toHaveLength(1);
	// A result of another tool and a last text are not new work.
	const other = { ...result({ tool_use_id: "bash" }), timestamp: ago(19) };
	const text2 = reply("z", 18, 1);
	put(file + ".jsonl", [answer(true), other, text2], 18);
	expect((await claudeUsage(home)([root], now)).agents.ended).toHaveLength(1);
	const order = { type: "user", timestamp: ago(2), message: { content: "일" } };
	put(file + ".jsonl", [answer(true), order, reply("y", 1, 1)], 1);
	expect((await claudeUsage(home)([root], now)).agents.live).toHaveLength(1);
});

it("names a shell without a description by its program, never its arguments", async () => {
	const inputs = {
		aaaaaa: { command: "curl -H SECRET x" },
		bbbbbb: { ws: { url: "wss://h/p?token=SECRET" } },
	};
	put(
		"s1.jsonl",
		Object.entries(inputs).flatMap(([id, input]) => [
			{
				type: "assistant",
				timestamp: ago(2),
				message: {
					content: [
						{
							type: "tool_use",
							name: input && "ws" in input ? "Monitor" : "Bash",
							id,
							input,
						},
					],
				},
			},
			{
				...shellStart(id, 1),
				message: { content: [{ tool_use_id: id }] },
				toolUseResult: { backgroundTaskId: id },
			},
		]),
	);
	const rows = (await claudeUsage(home, undefined, true)([root], now)).shells
		.live;
	expect(rows.map((r) => r.split("\n")[0]!.replace(/^\[.*?\] /, ""))).toEqual([
		"curl",
		"Monitor bbbbbb (monitor)",
	]);
	expect(rows.map((r) => r.split("\n")[2])).toEqual([
		"curl -H SECRET x",
		"wss://h/p?token=SECRET",
	]);
	const report = (await claudeUsage(home)([root], now)).shells.live;
	expect(report.join()).not.toContain("SECRET");
});
