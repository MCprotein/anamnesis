import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { snapshot } from "../commands/monitor.js";
import type { ClaudeUsage } from "./claude_usage.js";
import { codexActivity, codexRecords } from "./monitor_codex.js";
import { agentId, folder } from "./monitor_events.js";

const sqlite = spawnSync("sqlite3", ["-version"]).status === 0;
const deadPid = 2 ** 30;
const root = "/work/app";
let tmp = "";
let home = "";
let claude = "";
let now = 0;
beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "monitor-codex-"));
	home = path.join(tmp, "codex");
	claude = path.join(tmp, "claude");
	fs.mkdirSync(path.join(home, "shared db"), { recursive: true });
	fs.mkdirSync(path.join(claude, "projects"), { recursive: true });
	fs.writeFileSync(
		path.join(home, "config.toml"),
		`sqlite_home = ${JSON.stringify(path.join(home, "shared db"))} # shared`,
	);
	now = Date.now();
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();
const event = (type: string, seconds: number) => ({
	timestamp: ago(seconds),
	type: "event_msg",
	payload: { type },
});
const call = (seconds: number, name = "exec") => ({
	timestamp: ago(seconds),
	type: "response_item",
	payload: { type: "function_call", call_id: "c", name, arguments: "SECRET" },
});
const log = (id: string) => path.join(home, `rollout-${id}.jsonl`);
type Seed = {
	id: string;
	cwd?: string;
	source?: string;
	originator?: string;
	parent?: string;
	name?: string;
	// Seconds since the last write.
	seen?: number;
	// Seconds since the start.
	created?: number;
	lines?: object[];
};
function db(threads: Seed[]) {
	const sql = [
		`CREATE TABLE threads(id,rollout_path,created_at,updated_at,source,cwd,title,first_user_message,name,agent_nickname,model,reasoning_effort,agent_path,originator);
 CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id,status);`,
	];
	for (const t of threads) {
		const file = log(t.id);
		const seen = t.seen ?? 0;
		if (t.lines) {
			fs.writeFileSync(
				file,
				t.lines.map((l) => JSON.stringify(l) + "\n").join(""),
			);
			fs.utimesSync(file, now / 1000 - seen, now / 1000 - seen);
		}
		const at = Math.floor(now / 1000);
		const source = t.source ?? (t.parent ? '{"subagent":{}}' : "cli");
		sql.push(
			`INSERT INTO threads VALUES ('${t.id}','${file}',${at - (t.created ?? 600)},${at - seen},'${source}','${t.cwd ?? root}','SECRET','SECRET','SECRET',NULL,'gpt-6.3-astra','low',${t.name ? `'/root/${t.name}'` : "NULL"},'${t.originator ?? "codex-tui"}');`,
		);
		if (t.parent)
			sql.push(
				`INSERT INTO thread_spawn_edges VALUES ('${t.parent}','${t.id}','open');`,
			);
	}
	execFileSync("sqlite3", [
		"-init",
		os.devNull,
		path.join(home, "shared db", "state_5.sqlite"),
		sql.join("\n"),
	]);
}
function job(id: string, data: object, base = claude) {
	const dir = path.join(
		base,
		"plugins/data/codex-openai-codex/state/other-1/jobs",
	);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, id + ".json"),
		JSON.stringify({
			id,
			jobClass: "task",
			title: "SECRET",
			summary: "SECRET",
			sessionId: "mine",
			status: "running",
			startedAt: ago(5),
			workspaceRoot: "/work/other",
			...data,
		}),
	);
}
const read = async (claudeHome: string | undefined = claude) =>
	codexActivity(
		await codexRecords(claudeHome, home, now),
		[root],
		["mine"],
		now,
	);
const names = (groups: { lines: string[] }[]) =>
	groups
		.flatMap((g) => g.lines)
		.map((l) => l.split("\n")[0]!.replace(" · gpt-6.3-astra · low", ""));

it.skipIf(!sqlite)("reads nothing without a database", async () => {
	expect(await read()).toMatchObject({ available: true, total: 0 });
});

