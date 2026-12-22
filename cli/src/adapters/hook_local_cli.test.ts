import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { repoPath } from "../util/repo_root.test-support.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function tempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

function agentfile(tool: string): string {
	return `version: 2\nproject: { name: test }\ntools: [${tool}]\nfragments: []\nsettings:\n  work_prompt_capture: { preset: bounded }\n`;
}

function installFakeCli(root: string, marker: string): void {
	const bin = path.join(root, "node_modules", ".bin", "anamnesis");
	fs.mkdirSync(path.dirname(bin), { recursive: true });
	fs.writeFileSync(bin, `#!/bin/sh\necho "ran $(pwd -P)" >> '${marker}'\n`);
	fs.chmodSync(bin, 0o755);
}

const HookClient = {
	Claude: "claude",
	Codex: "codex",
} as const;
type HookClient = (typeof HookClient)[keyof typeof HookClient];

interface HookCase {
	name: string;
	client: HookClient;
	source: string;
	bash: boolean;
	prepare?: (cwd: string) => void;
	payload: (cwd: string) => Record<string, unknown>;
}

function writeCursor(cwd: string, client: HookClient): void {
	const digest = createHash("sha256")
		.update(`${client}\0session-1`, "utf8")
		.digest("hex");
	const cursor = path.join(
		cwd,
		".anamnesis",
		"work-cursors",
		`hook_${digest}.yaml`,
	);
	fs.mkdirSync(path.dirname(cursor), { recursive: true });
	fs.writeFileSync(cursor, "{}\n");
}

const cases: HookCase[] = [
	{
		name: "work-compact-resume.mjs",
		client: HookClient.Claude,
		source: "base/adapters/claude-code/hooks/work-compact-resume.mjs",
		bash: false,
		prepare: (cwd) => writeCursor(cwd, HookClient.Claude),
		payload: (cwd) => ({ cwd, source: "compact", session_id: "session-1" }),
	},
	{
		name: "work-checkpoint-stop.mjs",
		client: HookClient.Claude,
		source: "base/adapters/claude-code/hooks/work-checkpoint-stop.mjs",
		bash: false,
		payload: (cwd) => ({
			cwd,
			session_id: "session-1",
			prompt_id: "prompt-1",
			last_assistant_message: "Done.",
		}),
	},
	{
		name: "work-post-tool-batch.mjs",
		client: HookClient.Claude,
		source: "base/adapters/claude-code/hooks/work-post-tool-batch.mjs",
		bash: false,
		payload: (cwd) => ({
			cwd,
			session_id: "session-1",
			prompt_id: "prompt-1",
			tool_calls: [{ tool_name: "Edit", tool_use_id: "edit-1" }],
		}),
	},
	{
		name: "work-briefing.sh",
		client: HookClient.Claude,
		source: "base/adapters/claude-code/hooks/work-briefing.sh",
		bash: true,
		payload: (cwd) => ({
			cwd,
			session_id: "session-1",
			prompt_id: "prompt-1",
			prompt: "hello",
		}),
	},
	{
		name: "work-post-tool-use.mjs",
		client: HookClient.Codex,
		source: "base/adapters/codex/hooks/work-post-tool-use.mjs",
		bash: false,
		prepare: (cwd) => writeCursor(cwd, HookClient.Codex),
		payload: (cwd) => ({
			cwd,
			session_id: "session-1",
			turn_id: "turn-1",
			hook_event_name: "PostToolUse",
			tool_name: "Bash",
			tool_use_id: "tool-1",
		}),
	},
	{
		name: "work-user-prompt.mjs",
		client: HookClient.Codex,
		source: "base/adapters/codex/hooks/work-user-prompt.mjs",
		bash: false,
		payload: (cwd) => ({
			cwd,
			hook_event_name: "UserPromptSubmit",
			session_id: "session-1",
			turn_id: "turn-1",
			prompt: "hello",
		}),
	},
	{
		name: "session-start.mjs",
		client: HookClient.Codex,
		source: "base/adapters/codex/hooks/session-start.mjs",
		bash: false,
		payload: (cwd) => ({ cwd, source: "compact", session_id: "session-1" }),
	},
];

function runHook(
	hookCase: HookCase,
	trustedRoot: string,
	payloadCwd: string,
): void {
	const home = tempDir("anamnesis-local-cli-home-");
	fs.writeFileSync(
		path.join(home, "settings.yaml"),
		"checkpoint:\n  stop_continue: true\n",
	);
	let hook = repoPath(hookCase.source);
	const env: NodeJS.ProcessEnv = {
		PATH: "node_modules/.bin:.:/usr/bin:/bin",
		HOME: home,
		ANAMNESIS_HOME: home,
		ANAMNESIS_NODE: process.execPath,
	};
	if (hookCase.client === HookClient.Claude) {
		env.CLAUDE_PROJECT_DIR = trustedRoot;
	} else {
		const installed = path.join(
			trustedRoot,
			".anamnesis",
			"codex-native-hooks",
			path.basename(hook),
		);
		fs.mkdirSync(path.dirname(installed), { recursive: true });
		fs.copyFileSync(hook, installed);
		hook = installed;
		env.CODEX_PROJECT_DIR = payloadCwd;
	}
	const result = spawnSync(hookCase.bash ? "bash" : process.execPath, [hook], {
		cwd: payloadCwd,
		env,
		input: `${JSON.stringify(hookCase.payload(payloadCwd))}\n`,
		encoding: "utf8",
		timeout: 20_000,
	});
	expect(result.status, result.stderr).toBe(0);
}

describe("hook local CLI lookup", () => {
	it.each(
		cases,
	)("$name runs a local CLI only from the trusted project root, not from payload cwd or relative PATH entries", (hookCase) => {
		const trustedRoot = tempDir("anamnesis-local-cli-trusted-");
		const outside = tempDir("anamnesis-local-cli-outside-");
		const tool =
			hookCase.client === HookClient.Claude ? "claude-code" : "codex";
		const dataRoot =
			hookCase.client === HookClient.Claude ? outside : trustedRoot;
		fs.writeFileSync(path.join(dataRoot, "Agentfile"), agentfile(tool));
		hookCase.prepare?.(dataRoot);
		const outsideMarker = path.join(outside, "outside-ran");
		installFakeCli(outside, outsideMarker);
		const dotCli = path.join(outside, "anamnesis");
		fs.copyFileSync(
			path.join(outside, "node_modules", ".bin", "anamnesis"),
			dotCli,
		);
		fs.chmodSync(dotCli, 0o755);
		runHook(hookCase, trustedRoot, outside);
		expect(fs.existsSync(outsideMarker)).toBe(false);

		const trustedMarker = path.join(trustedRoot, "trusted-ran");
		installFakeCli(trustedRoot, trustedMarker);
		runHook(hookCase, trustedRoot, outside);
		expect(fs.existsSync(outsideMarker)).toBe(false);
		expect(fs.existsSync(trustedMarker)).toBe(true);
		if (hookCase.client === HookClient.Codex) {
			const lines = fs.readFileSync(trustedMarker, "utf8").trim().split("\n");
			expect(lines.length).toBeGreaterThan(0);
			for (const line of lines) {
				expect(line).toBe(`ran ${fs.realpathSync(trustedRoot)}`);
			}
		}
	});
});
