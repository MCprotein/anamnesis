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
	attachment: { type: "queued_command", commandMode: "task-notification", prompt },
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
	expect(agents.ended[0]).toMatch(/Claude reviewer · 종료 · aaaaaa$/);
	expect(agents.running.join()).toContain("Claude resumed · 작업 중 추정 · bbbbbb");
	expect(agents.running.join()).toContain("Claude mate");
	expect(agents.running).toHaveLength(2);
	expect(agents.unknown).toHaveLength(2);
	expect(agents.unknown.join()).toContain("Claude agent · 종료 미확인 · dddddd");
	expect(JSON.stringify(agents)).not.toContain("SECRET");
	const elsewhere = await claudeUsage(home)(["/work/none"], now);
	expect(elsewhere.agents.unknown).toHaveLength(0);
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
	expect(shells.ended.map((r) => r.slice(-6))).toEqual([
		"ffffff",
		"eeeeee",
		"aaaaaa",
	]);
	expect(shells.unknown.map((r) => r.slice(-6)).sort()).toEqual([
		"bbbbbb",
		"cccccc",
	]);
	expect(shells.running.map((r) => r.slice(-6))).toEqual(["dddddd"]);
});

it("does not show a teammate name that is stored as the agent type", async () => {
	const meta = (id: string, value: object) => {
		put(`s1/subagents/agent-${id}.jsonl`, [reply(id, 1, 1)]);
		put(`s1/subagents/agent-${id}.meta.json`, JSON.stringify(value));
	};
	meta("aaaaaa", { agentType: "SECRET", name: "SECRET" });
	meta("bbbbbb", {
		agentType: "SECRET",
		name: "SECRET",
		spawnedAgentType: "general-purpose",
	});
	meta("cccccc", {
		agentType: "SECRET",
		name: "SECRET",
		spawnedAgentType: "SECRET",
	});
	meta("dddddd", {});
	meta("eeeeee", { name: "SECRET" });
	meta("ffffff", { agentType: ["SECRET"], name: "SECRET" });
	const { agents } = await claudeUsage(home)([root], now);
	const text = agents.running.join();
	expect(agents.running).toHaveLength(6);
	expect(text).toContain("Claude teammate · 작업 중 추정 · aaaaaa");
	expect(text).toContain("Claude general-purpose · 작업 중 추정 · bbbbbb");
	for (const id of ["cccccc", "dddddd", "eeeeee", "ffffff"])
		expect(text).toContain("Claude agent · 작업 중 추정 · " + id);
	expect(text).not.toContain("SECRET");
});

it("ends a shell when the completion is read before the start", async () => {
	put("s1/subagents/agent-a.jsonl", [
		queued(notice("shell-aaaaaa", "<status>completed</status>\n"), 5),
	]);
	const read = claudeUsage(home);
	await read([root], now);
	put("s2/subagents/agent-b.jsonl", [shellStart("shell-aaaaaa", 10)]);
	const { shells } = await read([root], now);
	expect(shells.unknown).toHaveLength(0);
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