it.skipIf(!sqlite)(
	"shows threads that the user started, with their subagents below",
	async () => {
		const open = [event("task_started", 60), call(5)];
		db([
			{ id: "aaaaaa", lines: open },
			{ id: "bbbbbb", source: "exec", lines: [event("task_complete", 9)] },
			{ id: "cccccc", source: "exec", lines: [event("turn_aborted", 20)] },
			{ id: "dddddd", cwd: root + "/packages/one", lines: open },
			{ id: "eeeeee", cwd: "/work/application", lines: open },
			{ id: "helper", source: '{"subagent":"review"}', lines: open },
			{ id: "kid1", parent: "aaaaaa", name: "senior", lines: open },
			{
				id: "kid2",
				parent: "kid1",
				name: "senior/db",
				cwd: "/work/wt",
				lines: [event("task_started", 60), event("task_complete", 30)],
			},
			{ id: "kid3", parent: "eeeeee", name: "foreign", lines: open },
		]);
		const a = await read();
		expect(names(a.groups).sort()).toEqual(
			[
				"[작업중] Codex · CLI 세션 aaaaaa",
				"└ [작업중] Codex · senior",
				"└ [완료] Codex · senior/db",
				"[완료] Codex · exec 실행 bbbbbb",
				"[중지] Codex · exec 실행 cccccc",
				"[작업중] Codex · CLI 세션 dddddd",
			].sort(),
		);
		const own = a.groups.find((g) => g.lines[0]!.includes("aaaaaa"))!;
		expect(own.lines).toHaveLength(3);
		expect(own.lines[0]).toContain("gpt-6.3-astra · low\n");
		expect(own.lines[2]).toContain("폴더 wt");
		expect(own.end).toBeUndefined();
		expect(a).toMatchObject({ live: 3, unknown: 0, total: 6 });
		expect(a.observed.has(agentId("aaaaaa", "kid1"))).toBe(true);
		expect(JSON.stringify(a.groups)).not.toContain("SECRET");
	},
);

it.skipIf(!sqlite)(
	"does not claim work without a recent sign of it",
	async () => {
		const open = [event("task_started", 400), call(300)];
		db([
			{ id: "aaaaaa", seen: 300, lines: open },
			{ id: "bbbbbb", seen: 300, lines: [event("task_started", 300)] },
			{ id: "cccccc", seen: 10 },
			{ id: "live", cwd: "/work/other", seen: 300, lines: open },
			{ id: "dead", cwd: "/work/other", seen: 300, lines: open },
			{ id: "just", cwd: "/work/other", seen: 5, lines: open },
			{ id: "past", seen: 4000, lines: [event("task_started", 4000)] },
			{ id: "tool", seen: 4000, lines: open },
			{ id: "gone", seen: 7 * 3600, lines: open },
		]);
		job("task-live", { threadId: "live", pid: process.pid });
		job("task-dead", { threadId: "dead", pid: deadPid });
		job("task-just", { threadId: "just", pid: deadPid });
		const a = await read();
		expect(names(a.groups).sort()).toEqual(
			[
				"[작업중 추정] Codex · CLI 세션 aaaaaa",
				"[상태 미확인] Codex · CLI 세션 bbbbbb",
				"[상태 미확인] Codex · CLI 세션 cccccc",
				"[상태 미확인] Codex · CLI 세션 tool",
				"[작업중] Codex · 플러그인 작업 k-live",
				"[상태 미확인] Codex · 플러그인 작업 k-dead",
				"[작업중 추정] Codex · 플러그인 작업 k-just",
			].sort(),
		);
		expect(JSON.stringify(a.groups)).toContain("exec 실행 5m0s");
		expect(a).toMatchObject({ live: 7, unknown: 4, total: 7 });
	},
);

it.skipIf(!sqlite)(
	"links plugin jobs of a project session from another repository once",
	async () => {
		const other = { cwd: "/work/other", originator: "Claude Code" };
		const open = [event("task_started", 60)];
		const end = [event("task_started", 60), event("task_complete", 30)];
		db([
			{ id: "t1", ...other, lines: open },
			{ id: "t2", ...other, lines: open },
			{ id: "t3", ...other, lines: end },
			{ id: "t4", ...other, lines: [event("task_started", 5)] },
		]);
		job("task-aaaaaa", { threadId: "t1", pid: process.pid });
		job("task-bbbbbb", { threadId: "t2", sessionId: "someone else" });
		const done = {
			status: "completed",
			startedAt: ago(200),
			completedAt: ago(30),
			pid: null,
		};
		job("task-cccccc", { threadId: "t3", ...done });
		// A second job resumed the thread and failed.
		job("task-dddddd", {
			threadId: "t3",
			...done,
			status: "failed",
			startedAt: ago(100),
		});
		// The user continued the thread after the job.
		job("task-eeeeee", { threadId: "t4", ...done });
		job("review-ffffff", { jobClass: "review", pid: process.pid });
		job("task-gggggg", { pid: deadPid, startedAt: ago(7200) });
		// A second profile holds an older copy of a job and links to the projects.
		const second = path.join(tmp, "second");
		fs.mkdirSync(second);
		fs.symlinkSync(
			path.join(claude, "projects"),
			path.join(second, "projects"),
		);
		job("task-cccccc", { threadId: "t3", startedAt: ago(200) }, second);
		job("task-aaaaaa", { threadId: "t1", pid: process.pid }, second);
		const expected = [
			"[작업중] Codex · 플러그인 작업 aaaaaa",
			"[실패] Codex · 플러그인 작업 dddddd",
			"[작업중] Codex · 플러그인 작업 eeeeee",
			"[작업중] Codex · 플러그인 리뷰 ffffff",
		].sort();
		for (const dir of [claude, second]) {
			const a = await read(dir);
			expect(names(a.groups).sort()).toEqual(expected);
			expect(a.groups[0]!.lines[0]).toContain("폴더 other");
			expect(JSON.stringify(a.groups)).not.toContain("SECRET");
		}
		expect(
			codexActivity(await codexRecords(undefined, home, now), [root], ["mine"])
				.total,
		).toBe(0);
	},
);

