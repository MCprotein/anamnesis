import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../cli/args.js";
import { runCheckpoint } from "../dispatch/checkpoint.js";
import {
	GLOBAL_CHECKPOINT_SCRIPT,
	installCheckpointHooks,
	isManagedCheckpointCommand,
} from "../core/checkpoint_global_hooks.js";
import { SETTINGS_BACKUP_SUFFIX } from "../core/claude_user_settings.js";
import {
	CheckpointGlobalError,
	GlobalHookScriptState,
	globalHookScriptPath,
	inspectCheckpointGlobal,
	installCheckpointGlobal,
	uninstallCheckpointGlobal,
} from "./checkpoint_global.js";
import {
	CheckpointGlobalDoctorCode,
	checkpointGlobalDoctorIssues,
} from "./doctor_checkpoint_global.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function fixture(): { home: string; config: string; env: NodeJS.ProcessEnv } {
	const base = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-cp-global-")),
	);
	roots.push(base);
	const home = path.join(base, "anamnesis-home");
	const config = path.join(base, "claude");
	fs.mkdirSync(config, { recursive: true });
	return {
		home,
		config,
		env: { ANAMNESIS_HOME: home, CLAUDE_CONFIG_DIR: config },
	};
}

const USER_SETTINGS = {
	model: "opus",
	permissions: { allow: ["Bash(ls)"] },
	hooks: {
		Stop: [{ hooks: [{ type: "command", command: "/usr/local/bin/notify" }] }],
		PreToolUse: [
			{ matcher: "Bash", hooks: [{ type: "command", command: "guard.py" }] },
		],
	},
};

function settingsFile(config: string): string {
	return path.join(config, "settings.json");
}

