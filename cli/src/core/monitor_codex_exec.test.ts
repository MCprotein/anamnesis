import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { claudeUsage } from "./claude_usage.js";
import {
	type CodexCall,
	codexExecFolder,
	type ExecLink,
	execThreads,
} from "./monitor_codex_exec.js";

it("finds the folder of a direct codex exec call", () => {
	const of = (command: string) => codexExecFolder(command, "/work/app");
	for (const [command, folder] of [
		["codex exec 'do it'", "/work/app"],
		["cd /work/other && codex exec --json 'a'", "/work/other"],
		['cd "/work/my dir"; cd sub\ncodex exec x', "/work/my dir/sub"],
		["codex exec -m m -C ../other - < in.md", "/work/other"],
		['codex exec "a; b | c" --cd=/work/x > out 2>&1', "/work/x"],
		["codex -c a=b \\\n  --cd /work/x \\\n  exec y", "/work/x"],
		["A=1 /opt/bin/codex exec -C ~/x y", path.join(os.homedir(), "x")],
		["A='b c' nohup codex exec x &", "/work/app"],
		["timeout 60 codex exec x", "/work/app"],
		['codex exec -C /work/x "$(cat in.md)"', "/work/x"],
		["codex exec -C /work/x - <<'EOF'\ncd /b\nEOF", "/work/x"],
		["codex exec x # not -C /b", "/work/app"],
		["codex exec x -C /work/x # not -C /b", "/work/x"],
		// Words of the prompt are not options or commands.
		["codex exec 'use git -C /elsewhere log'", "/work/app"],
		["codex exec 'cd /b && codex exec -C /c'", "/work/app"],
	] as const)
		expect([command, of(command)]).toEqual([command, folder]);
	for (const command of [
		// Codex does not run.
		'git commit -m "fix codex exec row"',
		"grep -rn 'codex exec ' docs",
		"rg codex exec .",
		"echo codex exec x",
		"# codex exec x\nls",
		"pgrep -f 'codex exec '",
		"which codex && man codex exec ",
		"cat > a.md <<'EOF'\ncodex exec -C /work/z hi\nEOF",
		"codex --version; foo exec",
		"codex review exec",
		"codex exec --help",
		"bash run-codex.sh exec",
		// The thread is older than the call.
		"codex exec resume abc hi",
		// The folder is not certain.
		'cd "$DIR" && codex exec x',
		"cd - && codex exec x",
		"cd /a || codex exec x",
		'codex exec -C "$DIR" x',
		"codex exec -C /a -C /b x",
		'codex exec "$(cat in.md)" -C /work/x',
		"codex exec - < in.md -C /work/x",
		"(cd /a && ls); codex exec x",
		'echo "go cd /b now"; codex exec x',
	])
		expect([command, of(command)]).toEqual([command, undefined]);
	expect(codexExecFolder(undefined, "/work/app")).toBeUndefined();
	// A long command must not slow the monitor.
	const start = Date.now();
	of("cd /a; codex exec x\n".repeat(50000));
	of("cd /a; ".repeat(50000) + "codex exec x");
	of("codex exec " + "a ".repeat(500000));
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
		folder: "/work/x",
		ran: true,
		...data,
	});
	const run = (
		threads: ReturnType<typeof thread>[],
		calls: CodexCall[],
		links: [string, string][] = [],
	) =>
		[
			...execThreads(
				threads,
				new Map(
					links.map(([id, session]): [string, ExecLink] => [
						id,
						{ session, start: at, running: true },
					]),
				),
				calls,
				["mine"],
			),
		].sort();
	expect(run([thread("a")], [call("mine")])).toEqual(["a"]);
	// The times or the folders differ.
	expect(run([thread("a", 6)], [call("mine")])).toEqual([]);
	expect(run([thread("a", -1)], [call("mine")])).toEqual([]);
	expect(run([thread("a", 0, "/work/y")], [call("mine")])).toEqual([]);
	// Another session can be the one that started it.
	expect(run([thread("a")], [call("other")])).toEqual([]);
	expect(run([thread("a")], [call("mine"), call("other")])).toEqual([]);
	expect(
		run([thread("a")], [call("mine"), call("other", { ran: false })]),
	).toEqual([]);
	expect(
		run([thread("a")], [call("mine", { sessions: ["mine", "other"] })]),
	).toEqual([]);
	// The call has no result, for example because it waits for a permission.
	expect(run([thread("a")], [call("mine", { ran: false })])).toEqual([]);
	// One call cannot explain two threads, unless a process link explains one.
	const two = [thread("a"), thread("b", 1)];
	expect(run(two, [call("mine")])).toEqual([]);
	expect(run(two, [call("mine")], [["b", "other"]])).toEqual(["a"]);
	expect(run(two, [call("mine")], [["b", "mine"]])).toEqual(["b"]);
	expect(run(two, [call("mine"), call("mine")])).toEqual(["a", "b"]);
	// A process link is stronger than a call.
	expect(run([thread("a")], [call("mine")], [["a", "other"]])).toEqual([]);
	expect(run([thread("a")], [], [["a", "mine"]])).toEqual(["a"]);
	// Its process is not from Claude Code.
	expect(run([thread("a")], [call("mine")], [["a", ""]])).toEqual([]);
	expect(run(two, [call("mine")], [["b", ""]])).toEqual([]);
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
		const result = (id: string, content: unknown, is_error?: boolean) =>
			JSON.stringify({
				type: "user",
				timestamp: new Date(now - 50000).toISOString(),
				message: {
					content: [
						{ type: "tool_result", tool_use_id: id, content, is_error },
					],
				},
			}) + "\n";
		const run = "codex exec -C /work/z 'SECRET'";
		fs.writeFileSync(
			path.join(dir, "s3.jsonl"),
			["ok", "failed", "refused", "waits"].map((id) => line(id, run)).join("") +
				result("ok", "SECRET") +
				result(
					"failed",
					[{ type: "text", text: "Exit code 1\nSECRET" }],
					true,
				) +
				result("refused", "The user doesn't want to proceed", true),
		);
		const { codexCalls } = await claudeUsage(home)(["/work/app"], now);
		const calls = codexCalls!.map((c) => ({
			...c,
			sessions: [...c.sessions].sort(),
		}));
		expect(
			calls.filter((c) => c.sessions[0] === "s3").map((c) => c.ran),
		).toEqual([true, true, false]);
		expect(JSON.stringify(calls)).not.toContain("SECRET");
		expect(calls).toHaveLength(5);
		expect(calls).toContainEqual({
			sessions: ["s1", "s2"],
			at: now - 60000,
			folder: "/work/x",
			ran: false,
		});
		expect(calls).toContainEqual({
			sessions: ["s1"],
			at: now - 60000,
			folder: "/work/y",
			ran: false,
		});
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});