it.skipIf(!sqlite)("tells when the database cannot be read", async () => {
	fs.writeFileSync(path.join(home, "shared db", "state_5.sqlite"), "broken");
	job("task-aaaaaa", { pid: process.pid, startedAt: ago(5) });
	const a = await read();
	expect(a.available).toBe(false);
	expect(names(a.groups)).toEqual(["[작업중] Codex · 플러그인 작업 aaaaaa"]);
});

it.skipIf(!sqlite)("finds an open turn behind a long line", async () => {
	db([
		{
			id: "aaaaaa",
			lines: [
				event("task_started", 60),
				{ type: "response_item", payload: { text: "x".repeat(300 * 1024) } },
			],
		},
	]);
	expect(names((await read()).groups)[0]).toContain("[작업중]");
});

it.skipIf(!sqlite)("counts and orders both tools in one list", async () => {
	const orca = process.env.ORCA_CLI_COMMAND;
	const codex = process.env.CODEX_HOME;
	process.env.ORCA_CLI_COMMAND = path.join(tmp, "missing");
	process.env.CODEX_HOME = home;
	const project = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "app-")));
	try {
		db([
			{ id: "aaaaaa", cwd: project, lines: [event("task_started", 5)] },
			{ id: "kid", parent: "aaaaaa", name: "db", lines: [call(5)] },
			{ id: "bbbbbb", cwd: project, lines: [event("task_complete", 5)] },
		]);
		const none = { live: [], waiting: 0, unknown: 0, total: 0, ended: [] };
		const usage = {
			sessionIds: [],
			sessions: { ...none, live: ["[작업중] 본 세션 a"], total: 1 },
			agents: {
				live: ["[작업중] dev", "[대기] mate", "[세션 미확인] far"],
				waiting: 1,
				unknown: 1,
				total: 4,
				ended: ["[완료] old"],
			},
			shells: none,
		} as unknown as ClaudeUsage;
		const { sub } = await snapshot(
			project,
			new Map(),
			undefined,
			undefined,
			async () => usage,
		);
		expect(sub[0]).toBe("에이전트  작업중 4 / 대기 1 / 미확인 1 / 전체 8");
		expect(names([{ lines: sub.slice(1) }])).toEqual([
			"[작업중] Claude · dev",
			"[작업중] Codex · CLI 세션 aaaaaa",
			"└ [작업중] Codex · db",
			"[작업중] Claude · 본 세션 a",
			"[대기] Claude · mate",
			"[세션 미확인] Claude · far",
			"[완료] Claude · old",
			"[완료] Codex · CLI 세션 bbbbbb",
		]);
	} finally {
		if (orca === undefined) delete process.env.ORCA_CLI_COMMAND;
		else process.env.ORCA_CLI_COMMAND = orca;
		if (codex === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = codex;
	}
});

it.skipIf(!sqlite)(
	"does not mix up a job, its thread and its process",
	async () => {
		const other = { cwd: "/work/other" };
		const old = [event("task_started", 3000), event("task_complete", 2400)];
		const tool = (seconds: number) => [
			event("task_started", seconds + 300),
			call(seconds),
		];
		db([
			// The log still ends with the turn before the job.
			{ id: "resumed", ...other, seen: 2400, lines: old },
			// The user continued the thread. The start is before the tail.
			{
				id: "manual",
				...other,
				seen: 4,
				lines: [
					...old,
					event("task_started", 1800),
					{ type: "response_item", payload: { text: "x".repeat(300 * 1024) } },
					call(4),
				],
			},
			// The plugin recorded an end, but the same turn still works.
			{ id: "alive1", ...other, seen: 4, lines: [...tool(700), call(4)] },
			{ id: "alive2", ...other, seen: 300, lines: tool(300) },
			// The last lines of a job can be later than its end.
			{ id: "late", ...other, seen: 26, lines: [call(26)] },
			{ id: "killed", seen: 3000, lines: tool(3000) },
			{ id: "reused", ...other, seen: 1500, lines: tool(1500) },
			{
				id: "stopped",
				...other,
				seen: 1200,
				lines: [event("turn_aborted", 1200)],
			},
			{
				id: "kid1",
				parent: "stopped",
				name: "cut",
				seen: 1200,
				lines: tool(1200),
			},
			{
				id: "kid2",
				parent: "stopped",
				name: "goes on",
				seen: 600,
				lines: tool(600),
			},
		]);
		job("task-resume", { threadId: "resumed", pid: process.pid });
		const end = { pid: null, startedAt: ago(3000) };
		job("task-manual", {
			threadId: "manual",
			...end,
			status: "completed",
			completedAt: ago(2400),
		});
		for (const [id, status] of [
			["alive1", "cancelled"],
			["alive2", "failed"],
		])
			job("task-" + id, {
				threadId: id,
				...end,
				status,
				completedAt: ago(600),
			});
		job("task-late00", {
			threadId: "late",
			...end,
			status: "completed",
			completedAt: ago(30),
		});
		// The test process is younger than this job.
		job("task-reused", {
			threadId: "reused",
			pid: process.pid,
			startedAt: ago(86400),
		});
		job("task-cancel", {
			threadId: "stopped",
			...end,
			status: "cancelled",
			completedAt: ago(1200),
		});
		const a = await read();
		expect(names(a.groups).sort()).toEqual(
			[
				"[작업중] Codex · 플러그인 작업 resume",
				"[작업중] Codex · 플러그인 작업 manual",
				"[작업중] Codex · 플러그인 작업 alive1",
				"[작업중 추정] Codex · 플러그인 작업 alive2",
				"[완료] Codex · 플러그인 작업 late00",
				"[상태 미확인] Codex · CLI 세션 killed",
				"[상태 미확인] Codex · 플러그인 작업 reused",
				"[중지] Codex · 플러그인 작업 cancel",
				"└ [작업중 추정] Codex · goes on",
				"└ [상태 미확인] Codex · cut",
			].sort(),
		);
	},
);

