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
function session(id: string, pid: number) {
	fs.writeFileSync(
		path.join(home, "sessions", pid + ".json"),
		JSON.stringify({ sessionId: id, pid }),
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
const states = (rows: string[]) =>
	rows.map((r) => r.split(" · ").slice(0, 1).join()).sort();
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
		line(minutes, {}, { type: "user", toolUseResult: { backgroundTaskId: id } });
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
		line(3, { model: "<synthetic>", stop_reason: "stop_sequence", content: [] }),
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