function readJson(file: string): Record<string, unknown> {
	return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

describe("checkpoint install --global", () => {
	it("refuses without --allow-exec-adapters and writes nothing", () => {
		const { env, home, config } = fixture();
		expect(() => installCheckpointGlobal({ env })).toThrow(
			CheckpointGlobalError,
		);
		expect(fs.existsSync(home)).toBe(false);
		expect(fs.existsSync(settingsFile(config))).toBe(false);
	});

	it("refuses on the command line without --global or --allow-exec-adapters", async () => {
		const { config } = fixture();
		const errors: string[] = [];
		const spy = vi
			.spyOn(console, "error")
			.mockImplementation((message: unknown) => {
				errors.push(String(message));
			});
		try {
			const run = (...argv: string[]): Promise<number> =>
				runCheckpoint(parseArgs(["node", "anamnesis", "checkpoint", ...argv]));
			expect(await run("install", "--config-dir", config)).toBe(1);
			expect(await run("install", "--global", "--config-dir", config)).toBe(1);
		} finally {
			spy.mockRestore();
		}
		expect(errors[0]).toContain("needs --global");
		expect(errors[1]).toContain("--allow-exec-adapters");
		expect(fs.existsSync(settingsFile(config))).toBe(false);
	});

	it("keeps other hooks, keys, and the indent, and installs the same bytes twice", () => {
		const { env, config } = fixture();
		const file = settingsFile(config);
		const original = `${JSON.stringify(USER_SETTINGS, null, 4)}\n`;
		fs.writeFileSync(file, original);
		const first = installCheckpointGlobal({ env, allow_exec_adapters: true });
		expect(first.script_written).toBe(true);
		expect(first.targets[0]?.changed).toBe(true);
		expect(fs.readFileSync(`${file}${SETTINGS_BACKUP_SUFFIX}`, "utf8")).toBe(
			original,
		);
		const afterFirst = fs.readFileSync(file, "utf8");
		expect(afterFirst).toMatch(/^\{\n {4}"model"/u);
		const settings = readJson(file);
		expect(settings.model).toBe("opus");
		expect(settings.permissions).toEqual(USER_SETTINGS.permissions);
		const hooks = settings.hooks as Record<string, unknown[]>;
		expect(hooks.PreToolUse).toEqual(USER_SETTINGS.hooks.PreToolUse);
		expect(hooks.Stop).toHaveLength(2);
		expect(hooks.Stop?.[0]).toEqual(USER_SETTINGS.hooks.Stop[0]);
		const script = globalHookScriptPath(env);
		expect(JSON.stringify(hooks.Stop?.[1])).toContain(`'${script}' stop`);
		expect(JSON.stringify(hooks.PostToolBatch)).toContain(
			`'${script}' post-tool-batch`,
		);
		expect(fs.statSync(script).mode & 0o111).not.toBe(0);
		const second = installCheckpointGlobal({ env, allow_exec_adapters: true });
		expect(second.script_written).toBe(false);
		expect(second.targets[0]?.changed).toBe(false);
		expect(fs.readFileSync(file, "utf8")).toBe(afterFirst);
	});

	it("writes through a symlinked settings.json and keeps the link", () => {
		const { env, config } = fixture();
		const shared = path.join(path.dirname(config), "shared");
		fs.mkdirSync(shared);
		fs.writeFileSync(
			path.join(shared, "settings.json"),
			'{\n\t"theme": "dark"\n}\n',
		);
		fs.symlinkSync(path.join(shared, "settings.json"), settingsFile(config));
		const other = path.join(path.dirname(config), "profile-2");
		fs.mkdirSync(other);
		fs.symlinkSync(path.join(shared, "settings.json"), settingsFile(other));
		const result = installCheckpointGlobal({
			env,
			config_dirs: [config, other],
			allow_exec_adapters: true,
		});
		expect(result.targets).toHaveLength(1);
		expect(fs.lstatSync(settingsFile(config)).isSymbolicLink()).toBe(true);
		expect(fs.lstatSync(settingsFile(other)).isSymbolicLink()).toBe(true);
		const text = fs.readFileSync(path.join(shared, "settings.json"), "utf8");
		expect(text).toMatch(/^\{\n\t"theme": "dark"/u);
		expect(text).toContain(GLOBAL_CHECKPOINT_SCRIPT);
		expect(
			fs.existsSync(
				path.join(shared, `settings.json${SETTINGS_BACKUP_SUFFIX}`),
			),
		).toBe(true);
	});

	it("writes nothing when any settings.json is not valid JSON", () => {
		const { env, config, home } = fixture();
		const good = path.join(path.dirname(config), "good");
		fs.mkdirSync(good);
		fs.writeFileSync(settingsFile(good), "{}\n");
		fs.writeFileSync(settingsFile(config), '{ "hooks": ');
		expect(() =>
			installCheckpointGlobal({
				env,
				config_dirs: [good, config],
				allow_exec_adapters: true,
			}),
		).toThrow("not valid JSON");
		expect(fs.readFileSync(settingsFile(config), "utf8")).toBe('{ "hooks": ');
		expect(fs.readFileSync(settingsFile(good), "utf8")).toBe("{}\n");
		expect(fs.existsSync(home)).toBe(false);
	});
});

describe("checkpoint install --global with an unexpected hooks shape", () => {
	it("writes nothing when hooks or hooks.Stop has another type", () => {
		const { env, config, home } = fixture();
		for (const text of ['{"hooks": []}\n', '{"hooks": {"Stop": {}}}\n']) {
			fs.writeFileSync(settingsFile(config), text);
			expect(() =>
				installCheckpointGlobal({ env, allow_exec_adapters: true }),
			).toThrow("nothing was written");
			expect(fs.readFileSync(settingsFile(config), "utf8")).toBe(text);
		}
		expect(fs.existsSync(home)).toBe(false);
	});
});

describe("checkpoint uninstall --global", () => {
	it("removes only the managed hooks and keeps the user's hooks", () => {
		const { env, config } = fixture();
		const file = settingsFile(config);
		fs.writeFileSync(file, `${JSON.stringify(USER_SETTINGS, null, 2)}\n`);
		installCheckpointGlobal({ env, allow_exec_adapters: true });
		const result = uninstallCheckpointGlobal({ env });
		expect(result.targets[0]?.changed).toBe(true);
		expect(readJson(file)).toEqual(USER_SETTINGS);
		expect(uninstallCheckpointGlobal({ env }).targets[0]?.changed).toBe(false);
	});

	it("drops a hooks object that only held the managed hooks", () => {
		const { env, config } = fixture();
		installCheckpointGlobal({ env, allow_exec_adapters: true });
		uninstallCheckpointGlobal({ env });
		expect(readJson(settingsFile(config))).toEqual({});
	});
});

describe("global checkpoint hook registration", () => {
	it("recognizes only commands that run the managed script", () => {
		expect(
			isManagedCheckpointCommand(
				`'/home/u/.anamnesis/hooks/${GLOBAL_CHECKPOINT_SCRIPT}' stop`,
			),
		).toBe(true);
		expect(
			isManagedCheckpointCommand(
				'"$CLAUDE_PROJECT_DIR"/.claude/hooks/work-checkpoint-stop.mjs',
			),
		).toBe(false);
		expect(isManagedCheckpointCommand(42)).toBe(false);
	});

	it("moves an entry from an old script path to the current one", () => {
		const settings = installCheckpointHooks(
			{},
			"/old/hooks/anamnesis-checkpoint.mjs",
		);
		const next = installCheckpointHooks(
			settings,
			"/new/hooks/anamnesis-checkpoint.mjs",
		);
		const text = JSON.stringify(next);
		expect(text).not.toContain("/old/");
		expect(text.match(/anamnesis-checkpoint\.mjs/gu)).toHaveLength(2);
	});
});

describe("global checkpoint status", () => {
	it("reports a stale or changed script and the repair command", () => {
		const { env } = fixture();
		expect(checkpointGlobalDoctorIssues({ env })).toEqual([]);
		installCheckpointGlobal({
			env,
			allow_exec_adapters: true,
			version: "1.0.0",
		});
		expect(
			inspectCheckpointGlobal({ env, version: "1.0.0" }).script_state,
		).toBe(GlobalHookScriptState.Current);
		const [stale] = checkpointGlobalDoctorIssues({ env, version: "2.0.0" });
		expect(stale?.code).toBe(CheckpointGlobalDoctorCode.Stale);
		expect(stale?.message).toContain("1.0.0");
		expect(stale?.repair).toBe(
			"anamnesis checkpoint install --global --allow-exec-adapters",
		);
		fs.appendFileSync(globalHookScriptPath(env), "\n");
		expect(
			inspectCheckpointGlobal({ env, version: "1.0.0" }).script_state,
		).toBe(GlobalHookScriptState.Modified);
		installCheckpointGlobal({
			env,
			allow_exec_adapters: true,
			version: "1.0.0",
		});
		const [current] = checkpointGlobalDoctorIssues({ env, version: "1.0.0" });
		expect(current?.code).toBe(CheckpointGlobalDoctorCode.Installed);
	});
});