it.skipIf(!sqlite)("does not revive a subagent of an earlier job", async () => {
	const tool = (seconds: number) => [
		event("task_started", seconds + 60),
		call(seconds),
	];
	db([
		{ id: "again", cwd: "/work/other", seen: 5, lines: tool(5) },
		{ id: "kid1", parent: "again", name: "cut", seen: 1200, lines: tool(1200) },
		{ id: "kid2", parent: "again", name: "new", seen: 100, lines: tool(100) },
	]);
	job("task-first0", {
		threadId: "again",
		pid: null,
		status: "cancelled",
		startedAt: ago(1500),
		completedAt: ago(1200),
	});
	const records = await codexRecords(claude, home, now);
	// The process of the tests is too young to be the process of this job.
	records.jobs.push({
		id: "task-second",
		session: "mine",
		thread: "again",
		status: "running",
		review: false,
		pid: process.pid,
		start: now - 120000,
		cwd: "/work/other",
	});
	const a = codexActivity(records, [root], ["mine"], now);
	expect(names(a.groups)).toEqual([
		"[작업중] Codex · 플러그인 작업 second",
		"└ [작업중] Codex · new",
		"└ [상태 미확인] Codex · cut",
	]);
	expect(a).toMatchObject({ live: 3, unknown: 1 });
});

it.skipIf(!sqlite)("only estimates work when ps fails", async () => {
	db([
		{
			id: "quiet",
			cwd: "/work/other",
			seen: 300,
			lines: [event("task_started", 400), call(300)],
		},
		{ id: "fresh", cwd: "/work/other", lines: [event("task_started", 5)] },
	]);
	job("task-quiet0", { threadId: "quiet", pid: process.pid });
	job("task-fresh0", { threadId: "fresh", pid: process.pid });
	const states = async () => names((await read()).groups).sort();
	expect(await states()).toEqual([
		"[작업중] Codex · 플러그인 작업 fresh0",
		"[작업중] Codex · 플러그인 작업 quiet0",
	]);
	const bin = path.join(tmp, "bin");
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, "ps"), "#!/bin/sh\nexit 1\n", {
		mode: 0o755,
	});
	const old = process.env.PATH;
	process.env.PATH = bin + path.delimiter + old;
	try {
		expect(await states()).toEqual([
			"[작업중 추정] Codex · 플러그인 작업 quiet0",
			"[작업중] Codex · 플러그인 작업 fresh0",
		]);
	} finally {
		process.env.PATH = old;
	}
});

it.skipIf(!sqlite)("reads a database of an older Codex release", async () => {
	db([{ id: "aaaaaa", lines: [event("task_started", 5)] }]);
	const file = path.join(home, "shared db", "state_5.sqlite");
	const change = (sql: string) => execFileSync("sqlite3", [file, sql]);
	change(
		["agent_nickname", "model", "reasoning_effort", "agent_path", "originator"]
			.map((name) => `ALTER TABLE threads DROP COLUMN ${name};`)
			.join("") + "DROP TABLE thread_spawn_edges;",
	);
	const a = await read();
	expect(a.available).toBe(true);
	expect(names(a.groups)).toEqual(["[작업중] Codex · CLI 세션 aaaaaa"]);
	change("ALTER TABLE threads DROP COLUMN source;");
	expect((await read()).available).toBe(false);
});

