import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { claudeUsage } from "./claude_usage.js";
import {
	type CodexCall,
	codexExecFolders,
	execThreads,
} from "./monitor_codex_exec.js";

it("finds the folder of a direct codex exec call", () => {
	const of = (command: string) => codexExecFolders(command, "/work/app");
	expect(of("codex exec 'do it'")).toEqual(["/work/app"]);
	expect(of("cd /work/other && codex exec --json 'a'")).toEqual([
		"/work/other",
	]);
	expect(of('cd "/work/my dir"; cd sub && codex exec x')).toEqual([
		"/work/my dir/sub",
	]);
	expect(of("codex exec -m m -C ../other - < in.md")).toEqual(["/work/other"]);
	expect(of('codex exec "a; b | c" --cd=/work/x > out 2>&1')).toEqual([
		"/work/x",
	]);
	expect(of("codex -c a=b \\\n  --cd /work/x \\\n  exec y")).toEqual([
		"/work/x",
	]);
	expect(of("A=1 /opt/bin/codex exec -C ~/x y")).toEqual([
		path.join(os.homedir(), "x"),
	]);
	expect(of("codex exec -C /a x & codex exec -C /b y & wait")).toEqual([
		"/a",
		"/b",
	]);
	expect(of("A='b c' nohup codex exec x &")).toEqual(["/work/app"]);
	expect(of("timeout 60 codex exec x")).toEqual(["/work/app"]);
	expect(of('bash -lc "codex exec x"')).toEqual(["/work/app"]);
	// The folder is not known, or this is another command.
	expect(of('grep -rn "codex exec" docs')).toEqual([]);
	expect(of("rg codex exec")).toEqual([]);
	expect(of('cd "$DIR" && codex exec x')).toEqual([]);
	expect(of("bash run-codex.sh exec")).toEqual([]);
	expect(of("codex --version; foo exec")).toEqual([]);
	expect(of("git -C /work/other log codex")).toEqual([]);
	expect(codexExecFolders(undefined, "/work/app")).toEqual([]);
	// A long prompt must not slow the monitor.
	const start = Date.now();
	of("codex exec '" + "codex a ".repeat(50000) + "'");
	expect(Date.now() - start).toBeLessThan(2000);
});

it("links a thread to a call only without a doubt", () => {
	const at = 1_800_000_000_000;
	const thread = (id: string, seconds = 0, cwd = "/work/x") => ({
		id,
		cwd,
		created: at / 1000 + seconds,
		rollout: id + ".jsonl",
	});
	const call = (session: string, data: Partial<CodexCall> = {}) => ({
		sessions: [session],
		at,
		folders: ["/work/x"],
		...data,
	});
	const run = (
		threads: ReturnType<typeof thread>[],
		calls: CodexCall[],
		links: [string, string][] = [],
	) => [...execThreads(threads, new Map(links), calls, ["mine"])].sort();
	expect(run([thread("a")], [call("mine")])).toEqual(["a"]);
	// The times or the folders differ.
	expect(run([thread("a", 6)], [call("mine")])).toEqual([]);
	expect(run([thread("a", -1)], [call("mine")])).toEqual([]);
	expect(run([thread("a", 0, "/work/y")], [call("mine")])).toEqual([]);
	// Another session can be the one that started it.
	expect(run([thread("a")], [call("other")])).toEqual([]);
	expect(run([thread("a")], [call("mine"), call("other")])).toEqual([]);
	expect(
		run([thread("a")], [call("mine", { sessions: ["mine", "other"] })]),
	).toEqual([]);
	// One call cannot explain two threads, unless a process link explains one.
	const two = [thread("a"), thread("b", 1)];
	expect(run(two, [call("mine")])).toEqual([]);
	expect(run(two, [call("mine")], [["b", "other"]])).toEqual(["a"]);
	expect(run(two, [call("mine")], [["b", "mine"]])).toEqual(["b"]);
	expect(run(two, [call("mine"), call("mine")])).toEqual(["a", "b"]);
	// A process link is stronger than a call.
	expect(run([thread("a")], [call("mine")], [["a", "other"]])).toEqual([]);
	expect(run([thread("a")], [], [["a", "mine"]])).toEqual(["a"]);
	// The user started it in a terminal.
	expect(run([thread("a")], [call("mine")], [["a", ""]])).toEqual([]);
});

it("keeps the folder of a codex exec call but not its command", async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-calls-"));
	const now = Date.now();
	try {
		const line = (id: string, command: string) =>
			JSON.stringify({
				type: "assistant",
				cwd: "/work/app",
				timestamp: new Date(now - 60000).toISOString(),
				message: {
					content: [{ type: "tool_use", id, name: "Bash", input: { command } }],
				},
			}) + "\n";
		const dir = path.join(home, "projects", "-work-app");
		fs.mkdirSync(path.join(dir, "s1", "subagents"), { recursive: true });
		const own = line("c1", "codex exec -C /work/x 'SECRET'");
		fs.writeFileSync(path.join(dir, "s1.jsonl"), own + line("c2", "ls"));
		// A fork copies the lines of its session.
		fs.writeFileSync(path.join(dir, "s2.jsonl"), own);
		fs.writeFileSync(
			path.join(dir, "s1", "subagents", "agent-a.jsonl"),
			line("c3", "cd /work/y && codex exec 'SECRET'"),
		);
		const { codexCalls } = await claudeUsage(home)(["/work/app"], now);
		const calls = codexCalls!.map((c) => ({
			...c,
			sessions: [...c.sessions].sort(),
		}));
		expect(calls).toHaveLength(2);
		expect(calls).toContainEqual({
			sessions: ["s1", "s2"],
			at: now - 60000,
			folders: ["/work/x"],
		});
		expect(calls).toContainEqual({
			sessions: ["s1"],
			at: now - 60000,
			folders: ["/work/y"],
		});
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});
