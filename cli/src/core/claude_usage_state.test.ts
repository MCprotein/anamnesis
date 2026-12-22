import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { claudeUsage } from "./claude_usage.js";

const now = Date.parse("2026-12-22T03:00:00Z");
const root = "/work/app";
const deadPid = 2 ** 30;
let home = "";
beforeEach(() => {
	home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
	fs.mkdirSync(path.join(home, "sessions"));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const ago = (minutes: number) => new Date(now - minutes * 60000).toISOString();
function put(name: string, rows: object[], minutes: number) {
	const file = path.join(home, "projects", "-work-app", name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, rows.map((r) => JSON.stringify(r) + "\n").join(""));
	const t = (now - minutes * 60000) / 1000;
	fs.utimesSync(file, t, t);
}
function session(id: string, pid: number, startedAt?: number) {
	fs.writeFileSync(
		path.join(home, "sessions", pid + ".json"),
		JSON.stringify({ sessionId: id, pid, startedAt }),
	);
}
const line = (minutes: number, message: object, extra: object = {}) => ({
	type: "assistant",
	cwd: root,
	timestamp: ago(minutes),
	message,
	...extra,
});
const done = { stop_reason: "end_turn", content: [{ type: "text" }] };
function agent(
	file: string,
	lines: ReturnType<typeof line>[],
	meta: object,
	seen: number,
) {
	put(file + ".jsonl", lines, seen);
	put(file + ".meta.json", [meta], seen);
}
const mate = (name: string) => ({ name, taskKind: "in_process_teammate" });
const stop = (id: string, target: string, minutes: number) => [
	line(minutes, {
		content: [
			{ type: "tool_use", id, name: "TaskStop", input: { task_id: target } },
		],
	}),
	line(
		minutes,
		{ content: [{ type: "tool_result", tool_use_id: id }] },
		{
			type: "user",
			toolUseResult: { task_id: "t1", task_type: "in_process_teammate" },
		},
	),
];
// The state and name only. Other tests check the (bg) and (monitor) marks.
const states = (rows: string[]) =>
	rows
		.map((r) => r.split(" · ")[0]!.replace(/ \((?:bg|monitor)\)$/, ""))
		.sort();
const read = () => claudeUsage(home)([root], now);

it("stops a teammate by name and shows it again after a resume", async () => {
	session("s1", process.pid);
	agent("s1/subagents/agent-a1", [line(20, done)], mate("dev"), 20);
	agent("s1/subagents/agent-a2", [line(40, done)], mate("dev"), 40);
	agent("s1/subagents/agent-a3", [line(5, done)], mate("resumed"), 5);
	agent("s2/subagents/agent-a4", [line(20, done)], mate("dev"), 20);
	put(
		"s1.jsonl",
		[...stop("x", "dev@team", 10), ...stop("y", "resumed", 10)],
		10,
	);
	const { agents } = await read();
	expect(states(agents.ended)).toEqual(["[중지] dev"]);
	expect(agents.ended[0]).toContain("→ 11:50:00");
	expect(states(agents.live)).toEqual([
		"[대기] dev",
		"[대기] resumed",
		"[세션 미확인] dev",
	]);
	expect(agents).toMatchObject({ waiting: 2, unknown: 1, total: 4 });
});

it("keeps idle rows of a running session and ends those of a dead one", async () => {
	session("live", process.pid);
	session("dead", deadPid);
	const shell = (id: string, minutes: number) =>
		line(
			minutes,
			{},
			{ type: "user", toolUseResult: { backgroundTaskId: id } },
		);
	agent("live/subagents/agent-a1", [line(120, done)], mate("idle"), 120);
	agent("gone/subagents/agent-a2", [line(120, done)], mate("old"), 120);
	agent("dead/subagents/agent-a3", [line(20, done)], mate("lost"), 20);
	put("live.jsonl", [shell("long-shell", 120)], 120);
	put("dead.jsonl", [shell("lost-shell", 30)], 15);
	const { agents, shells } = await read();
	expect(states(agents.live)).toEqual(["[대기] idle"]);
	expect(states(agents.ended)).toEqual(["[세션 종료] lost"]);
	expect(states(shells.live)).toEqual(["[작업중] 셸 -shell"]);
	expect(shells.ended).toHaveLength(1);
	expect(shells.ended[0]).toContain("[세션 종료]");
	expect(shells.ended[0]).toContain("(15m0s)");
});

it("shows the running tool, errors, interruptions and a thinking turn", async () => {
	session("s1", process.pid);
	const tool = line(3, {
		stop_reason: "tool_use",
		content: [{ type: "tool_use", id: "t", name: "Bash" }],
	});
	const start = line(9, { model: "claude-opus-5-6", content: [] });
	const add = (name: string, last: ReturnType<typeof line>) =>
		agent("s1/subagents/agent-" + name, [start, last], { name }, 3);
	add("tool", tool);
	add(
		"error",
		line(3, {
			model: "<synthetic>",
			stop_reason: "stop_sequence",
			content: [],
		}),
	);
	add(
		"cut",
		line(
			3,
			{ content: [{ type: "text", text: "[Request interrupted by user]" }] },
			{ type: "user" },
		),
	);
	add(
		"thinking",
		line(3, { stop_reason: "end_turn", content: [{ type: "thinking" }] }),
	);
	const { agents } = await read();
	expect(states(agents.ended)).toEqual(["[실패] error", "[중지] cut"]);
	expect(agents.ended.join()).toContain("error · opus-5-6");
	expect(states(agents.live)).toEqual([
		"[작업중 추정] thinking",
		"[작업중] tool",
	]);
	expect(agents.live.join()).toContain("Bash 실행 3m0s");
});

it("uses the parent notice for an agent that stopped without a final turn", async () => {
	const notice = (id: string) =>
		`<task-notification>\n<task-id>${id}</task-id>\n<status>killed</status>\n</task-notification>`;
	for (const [id, minutes] of [
		["a1", 10],
		["a2", 2],
	] as const)
		agent("s1/subagents/agent-" + id, [line(minutes, {})], { name: id }, 1);
	put(
		"s1.jsonl",
		["a1", "a2"].map((id) => ({
			type: "queue-operation",
			timestamp: ago(5),
			content: notice(id),
		})),
		5,
	);
	const { agents } = await read();
	expect(states(agents.ended)).toEqual(["[중지] a1"]);
	expect(states(agents.live)).toEqual(["[작업중] a2"]);
});

it("ends a timed-out Monitor and a shell that ends with its agent", async () => {
	session("s1", process.pid);
	const monitor = (id: string, extra: object) => [
		line(30, { content: [{ type: "tool_use", id, name: "Monitor" }] }),
		line(
			30,
			{ content: [{ type: "tool_result", tool_use_id: id }] },
			{ type: "user", toolUseResult: { taskId: id, ...extra } },
		),
	];
	put(
		"s1.jsonl",
		[
			...monitor("timed", { timeoutMs: 600000, persistent: false }),
			...monitor("always", { timeoutMs: 600000, persistent: true }),
		],
		1,
	);
	agent(
		"s1/subagents/agent-a1",
		[
			line(
				20,
				{},
				{
					type: "user",
					toolUseResult: {
						backgroundTaskId: "bound",
						backgroundEndsWithFinalResponse: true,
					},
				},
			),
			line(10, done),
		],
		{ name: "owner" },
		10,
	);
	const { shells } = await read();
	expect(states(shells.live)).toEqual(["[작업중] Monitor always"]);
	expect(states(shells.ended)).toEqual([
		"[종료 추정] Monitor timed",
		"[종료 추정] 셸 bound",
	]);
	expect(shells.ended.join()).toContain("11:30:00 → 11:40:00");
	expect(shells.ended.join()).toContain("11:40:00 → 11:50:00");
});

const shellLine = (id: string, minutes: number, extra: object = {}) =>
	line(
		minutes,
		{},
		{ type: "user", toolUseResult: { backgroundTaskId: id, ...extra } },
	);
const interrupted = {
	content: [{ type: "text", text: "[Request interrupted by user]" }],
};

it("does not revive an ended shell when its start is read again", async () => {
	session("s1", deadPid);
	const lines = [
		shellLine("job", 100),
		{
			type: "queue-operation",
			timestamp: ago(90),
			content:
				"<task-notification>\n<task-id>job</task-id>\n<status>completed</status>\n</task-notification>",
		},
	];
	put("s1.jsonl", lines, 5);
	const read = claudeUsage(home);
	await read([root], now);
	fs.rmSync(path.join(home, "projects", "-work-app", "s1.jsonl"));
	await read([root], now);
	fs.rmSync(path.join(home, "sessions", deadPid + ".json"));
	session("s1", process.pid);
	// The copy holds only the start, as when the read begins after a gap.
	put("s1.jsonl", lines.slice(0, 1), 1);
	const { shells } = await read([root], now);
	expect(shells.live).toEqual([]);
});

it("ends the work of the old process when a session is resumed", async () => {
	session("s1", process.pid, now - 30 * 60000);
	put("s1.jsonl", [shellLine("before", 50), shellLine("after", 20)], 1);
	agent("s1/subagents/agent-a1", [line(40, done)], mate("before"), 40);
	agent("s1/subagents/agent-a2", [line(20, done)], mate("after"), 20);
	const { agents, shells } = await read();
	expect(states(agents.live)).toEqual(["[대기] after"]);
	expect(states(agents.ended)).toEqual(["[세션 종료] before"]);
	expect(states(shells.live)).toEqual(["[작업중] 셸 after"]);
	expect(states(shells.ended)).toEqual(["[세션 종료] 셸 before"]);
	expect(shells.ended[0]).toContain("→ 11:30:00");
});

it.each([
	"a-fork",
	"z-fork",
])("keeps a shell with its original session when %s copies it", async (fork) => {
	session("m-original", process.pid, now - 60 * 60000);
	session(fork, process.ppid, now - 10 * 60000);
	put("m-original.jsonl", [shellLine("job", 30)], 1);
	const copy = {
		...shellLine("job", 30),
		forkedFrom: { sessionId: "m-original", messageUuid: "u1" },
	};
	put(fork + ".jsonl", [copy], 1);
	const { shells } = await read();
	expect(states(shells.live)).toEqual(["[작업중] 셸 job"]);
	expect(shells.ended).toEqual([]);
	fs.rmSync(path.join(home, "projects", "-work-app", "m-original.jsonl"));
	expect(states((await read()).shells.live)).toEqual(["[작업중] 셸 job"]);
});

it.each([
	"a-fork",
	"z-fork",
])("keeps a shell when its process moves to the fork %s", async (fork) => {
	session(fork, process.pid, now - 90 * 60000);
	put("m-original.jsonl", [shellLine("job", 30)], 20);
	const copy = {
		...shellLine("job", 30),
		forkedFrom: { sessionId: "m-original", messageUuid: "u1" },
	};
	put(fork + ".jsonl", [copy], 1);
	const read = claudeUsage(home);
	expect(states((await read([root], now)).shells.live)).toEqual([
		"[작업중] 셸 job",
	]);
	const later = now + 42 * 60000;
	expect(states((await read([root], later)).shells.live)).toEqual([
		"[작업중] 셸 job",
	]);
});

it("keeps a shell while the file of a fork is still written", async () => {
	session("a-fork", process.pid, now - 10 * 60000);
	put("m-original.jsonl", [shellLine("job", 30)], 20);
	const copy = {
		...shellLine("job", 30),
		forkedFrom: { sessionId: "m-original", messageUuid: "u1" },
	};
	put("a-fork.jsonl", [copy], 1);
	const read = claudeUsage(home);
	await read([root], now);
	for (const minutes of [42, 43])
		expect(
			states((await read([root], now + minutes * 60000)).shells.live),
		).toEqual(["[세션 미확인] 셸 job"]);
});

it("keeps the end of old work after the resumed session exits", async () => {
	session("s1", process.pid, now - 30 * 60000);
	put("s1.jsonl", [shellLine("before", 50)], 1);
	agent("s1/subagents/agent-a1", [line(40, done)], mate("before"), 40);
	const read = claudeUsage(home);
	await read([root], now);
	fs.rmSync(path.join(home, "sessions", process.pid + ".json"));
	fs.writeFileSync(
		path.join(home, "sessions", "1.json"),
		JSON.stringify({ sessionId: "other", pid: process.pid }),
	);
	const { agents, shells } = await read([root], now);
	expect(states(agents.ended)).toEqual(["[세션 종료] before"]);
	expect(states(shells.ended)).toEqual(["[세션 종료] 셸 before"]);
});

it("keeps a stop when cancelled tools report after it", async () => {
	session("s1", process.pid);
	const result = { content: [{ type: "tool_result", tool_use_id: "t" }] };
	agent(
		"s1/subagents/agent-a1",
		[
			line(12, { content: [{ type: "tool_use", id: "t", name: "Bash" }] }),
			line(9, result, { type: "user" }),
			line(9, result, { type: "user" }),
			line(9, interrupted, { type: "user" }),
		],
		mate("dev"),
		9,
	);
	put("s1.jsonl", stop("x", "dev", 10), 10);
	const { agents } = await read();
	expect(states(agents.ended)).toEqual(["[중지] dev"]);
	expect(agents.live).toEqual([]);
});

it("keeps a stop when the interruption is written after it", async () => {
	session("s1", process.pid);
	agent(
		"s1/subagents/agent-a1",
		[line(12, {}), line(9, interrupted, { type: "user" })],
		mate("dev"),
		9,
	);
	put("s1.jsonl", stop("x", "dev", 10), 10);
	const { agents } = await read();
	expect(states(agents.ended)).toEqual(["[중지] dev"]);
	expect(agents.live).toEqual([]);
});

it("shows how the last turn of a waiting teammate failed", async () => {
	session("s1", process.pid);
	const start = line(9, {});
	const error = { model: "<synthetic>", stop_reason: "stop_sequence" };
	agent("s1/subagents/agent-a1", [start, line(3, error)], mate("error"), 3);
	agent(
		"s1/subagents/agent-a2",
		[start, line(3, interrupted, { type: "user" })],
		mate("cut"),
		3,
	);
	agent("s1/subagents/agent-a3", [start, line(3, done)], mate("ok"), 3);
	const { agents } = await read();
	const row = (name: string) => agents.live.find((r) => r.includes(name));
	expect(agents.waiting).toBe(3);
	expect(row("error")).toContain("마지막 턴 실패");
	expect(row("cut")).toContain("마지막 턴 중지");
	expect(row("ok")).not.toContain("마지막 턴");
});

it("shows an agent whose first line is longer than the bounded read", async () => {
	session("s1", process.pid);
	const { cwd, ...first } = line(3, { content: "x".repeat(300 * 1024) });
	agent("s1/subagents/agent-a1", [{ ...first, cwd }], { name: "only" }, 1);
	agent(
		"s1/subagents/agent-a2",
		[{ ...first, cwd }, line(1, {})],
		{ name: "more" },
		1,
	);
	const { agents } = await read();
	expect(states(agents.live)).toEqual(["[작업중] more", "[작업중] only"]);
});

it("keeps the end of a bound shell after its owner is resumed", async () => {
	session("s1", process.pid);
	const file = "s1/subagents/agent-a1";
	const lines = [
		shellLine("bound", 20, { backgroundEndsWithFinalResponse: true }),
		line(10, done),
	];
	agent(file, lines, mate("owner"), 10);
	const read = claudeUsage(home);
	expect(states((await read([root], now)).shells.ended)).toEqual([
		"[종료 추정] 셸 bound",
	]);
	agent(file, [...lines, line(1, {})], mate("owner"), 1);
	const { agents, shells } = await read([root], now);
	expect(states(agents.live)).toEqual(["[작업중] owner"]);
	expect(shells.live).toEqual([]);
	expect(shells.ended[0]).toContain("11:40:00 → 11:50:00");
});

it("drops an old shell in the same way as a first read", async () => {
	session("s1", process.pid);
	put("s1.jsonl", [shellLine("old", 350)], 1);
	const read = claudeUsage(home);
	expect((await read([root], now)).shells.live).toHaveLength(1);
	const later = now + 20 * 60000;
	expect((await read([root], later)).shells.total).toBe(0);
	expect((await claudeUsage(home)([root], later)).shells.total).toBe(0);
});

it("shows a command only on request and otherwise its program", async () => {
	session("s1", process.pid);
	const commands = {
		a: "API_KEY=secret1 /usr/bin/curl -H secret2",
		b: 'KEY="x secret3 y" run',
		c: "npm test",
		d: "KEYS=(aaa secret4 bbb) run",
		e: "KEY=<(echo secret5 x) run",
	};
	put(
		"s1.jsonl",
		Object.entries(commands).flatMap(([id, command]) => [
			line(5, {
				content: [{ type: "tool_use", id, name: "Bash", input: { command } }],
			}),
			{
				...shellLine("shell-" + id, 5),
				message: { content: [{ type: "tool_result", tool_use_id: id }] },
			},
		]),
		1,
	);
	const { shells } = await read();
	expect(shells.live.join()).not.toContain("secret");
	expect(states(shells.live)).toEqual([
		"[작업중] curl",
		"[작업중] npm",
		"[작업중] 셸 hell-b",
		"[작업중] 셸 hell-d",
		"[작업중] 셸 hell-e",
	]);
	const full = await claudeUsage(home, undefined, true)([root], now);
	expect(full.shells.live.join()).toContain("secret2");
});

it("ends the shells of a teammate that was stopped or left", async () => {
	session("s1", process.pid);
	const owner = (id: string, name: string, lines: object[], seen: number) =>
		agent(
			"s1/subagents/agent-" + id,
			lines as ReturnType<typeof line>[],
			mate(name),
			seen,
		);
	const leave = line(20, {
		content: [
			{
				type: "tool_use",
				id: "bye",
				name: "SendMessage",
				input: { message: { type: "shutdown_response", approve: true } },
			},
		],
	});
	owner("a1", "stopped", [shellLine("stopped-1", 40)], 40);
	// The stop ends the first shell. The teammate then starts another one.
	owner("a2", "again", [shellLine("again-1", 40), shellLine("again-2", 5)], 5);
	owner("a3", "left", [shellLine("left-1", 40), leave], 20);
	const message = line(8, { content: "go on" }, { type: "user" });
	const refused = line(
		19,
		{ content: [{ type: "tool_result", tool_use_id: "bye", is_error: true }] },
		{ type: "user" },
	);
	owner(
		"a6",
		"back",
		[shellLine("back-1", 40), leave, message, shellLine("back-2", 5)],
		5,
	);
	owner("a7", "refused", [shellLine("deny-1", 40), leave, refused], 19);
	owner("a4", "idle", [shellLine("idle-1", 40), line(30, done)], 30);
	put(
		"s1.jsonl",
		[...stop("x", "stopped", 10), ...stop("y", "again@team", 10)],
		10,
	);
	session("dead", deadPid);
	agent("dead/subagents/agent-a5", [shellLine("dead-1", 40)], mate("dead"), 30);
	const { shells } = await read();
	expect(states(shells.live)).toEqual([
		"[작업중] 셸 back-2",
		"[작업중] 셸 deny-1",
		"[작업중] 셸 gain-2",
		"[작업중] 셸 idle-1",
	]);
	expect(states(shells.ended)).toEqual([
		"[세션 종료] 셸 dead-1",
		"[종료 추정] 셸 back-1",
		"[종료 추정] 셸 gain-1",
		"[종료 추정] 셸 left-1",
		"[종료 추정] 셸 pped-1",
	]);
	expect(shells.ended.find((r) => r.includes("pped-1"))).toContain(
		"→ 11:50:00",
	);
});

it("lists working agents before waiting ones", async () => {
	session("s1", process.pid);
	agent("s1/subagents/agent-a1", [line(60, done)], mate("old"), 60);
	agent(
		"s1/subagents/agent-a2",
		[line(1, { content: [{ type: "tool_use", id: "t", name: "Read" }] })],
		mate("busy"),
		1,
	);
	const { agents } = await read();
	expect(agents.live.map((r) => r.split(" · ")[0])).toEqual([
		"[작업중] busy (bg)",
		"[대기] old (bg)",
	]);
});

it("shows the sessions of the project and trusts their own state", async () => {
	const register = (id: string, pid: number, extra: object) =>
		fs.writeFileSync(
			path.join(home, "sessions", id + ".json"),
			JSON.stringify({
				sessionId: id,
				pid,
				cwd: root,
				startedAt: now - 7200000,
				name: "SECRET",
				...extra,
			}),
		);
	const open = { content: [{ type: "text", text: "SECRET" }] };
	register("busy01", process.pid, { status: "busy" });
	put("busy01.jsonl", [line(20, { ...open, model: "claude-opus-5-6" })], 20);
	// The last text of a turn can be older than a new prompt.
	register("busy02", process.pid, { status: "busy" });
	put("busy02.jsonl", [line(1, done)], 1);
	register("idle01", process.pid, { status: "idle" });
	register("old001", process.pid, {});
	put("old001.jsonl", [line(1, open)], 1);
	register("old002", process.pid, {});
	put("old002.jsonl", [line(1, done)], 1);
	register("dead01", deadPid, { status: "busy" });
	put("dead01.jsonl", [line(10, open)], 10);
	register("away01", process.pid, { status: "busy", cwd: "/work/other" });
	put("gone01.jsonl", [line(10, done)], 10);
	put("gone02.jsonl", [line(10, open)], 10);
	// The turn ended, but a background shell of the session still runs.
	register("shell1", process.pid, { status: "shell" });
	put("shell1.jsonl", [line(10, done)], 10);
	register("shell2", process.pid, { status: "shell" });
	put("shell2.jsonl", [line(1, open)], 1);
	const u = await read();
	expect(states(u.sessions.live)).toEqual([
		"[대기] 본 세션 idle01",
		"[대기] 본 세션 old002",
		"[대기] 본 세션 shell1",
		"[세션 미확인] 본 세션 gone02",
		"[작업중] 본 세션 busy01",
		"[작업중] 본 세션 busy02",
		"[작업중] 본 세션 old001",
		"[작업중] 본 세션 shell2",
	]);
	expect(states(u.sessions.ended)).toEqual([
		"[세션 종료] 본 세션 dead01",
		"[완료] 본 세션 gone01",
	]);
	expect(u.sessions).toMatchObject({ waiting: 3, unknown: 1, total: 10 });
	expect(u.sessions.live.join("\n")).toContain("busy01 · opus-5-6 · 10:00:00");
	expect(u.sessionIds).toContain("idle01");
	expect(u.sessionIds).not.toContain("away01");
	expect(JSON.stringify(u)).not.toContain("SECRET");
	expect(u.agents.total).toBe(0);
});

it("links an ended session to the folder where it started", async () => {
	const at = (minutes: number, cwd: string, text = "") =>
		line(
			minutes,
			{ ...done, content: [{ type: "text", text: text.padEnd(9, "y") }] },
			{ cwd },
		);
	const long = "y".repeat(300 * 1024);
	// The first line has no folder, and the end of the file is from another one.
	put(
		"moved1.jsonl",
		[
			{ type: "mode" },
			at(9, root),
			at(8, "/work/other", long),
			at(7, "/work/other"),
		],
		7,
	);
	// A long first line hides the folder until the end of the file.
	put(
		"moved2.jsonl",
		[
			{ type: "mode", text: long },
			at(9, "/work/other"),
			at(8, root),
			at(7, "/work/other"),
		],
		7,
	);
	// A session of another repository visited this project.
	put(
		"../-work-other/visit1.jsonl",
		[{ type: "mode" }, at(9, "/work/other"), at(8, root, long), at(7, root)],
		7,
	);
	// The registry of the ended process is more exact than the transcript.
	put("regist.jsonl", [at(7, root)], 7);
	fs.writeFileSync(
		path.join(home, "sessions", "regist.json"),
		JSON.stringify({ sessionId: "regist", pid: deadPid, cwd: "/work/other" }),
	);
	expect((await read()).sessionIds.sort()).toEqual(["moved1", "moved2"]);
});