it.skipIf(!sqlite)("reads the middle of a long turn", async () => {
	const other = (seconds: number, size = 90 * 1024) => ({
		...event("item_completed", seconds),
		text: "x".repeat(size),
	});
	const many = [other(8), other(7), other(6), other(5)];
	const item = (type: string, seconds: number) => ({
		timestamp: ago(seconds),
		type: "response_item",
		payload: { type, call_id: "s" },
	});
	db([
		{ id: "events", seen: 5, lines: [event("task_started", 60), ...many] },
		{
			id: "ended0",
			seen: 5,
			lines: [event("task_started", 60), ...many, event("task_complete", 5)],
		},
		// The whole log is known, and it has no turn.
		{ id: "noturn", seen: 5, lines: [other(5, 9)] },
		{
			id: "search",
			seen: 200,
			lines: [
				event("task_started", 700),
				item("tool_search_call", 600),
				item("tool_search_output", 599),
			],
		},
	]);
	expect(names((await read()).groups).sort()).toEqual([
		"[상태 미확인] Codex · CLI 세션 noturn",
		"[상태 미확인] Codex · CLI 세션 search",
		"[완료] Codex · CLI 세션 ended0",
		"[작업중] Codex · CLI 세션 events",
	]);
});

it.skipIf(!sqlite)("keeps the hook row of an agent without a row", async () => {
	const end = (seconds: number) => ({
		seen: seconds,
		lines: [event("task_complete", seconds)],
	});
	db([
		{ id: "top", lines: [event("task_started", 5)] },
		...[1, 2, 3, 4, 5, 6].map((n) => ({
			id: "kid" + n,
			parent: "top",
			...end(n * 10),
		})),
		{ id: "old", parent: "top", ...end(4000) },
		// Only the five latest ended threads have rows.
		...[1, 2, 3, 4, 5, 6].flatMap((n) => [
			{ id: "end" + n, ...end(n * 10) },
			{ id: "sub" + n, parent: "end" + n, ...end(n * 10) },
		]),
	]);
	const { observed, groups } = await read();
	expect(groups).toHaveLength(6);
	const seen = (parent: string, id: string) =>
		observed.has(agentId(parent, id));
	expect(["kid1", "kid5", "kid6", "old"].map((id) => seen("top", id))).toEqual([
		true,
		true,
		false,
		false,
	]);
	expect([seen("end5", "sub5"), seen("end6", "sub6")]).toEqual([true, false]);
});

it.skipIf(!sqlite)("tells a new turn from the rest of a cancel", async () => {
	const other = { cwd: "/work/other" };
	const first = [event("task_started", 790), event("turn_aborted", 601)];
	const next = [event("task_started", 590), call(585)];
	const old = [event("task_started", 3000), event("task_complete", 2900)];
	db([
		// The job was cancelled while its turn started. Nothing followed.
		{ id: "left", ...other, seen: 598, lines: [event("task_started", 599)] },
		{ id: "left2", ...other, seen: 585, lines: [...old, ...next] },
		// The user continued the thread at once, and a tool still runs.
		{ id: "again", ...other, seen: 585, lines: [...first, ...next] },
		// The earlier turn is not in the log, but this one goes on.
		{ id: "goes", ...other, seen: 5, lines: [...next, call(5)] },
	]);
	for (const id of ["left", "left2", "again", "goes"])
		job("task-" + id.padStart(6, "0"), {
			threadId: id,
			pid: null,
			status: "cancelled",
			startedAt: ago(800),
			completedAt: ago(600),
		});
	// The user continued a thread seconds ago.
	fs.writeFileSync(
		path.join(home, "fresh.jsonl"),
		JSON.stringify(event("task_started", 20)) + "\n",
	);
	const records = await codexRecords(claude, home, now);
	records.threads.push({
		...records.threads[0]!,
		id: "fresh",
		rollout: path.join(home, "fresh.jsonl"),
	});
	records.jobs.push({
		...records.jobs[0]!,
		id: "task-0fresh",
		thread: "fresh",
		start: now - 60000,
		end: now - 30000,
	});
	const a = codexActivity(records, [root], ["mine"], now);
	expect(names(a.groups).sort()).toEqual([
		"[작업중 추정] Codex · 플러그인 작업 0again",
		"[작업중] Codex · 플러그인 작업 00goes",
		"[작업중] Codex · 플러그인 작업 0fresh",
		"[중지] Codex · 플러그인 작업 00left",
		"[중지] Codex · 플러그인 작업 0left2",
	]);
});

