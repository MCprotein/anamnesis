import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	globalHookScriptPath,
	installCheckpointGlobal,
} from "./checkpoint_global.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

interface ScriptFixture {
	base: string;
	project: string;
	marker: string;
	env: NodeJS.ProcessEnv;
}

function fixture(settingsYaml: string | null): ScriptFixture {
	const base = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-cp-script-")),
	);
	roots.push(base);
	const anamnesisHome = path.join(base, "home", ".anamnesis");
	const config = path.join(base, "home", ".claude");
	const project = path.join(base, "work", "plain-folder");
	fs.mkdirSync(config, { recursive: true });
	fs.mkdirSync(project, { recursive: true });
	if (settingsYaml !== null) {
		fs.mkdirSync(anamnesisHome, { recursive: true });
		fs.writeFileSync(path.join(anamnesisHome, "settings.yaml"), settingsYaml);
	}
	const marker = path.join(base, "cli-calls.txt");
	const fakeCli = path.join(base, "fake-anamnesis");
	fs.writeFileSync(
		fakeCli,
		'#!/bin/sh\ncat > /dev/null\necho "$@" >> "$ANAMNESIS_TEST_MARKER"\necho HOLD\n',
		{ mode: 0o755 },
	);
	const env: NodeJS.ProcessEnv = {
		PATH: "/usr/bin:/bin",
		HOME: path.join(base, "home"),
		ANAMNESIS_HOME: anamnesisHome,
		CLAUDE_CONFIG_DIR: config,
		ANAMNESIS_BIN: fakeCli,
		ANAMNESIS_TEST_MARKER: marker,
	};
	installCheckpointGlobal({ env, allow_exec_adapters: true });
	return { base, project, marker, env };
}

function runHook(
	f: ScriptFixture,
	event: string,
	extraEnv: NodeJS.ProcessEnv = {},
): string {
	const result = spawnSync(
		process.execPath,
		[globalHookScriptPath(f.env), event],
		{
			cwd: f.project,
			env: { ...f.env, ...extraEnv },
			input: JSON.stringify({
				session_id: "session-1",
				prompt_id: "prompt-1",
				cwd: f.project,
				last_assistant_message: "Done.",
			}),
			encoding: "utf8",
			timeout: 10_000,
		},
	);
	expect(result.status).toBe(0);
	return result.stdout;
}

function cliCalls(f: ScriptFixture): string {
	return fs.existsSync(f.marker) ? fs.readFileSync(f.marker, "utf8") : "";
}

const STOP_ON = "checkpoint:\n  prompt: Check now.\n  stop_continue: true\n";

describe("global checkpoint hook script", () => {
	it("does not start the CLI without a checkpoint section in settings.yaml", () => {
		const f = fixture("work_policy: {}\n");
		expect(runHook(f, "stop")).toBe("");
		expect(runHook(f, "post-tool-batch")).toBe("");
		expect(cliCalls(f)).toBe("");
	});

	it("does not start the CLI when the checkpoint is turned off", () => {
		const f = fixture("checkpoint:\n  enabled: false\n  stop_continue: true\n");
		expect(runHook(f, "stop")).toBe("");
		const on = fixture(STOP_ON);
		expect(runHook(on, "stop", { ANAMNESIS_CHECKPOINT: "off" })).toBe("");
		expect(cliCalls(f) + cliCalls(on)).toBe("");
	});

	it("does nothing where the project registers the anamnesis checkpoint hooks", () => {
		const f = fixture(STOP_ON);
		fs.mkdirSync(path.join(f.project, ".claude"));
		fs.writeFileSync(
			path.join(f.project, ".claude", "settings.local.json"),
			JSON.stringify({
				hooks: {
					Stop: [
						{
							hooks: [
								{
									type: "command",
									command:
										'"$CLAUDE_PROJECT_DIR"/.claude/hooks/work-checkpoint-stop.mjs',
								},
							],
						},
					],
				},
			}),
		);
		expect(runHook(f, "stop")).toBe("");
		expect(cliCalls(f)).toBe("");
	});

	it("holds a stop and injects at a batch in a plain folder without writing there", () => {
		const f = fixture(STOP_ON);
		expect(JSON.parse(runHook(f, "stop"))).toEqual({
			decision: "block",
			reason: "HOLD",
		});
		expect(JSON.parse(runHook(f, "post-tool-batch"))).toEqual({
			hookSpecificOutput: {
				hookEventName: "PostToolBatch",
				additionalContext: "HOLD\n",
			},
		});
		expect(cliCalls(f).trim().split("\n")).toEqual([
			"checkpoint hook-stop --client claude-code",
			"checkpoint hook-post-tool-batch --client claude-code",
		]);
		expect(fs.readdirSync(f.project)).toEqual([]);
	});
});
