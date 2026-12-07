import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { benchmarkAgentExec } from "./benchmark_agent_exec.js";
import { BenchmarkAgent, parseBenchmarkAgent } from "./benchmark_agent.js";
import {
	buildClaudeExecArgs,
	ClaudeToolProfile,
	claudeExecEnv,
	runClaudeExecAsync,
	runClaudeExecSync,
} from "./benchmark_claude_exec.js";
import { claudeWorkAgentRunner } from "./benchmark_claude_runners.js";

const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require("node:fs");
const mode = fs.existsSync("fake-mode") ? fs.readFileSync("fake-mode", "utf8").trim() : "ok";
let prompt = "";
process.stdin.on("data", (chunk) => { prompt += chunk; });
process.stdin.on("end", () => {
	fs.writeFileSync("fake-call.json", JSON.stringify({ argv: process.argv.slice(2), env: process.env, prompt }));
	if (mode === "hang") { setInterval(() => {}, 1000); return; }
	if (mode === "fail") { process.stderr.write("boom"); process.exit(2); }
	if (mode === "leak") { process.stderr.write("token " + process.env.CLAUDE_CODE_OAUTH_TOKEN); }
	const model = process.argv[process.argv.indexOf("--model") + 1];
	const started = mode === "mismatch" ? "claude-other" : model;
	const lines = [
		mode === "no-init" ? { type: "system", subtype: "status" } : { type: "system", subtype: "init", session_id: "s", model: started, tools: ["Bash"], mcp_servers: [], plugins: [], permissionMode: "dontAsk", claude_code_version: "0.0.0" },
		{ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "cat CONTEXT.md" } }] } },
		{ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: mode === "leak" ? "TOKEN=" + process.env.CLAUDE_CODE_OAUTH_TOKEN : "ctx" }] } },
		{ type: "result", subtype: "success", is_error: false, num_turns: 2, duration_ms: 5, structured_output: { ttl: 45 }, usage: { input_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 4, output_tokens: 5 }, modelUsage: {}, total_cost_usd: 0.01, permission_denials: [] },
	];
	process.stdout.write(lines.map((line) => JSON.stringify(line)).join("\\n") + "\\n");
});
`;

let tempDir: string;
let fakeBin: string;
let schemaPath: string;

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-claude-exec-"));
	fakeBin = path.join(tempDir, "fake-claude.cjs");
	fs.writeFileSync(fakeBin, FAKE_CLAUDE, { mode: 0o755 });
	schemaPath = path.join(tempDir, "schema.json");
	fs.writeFileSync(
		schemaPath,
		JSON.stringify({
			$schema: "https://json-schema.org/draft/2020-12/schema",
			type: "object",
			required: ["ttl"],
		}),
	);
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
});

function call(): { argv: string[]; env: Record<string, string>; prompt: string } {
	return JSON.parse(fs.readFileSync(path.join(tempDir, "fake-call.json"), "utf8"));
}

describe("parseBenchmarkAgent", () => {
	it("defaults to codex and rejects unknown agents", () => {
		expect(parseBenchmarkAgent(undefined)).toBe(BenchmarkAgent.Codex);
		expect(parseBenchmarkAgent("claude")).toBe(BenchmarkAgent.Claude);
		expect(() => parseBenchmarkAgent("cursor")).toThrow(/--agent/u);
	});
});

describe("Claude exec arguments and environment", () => {
	it("isolates settings, tools, and schema", () => {
		const args = buildClaudeExecArgs({
			cwd: tempDir,
			model: "claude-x",
			prompt: "p",
			outputSchemaPath: schemaPath,
			effort: "high",
			toolProfile: ClaudeToolProfile.WorkspaceWrite,
		});
		expect(args).toEqual([
			"-p",
			"--model",
			"claude-x",
			"--output-format",
			"stream-json",
			"--verbose",
			"--no-session-persistence",
			"--strict-mcp-config",
			"--setting-sources",
			"project",
			"--disable-slash-commands",
			"--permission-mode",
			"dontAsk",
			"--tools",
			"Bash,Read,Glob,Grep,Edit,Write",
			"--allowedTools",
			"Bash,Read,Glob,Grep,Edit,Write",
			"--json-schema",
			'{"type":"object","required":["ttl"]}',
			"--effort",
			"high",
		]);
		const readOnly = buildClaudeExecArgs({
			cwd: tempDir,
			model: "claude-x",
			prompt: "p",
			toolProfile: ClaudeToolProfile.ReadOnly,
		});
		expect(readOnly).toContain("Bash,Read,Glob,Grep");
		expect(readOnly).not.toContain("--effort");
		expect(readOnly).not.toContain("--json-schema");
		expect(() =>
			buildClaudeExecArgs({
				cwd: tempDir,
				model: "claude-x",
				prompt: "p",
				effort: "extreme",
				toolProfile: ClaudeToolProfile.ReadOnly,
			}),
		).toThrow(/unsupported Claude effort/u);
	});

	it("uses one auth path and an isolated config dir when given a token", () => {
		const env = claudeExecEnv(
			{ CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k", CLAUDE_CONFIG_DIR: "/user" },
			{},
			"/isolated",
		);
		expect(env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(env.CLAUDE_CONFIG_DIR).toBe("/isolated");
	});

	it("passes only allowlisted variables and drops parent session state", () => {
		const env = claudeExecEnv(
			{
				PATH: "/bin",
				HOME: "/home/u",
				CLAUDE_CONFIG_DIR: "/cfg",
				CLAUDECODE: "1",
				CLAUDE_CODE_SESSION_ID: "parent",
				OPENAI_API_KEY: "secret",
			},
			{ ANAMNESIS_HOME: "/state" },
		);
		expect(env).toEqual({
			PATH: "/bin",
			HOME: "/home/u",
			CLAUDE_CONFIG_DIR: "/cfg",
			CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			DISABLE_AUTOUPDATER: "1",
			ANAMNESIS_HOME: "/state",
		});
	});
});

describe.skipIf(process.platform === "win32")("Claude exec process", () => {
	it("runs synchronously and returns Codex-compatible JSONL", () => {
		const response = runClaudeExecSync({
			cwd: tempDir,
			model: "claude-x",
			prompt: "hello",
			outputSchemaPath: schemaPath,
			toolProfile: ClaudeToolProfile.ReadOnly,
			claudeBin: fakeBin,
			parentEnv: {
				PATH: process.env.PATH,
				CLAUDECODE: "1",
				CLAUDE_CODE_OAUTH_TOKEN: "token",
			},
			rawStreamPath: path.join(tempDir, "raw.jsonl"),
		});
		expect(response.status).toBe(0);
		expect(response.claude.ok).toBe(true);
		expect(response.stdout).toContain('"type":"turn.completed"');
		expect(fs.readFileSync(path.join(tempDir, "raw.jsonl"), "utf8")).toContain(
			'"type":"result"',
		);
		const recorded = call();
		expect(recorded.prompt).toBe("hello");
		expect(recorded.env.CLAUDECODE).toBeUndefined();
		expect(recorded.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
		expect(recorded.env.CLAUDE_CONFIG_DIR).toContain("anamnesis-claude-config-");
		expect(fs.existsSync(recorded.env.CLAUDE_CONFIG_DIR ?? "")).toBe(false);
	});

	it("fails a Work runner call that never reports init", () => {
		fs.writeFileSync(path.join(tempDir, "fake-mode"), "no-init");
		const response = claudeWorkAgentRunner({ claudeBin: fakeBin })({
			cwd: tempDir,
			model: "claude-x",
			prompt: "p",
			outputSchemaPath: schemaPath,
		});
		expect(response.status).toBeNull();
		expect(response.stderr).toContain("claude-init-missing");
		expect(response.claude).toMatchObject({ ok: false, error: "claude-init-missing" });
	});

	it("marks a model mismatch as a failed Work runner call", () => {
		fs.writeFileSync(path.join(tempDir, "fake-mode"), "mismatch");
		const runner = claudeWorkAgentRunner({ claudeBin: fakeBin });
		const response = runner({
			cwd: tempDir,
			model: "claude-x",
			prompt: "p",
			outputSchemaPath: schemaPath,
		});
		expect(response.status).toBeNull();
		expect(response.stderr).toContain("claude-model-mismatch");
	});

	it("kills the process group on timeout", async () => {
		fs.writeFileSync(path.join(tempDir, "fake-mode"), "hang");
		const response = await runClaudeExecAsync({
			cwd: tempDir,
			model: "claude-x",
			prompt: "p",
			toolProfile: ClaudeToolProfile.ReadOnly,
			claudeBin: fakeBin,
			timeoutMs: 300,
		});
		expect(response.timedOut).toBe(true);
		expect(response.status).toBeNull();
		expect(response.claude.error).toBe("claude-result-missing");
	});

	it("reports a nonzero exit through agent-exec with a summary file", async () => {
		fs.writeFileSync(path.join(tempDir, "fake-mode"), "fail");
		const summaryFile = path.join(tempDir, "summary.json");
		const result = await benchmarkAgentExec({
			agent: "claude",
			model: "claude-x",
			cwd: tempDir,
			tools: "workspace-write",
			summaryFile,
			prompt: "p",
			claudeBin: fakeBin,
		});
		expect(result.exitCode).toBe(2);
		expect(result.stderr).toBe("boom");
		expect(JSON.parse(fs.readFileSync(summaryFile, "utf8"))).toMatchObject({
			requested_model: "claude-x",
			status: 2,
			claude: { ok: false, stderr_tail: "boom" },
		});
		expect(call().argv).toContain("Bash,Read,Glob,Grep,Edit,Write");
	});

	it("stops the process group when the caller aborts", async () => {
		fs.writeFileSync(path.join(tempDir, "fake-mode"), "hang");
		const controller = new AbortController();
		const pending = runClaudeExecAsync({
			cwd: tempDir,
			model: "claude-x",
			prompt: "p",
			toolProfile: ClaudeToolProfile.ReadOnly,
			claudeBin: fakeBin,
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(), 200);
		const response = await pending;
		expect(response.timedOut).toBe(false);
		expect(response.claude.ok).toBe(false);
	});

	it("redacts auth secrets from the raw stream and stderr", () => {
		fs.writeFileSync(path.join(tempDir, "fake-mode"), "leak");
		const response = runClaudeExecSync({
			cwd: tempDir,
			model: "claude-x",
			prompt: "p",
			toolProfile: ClaudeToolProfile.ReadOnly,
			claudeBin: fakeBin,
			parentEnv: { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: "secret-token-value" },
			rawStreamPath: path.join(tempDir, "raw.jsonl"),
		});
		const raw = fs.readFileSync(path.join(tempDir, "raw.jsonl"), "utf8");
		expect(raw).not.toContain("secret-token-value");
		expect(raw).toContain("[redacted]");
		expect(response.stdout).not.toContain("secret-token-value");
		expect(response.stderr).not.toContain("secret-token-value");
	});

	it("does not leave a config dir behind when arguments are invalid", () => {
		const isolatedTmp = fs.mkdtempSync(path.join(tempDir, "tmp-"));
		const previousTmp = process.env.TMPDIR;
		process.env.TMPDIR = isolatedTmp;
		try {
			expect(() =>
				runClaudeExecSync({
					cwd: tempDir,
					model: "claude-x",
					prompt: "p",
					effort: "extreme",
					toolProfile: ClaudeToolProfile.ReadOnly,
					claudeBin: fakeBin,
					parentEnv: { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: "token-value-1" },
				}),
			).toThrow(/unsupported Claude effort/u);
			expect(os.tmpdir()).toBe(isolatedTmp);
		} finally {
			if (previousTmp === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previousTmp;
		}
		expect(fs.readdirSync(isolatedTmp)).toEqual([]);
	});

	it("rejects codex and unknown tool profiles in agent-exec", async () => {
		await expect(
			benchmarkAgentExec({ agent: "codex", model: "m", cwd: tempDir, prompt: "" }),
		).rejects.toThrow(/only --agent=claude/u);
		await expect(
			benchmarkAgentExec({
				agent: "claude",
				model: "m",
				cwd: tempDir,
				tools: "all",
				prompt: "",
			}),
		).rejects.toThrow(/--tools/u);
	});
});