it.skipIf(!sqlite)("hides a hook start with a recorded end", async () => {
	const project = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "app-")));
	vi.stubEnv("HOME", tmp);
	vi.stubEnv("ORCA_CLI_COMMAND", path.join(tmp, "missing"));
	vi.stubEnv("CODEX_HOME", home);
	try {
		const end = (seconds: number) => ({
			seen: seconds,
			lines: [event("task_complete", seconds)],
		});
		db([
			{ id: "top", cwd: project, lines: [event("task_started", 5)] },
			...[1, 2, 3, 4, 5, 6].map((n) => ({
				id: "kid" + n,
				parent: "top",
				...end(n * 10),
			})),
			{ id: "old", parent: "top", ...end(4000) },
			{ id: "both", parent: "top", ...end(4100) },
			{ id: "again", parent: "top", ...end(4200) },
			{ id: "nolog", parent: "top", seen: 5000 },
		]);
		const dir = folder(project);
		fs.mkdirSync(dir, { recursive: true });
		const hook = (id: string, started: number, ended?: number) => {
			const row = agentId("top", id);
			fs.writeFileSync(
				path.join(dir, row + ".json"),
				JSON.stringify({
					id: row,
					kind: "agent",
					label: "hook-" + id,
					started: now - started * 1000,
					...(ended === undefined ? {} : { ended: now - ended * 1000 }),
				}),
			);
		};
		hook("kid1", 100);
		hook("kid6", 100);
		hook("old", 4500);
		hook("both", 4500, 4100);
		// It started again after the end in the log.
		hook("again", 30);
		hook("nolog", 5500);
		hook("foreign", 5500);
		const { sub } = await snapshot(project, new Map());
		const rows = sub.flatMap((l) => l.match(/hook-\w+ · [^·]+(?= ·)/) ?? []);
		expect(rows.sort()).toEqual([
			"hook-again · 시작 관측",
			"hook-both · 응답 완료",
			"hook-foreign · 종료 미확인",
			"hook-nolog · 종료 미확인",
		]);
	} finally {
		vi.unstubAllEnvs();
	}
});

// Stands in for `ps`. The processes hold the logs open, as a running Codex does.
function processTable() {
	const registry = path.join(claude, "sessions");
	const bin = path.join(tmp, "bin");
	const base = 2 ** 29;
	const rows = new Map<number, string>();
	const children: ReturnType<typeof spawn>[] = [];
	fs.mkdirSync(registry);
	fs.mkdirSync(bin);
	const script = (body: string) =>
		fs.writeFileSync(path.join(bin, "ps"), "#!/bin/sh\n" + body + "\n", {
			mode: 0o755,
		});
	const add = (pid: number, parent: number, seconds: number, name: string) => {
		const [day, month, n, year, clock] = new Date(now - seconds * 1000)
			.toString()
			.split(" ") as [string, string, string, string, string];
		const date = [day, month, String(Number(n)).padStart(2), clock, year];
		rows.set(pid, [pid, parent, date.join(" "), name].join(" "));
		fs.writeFileSync(
			path.join(bin, "table"),
			[...rows.values(), ""].join("\n"),
		);
		script(`cat '${path.join(bin, "table")}'`);
	};
	vi.stubEnv("PATH", bin + path.delimiter + process.env.PATH);
	return {
		fail: () => script("exit 1"),
		// A Claude Code process, whose record can be from an earlier process.
		claude: (n: number, sessionId: string, recorded = 900) => {
			const pid = base + n;
			add(pid, 1, 900, "claude");
			fs.writeFileSync(
				path.join(registry, pid + ".json"),
				JSON.stringify({ pid, sessionId, startedAt: now - recorded * 1000 }),
			);
			return pid;
		},
		codex: (parent: number, ids: string[], seconds = 30) => {
			const files = ids.map((id) =>
				// A path is another open file, for example the output of `--json`.
				fs.openSync(path.isAbsolute(id) ? id : log(id), "a"),
			);
			const child = spawn("sleep", ["60"], { stdio: ["ignore", ...files] });
			for (const fd of files) fs.closeSync(fd);
			children.push(child);
			const shell = base + 100 + children.length;
			add(shell, parent, seconds, "/bin/zsh");
			add(child.pid!, shell, seconds, "/opt/my tools/codex");
			return {
				orphan: () => add(child.pid!, 1, seconds, "/opt/my tools/codex"),
				end: () => {
					child.kill();
					rows.delete(child.pid!);
					add(shell, parent, seconds, "/bin/zsh");
				},
			};
		},
		script,
		// A Codex of the user that already runs.
		adopt: (child: ReturnType<typeof spawn>, seconds: number) => {
			children.push(child);
			add(child.pid!, 1, seconds, "codex");
		},
		stop: () => {
			for (const child of children) child.kill();
			vi.unstubAllEnvs();
		},
	};
}
const direct = (seconds: number) => ({
	sessions: ["mine"],
	at: now - seconds * 1000,
	folder: "/work/other",
	ran: true,
});
const rowsWith = async (calls: ReturnType<typeof direct>[] = []) =>
	names(
		codexActivity(
			await codexRecords(claude, home, now),
			[root],
			["mine"],
			now,
			calls,
		).groups,
	).sort();
// `lsof` has a time limit, and a busy machine can exceed it.
const soon = (check: () => Promise<void>) =>
	vi.waitFor(check, { timeout: 20000, interval: 50 });
const elsewhere = { cwd: "/work/other", source: "exec" };
const working = () => [event("task_started", 30)];

it.skipIf(!sqlite || process.platform === "win32")(
	"shows codex exec of a project session in another folder",
	async () => {
		const lines = working();
		const ids = ["p-mine", "p-far", "p-user", "p-old", "p-job", "p-two"];
		db([
			...ids.map((id) => ({ id, ...elsewhere, created: 30, lines })),
			{ id: "p-two2", ...elsewhere, created: 30, lines },
			{ id: "p-kid", parent: "p-mine", name: "kid", lines },
			// It ended before the monitor started, and a call names it.
			{
				id: "p-done",
				...elsewhere,
				created: 300,
				lines: [event("task_started", 300), event("task_complete", 100)],
			},
		]);
		job("task-exec00", { threadId: "p-job", pid: process.pid });
		const table = processTable();
		try {
			const mine = table.claude(1, "mine");
			const far = table.claude(2, "far");
			// Its process ID now belongs to a later process.
			const old = table.claude(3, "mine", 9000);
			table.codex(far, ["p-far"]);
			table.codex(1, ["p-user"]);
			table.codex(old, ["p-old"]);
			table.codex(mine, ["p-job"]);
			// One process holds the logs of two threads.
			table.codex(mine, ["p-two", "p-two2"]);
			const calls = [direct(300)];
			const known = [
				"[완료] Codex · exec 실행 p-done",
				"[작업중] Codex · 플러그인 작업 exec00",
			];
			// Without the process table the other rows stay.
			table.fail();
			expect(await rowsWith(calls)).toEqual([...known].sort());
			const output = path.join(tmp, "events.jsonl");
			table.codex(mine, [output, "p-mine", "p-kid"]);
			const linked = [
				...known,
				"[작업중] Codex · exec 실행 p-mine",
				"└ [작업중] Codex · kid",
			].sort();
			await soon(async () => expect(await rowsWith(calls)).toEqual(linked));
			// The link stays when `ps` fails.
			table.fail();
			expect(await rowsWith(calls)).toEqual(linked);
		} finally {
			table.stop();
		}
	},
);

it.skipIf(!sqlite || process.platform === "win32")(
	"does not give a codex of another origin to a call",
	async () => {
		db([
			{ id: "o-user", ...elsewhere, created: 30, lines: working() },
			{ id: "o-kept", ...elsewhere, created: 60, lines: working() },
		]);
		const table = processTable();
		try {
			const mine = table.claude(1, "mine");
			// Both have a call that fits. One process is not from Claude Code.
			const calls = [direct(30), direct(60)];
			const kept = ["[작업중] Codex · exec 실행 o-kept"];
			table.codex(1, ["o-user"]);
			const own = table.codex(mine, ["o-kept"], 60);
			await soon(async () => expect(await rowsWith(calls)).toEqual(kept));
			// The parents end first, and then Codex.
			own.orphan();
			expect(await rowsWith(calls)).toEqual(kept);
			own.end();
			fs.appendFileSync(
				log("o-kept"),
				JSON.stringify(event("task_complete", 20)) + "\n",
			);
			const done = ["[완료] Codex · exec 실행 o-kept"];
			expect(await rowsWith(calls)).toEqual(done);
			// The user resumes the thread in a terminal.
			fs.appendFileSync(
				log("o-kept"),
				JSON.stringify(event("task_started", 5)) + "\n",
			);
			table.codex(1, ["o-kept"], 6);
			await soon(async () => expect(await rowsWith(calls)).toEqual([]));
		} finally {
			table.stop();
		}
	},
);

it.skipIf(!sqlite || process.platform === "win32")(
	"follows an older codex that took over a thread",
	async () => {
		db([{ id: "t-over", ...elsewhere, created: 60, lines: working() }]);
		const table = processTable();
		try {
			// The Codex of the user is older. It opens the thread after the first one.
			const ready = path.join(tmp, "ready");
			const user = spawn(
				"sh",
				[
					"-c",
					'while [ ! -e "$1" ]; do sleep 0.05; done; exec 4>>"$2"; : > "$1.open"; sleep 60 & wait',
					"sh",
					ready,
					log("t-over"),
				],
				{ stdio: "ignore" },
			);
			table.adopt(user, 500);
			const own = table.codex(table.claude(1, "mine"), ["t-over"], 60);
			const kept = ["[작업중] Codex · exec 실행 t-over"];
			await soon(async () => expect(await rowsWith()).toEqual(kept));
			own.end();
			expect(await rowsWith()).toEqual(kept);
			fs.writeFileSync(ready, "");
			await soon(async () => {
				expect(fs.existsSync(ready + ".open")).toBe(true);
			});
			fs.appendFileSync(
				log("t-over"),
				[event("task_complete", 20), event("task_started", 5)]
					.map((l) => JSON.stringify(l) + "\n")
					.join(""),
			);
			await soon(async () => expect(await rowsWith()).toEqual([]));
		} finally {
			table.stop();
		}
	},
);

it.skipIf(!sqlite || process.platform === "win32")(
	"runs ps only if there are recent threads",
	async () => {
		const table = processTable();
		try {
			const mark = path.join(tmp, "ran");
			table.script(`echo x >> '${mark}'`);
			await codexRecords(claude, path.join(tmp, "missing"), now);
			db([]);
			await codexRecords(claude, home, now);
			expect(fs.existsSync(mark)).toBe(false);
		} finally {
			table.stop();
		}
		fs.rmSync(path.join(home, "shared db", "state_5.sqlite"));
		db([{ id: "n-one", ...elsewhere, lines: working() }]);
		const again = path.join(tmp, "again");
		vi.stubEnv(
			"PATH",
			path.join(tmp, "bin") + path.delimiter + process.env.PATH,
		);
		try {
			table.script(`echo x >> '${again}'`);
			await codexRecords(claude, home, now);
			expect(fs.existsSync(again)).toBe(true);
		} finally {
			vi.unstubAllEnvs();
		}
	},
);

it.skipIf(!sqlite || process.platform === "win32")(
	"counts a thread with an unknown process as a rival",
	async () => {
		const ended = [event("task_started", 30), event("task_complete", 5)];
		db([
			{ id: "v-open", ...elsewhere, created: 30, lines: working() },
			{ id: "v-done", ...elsewhere, created: 30, lines: ended },
		]);
		const table = processTable();
		try {
			table.fail();
			// One call fits both threads, so it cannot decide.
			expect(await rowsWith([direct(30)])).toEqual([]);
			expect(await rowsWith([direct(30), direct(30)])).toEqual([
				"[완료] Codex · exec 실행 v-done",
			]);
		} finally {
			table.stop();
		}
	},
);

it.skipIf(!sqlite || process.platform === "win32")(
	"does not use a call while the process of a turn is not known",
	async () => {
		db([{ id: "f-open", ...elsewhere, created: 30, lines: working() }]);
		const table = processTable();
		try {
			table.fail();
			expect(await rowsWith([direct(30)])).toEqual([]);
			// No Codex process has the log open.
			table.claude(1, "mine");
			await soon(async () =>
				expect(await rowsWith([direct(30)])).toEqual([
					"[작업중] Codex · exec 실행 f-open",
				]),
			);
		} finally {
			table.stop();
		}
	},
);

it.skipIf(!sqlite || process.platform === "win32")(
	"shows a resumed thread before its new turn is in the log",
	async () => {
		db([
			{
				id: "r-again",
				...elsewhere,
				source: "cli",
				created: 9000,
				lines: [event("task_started", 8100), event("task_complete", 8000)],
			},
		]);
		const table = processTable();
		try {
			const run = table.codex(table.claude(1, "mine"), ["r-again"]);
			const row = "Codex · CLI 세션 -again";
			await soon(async () =>
				expect(await rowsWith()).toEqual(["[작업중] " + row]),
			);
			const { groups } = codexActivity(
				await codexRecords(claude, home, now),
				[root],
				["mine"],
				now,
			);
			expect(groups[0]!.lines[0]).toMatch(/진행 \(3[01]s\)/);
			fs.appendFileSync(
				log("r-again"),
				[event("task_started", 25), event("task_complete", 3)]
					.map((l) => JSON.stringify(l) + "\n")
					.join(""),
			);
			run.end();
			expect(await rowsWith()).toEqual(["[완료] " + row]);
		} finally {
			table.stop();
		}
	},
);

it.skipIf(!sqlite)(
	"does not trust calls when a part of the records is missing",
	async () => {
		const project = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "app-")));
		vi.stubEnv("ORCA_CLI_COMMAND", path.join(tmp, "missing"));
		vi.stubEnv("CODEX_HOME", home);
		try {
			db([
				{
					id: "s-done",
					...elsewhere,
					created: 60,
					lines: [event("task_started", 60), event("task_complete", 30)],
				},
			]);
			const none = { live: [], waiting: 0, unknown: 0, total: 0, ended: [] };
			const shown = async (partial: boolean) => {
				const usage = {
					partial,
					sessionIds: ["mine"],
					codexCalls: [direct(60)],
					sessions: none,
					agents: none,
					shells: none,
				} as unknown as ClaudeUsage;
				const { sub } = await snapshot(
					project,
					new Map(),
					undefined,
					undefined,
					async () => usage,
					claude,
				);
				return sub.some((l) => l.includes("s-done"));
			};
			expect(await shown(false)).toBe(true);
			expect(await shown(true)).toBe(false);
		} finally {
			vi.unstubAllEnvs();
		}
	},
);
