import * as fs from "node:fs";
import * as path from "node:path";
import { anamnesisHome, userSettingsPath } from "../core/anamnesis_home.js";
import {
	checkpointHooksShapeError,
	GLOBAL_CHECKPOINT_SCRIPT,
	installCheckpointHooks,
	managedCheckpointCommands,
	removeCheckpointHooks,
} from "../core/checkpoint_global_hooks.js";
import {
	type ClaudeSettingsDocument,
	claudeConfigDirs,
	readClaudeSettings,
	renderClaudeSettings,
	writeClaudeSettings,
} from "../core/claude_user_settings.js";
import { PACKAGE_VERSION } from "../core/version.js";
import { resolveLibraryRoot } from "../library_root.js";
import { sha256 } from "../util/hash.js";

export const GLOBAL_HOOK_TEMPLATE = path.join(
	"base",
	"global",
	"claude-code",
	GLOBAL_CHECKPOINT_SCRIPT,
);
const VERSION_TOKEN = "__ANAMNESIS_HOOK_VERSION__";
const SHA_TOKEN = "__ANAMNESIS_HOOK_SHA__";
const INSTALLED_VERSION = /ANAMNESIS_HOOK_VERSION = "([^"]*)"/u;
const INSTALLED_SHA = /ANAMNESIS_HOOK_SHA = "([^"]*)"/u;

export const GlobalHookScriptState = {
	Missing: "missing",
	Current: "current",
	Stale: "stale",
	Modified: "modified",
} as const;
export type GlobalHookScriptState =
	(typeof GlobalHookScriptState)[keyof typeof GlobalHookScriptState];

export class CheckpointGlobalError extends Error {}

export interface CheckpointGlobalInput {
	env?: NodeJS.ProcessEnv;
	config_dirs?: readonly string[];
	allow_exec_adapters?: boolean;
	library_root?: string;
	version?: string;
}

export interface GlobalSettingsChange {
	config_dir: string;
	settings_path: string;
	real_path: string;
	changed: boolean;
	backup_path: string | null;
}

export interface CheckpointGlobalResult {
	script_path: string;
	script_written: boolean;
	targets: GlobalSettingsChange[];
	output: string;
}

export interface GlobalHookTargetStatus {
	config_dir: string;
	settings_path: string;
	events: string[];
	error: string | null;
}

export interface CheckpointGlobalStatus {
	script_path: string;
	script_state: GlobalHookScriptState;
	installed_version: string | null;
	expected_version: string;
	targets: GlobalHookTargetStatus[];
}

interface RenderedScript {
	text: string;
	version: string;
	sha: string;
}

export function globalHookScriptPath(
	env: NodeJS.ProcessEnv = process.env,
): string {
	return path.join(anamnesisHome(env), "hooks", GLOBAL_CHECKPOINT_SCRIPT);
}

function renderScript(input: CheckpointGlobalInput): RenderedScript {
	const template = fs.readFileSync(
		path.join(input.library_root ?? resolveLibraryRoot(), GLOBAL_HOOK_TEMPLATE),
		"utf8",
	);
	const version = input.version ?? PACKAGE_VERSION;
	const sha = sha256(template).slice("sha256:".length);
	return {
		text: template.replace(VERSION_TOKEN, version).replace(SHA_TOKEN, sha),
		version,
		sha,
	};
}

function readText(file: string): string | null {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return null;
	}
}

function writeScript(scriptPath: string, text: string): boolean {
	if (readText(scriptPath) === text) {
		fs.chmodSync(scriptPath, 0o755);
		return false;
	}
	fs.mkdirSync(path.dirname(scriptPath), { recursive: true, mode: 0o755 });
	const temp = `${scriptPath}.${process.pid}.tmp`;
	try {
		fs.writeFileSync(temp, text, { encoding: "utf8", mode: 0o755 });
		fs.chmodSync(temp, 0o755);
		fs.renameSync(temp, scriptPath);
	} finally {
		fs.rmSync(temp, { force: true });
	}
	return true;
}

function readTargets(input: CheckpointGlobalInput): ClaudeSettingsDocument[] {
	const documents = claudeConfigDirs(input.config_dirs ?? [], input.env).map(
		(dir) => readClaudeSettings(dir),
	);
	const seen = new Set<string>();
	return documents.filter((document) => {
		if (seen.has(document.real_path)) return false;
		seen.add(document.real_path);
		return true;
	});
}

function applyToTargets(
	documents: readonly ClaudeSettingsDocument[],
	change: (settings: Record<string, unknown>) => Record<string, unknown>,
): GlobalSettingsChange[] {
	return documents.map((document) => {
		const next = change(document.settings);
		const changed = next !== document.settings;
		const backup = changed
			? writeClaudeSettings(document, renderClaudeSettings(document, next))
			: null;
		return {
			config_dir: document.config_dir,
			settings_path: document.path,
			real_path: document.real_path,
			changed,
			backup_path: backup,
		};
	});
}

function targetLines(targets: readonly GlobalSettingsChange[]): string[] {
	return targets.map((target) => {
		const where =
			target.real_path === target.settings_path
				? target.settings_path
				: `${target.settings_path} -> ${target.real_path}`;
		if (!target.changed) return `  unchanged ${where}`;
		return target.backup_path
			? `  updated   ${where} (backup: ${target.backup_path})`
			: `  created   ${where}`;
	});
}

export function installCheckpointGlobal(
	input: CheckpointGlobalInput,
): CheckpointGlobalResult {
	if (input.allow_exec_adapters !== true) {
		throw new CheckpointGlobalError(
			"checkpoint install --global writes an executable hook for every Claude Code session; pass --allow-exec-adapters to allow it",
		);
	}
	const env = input.env ?? process.env;
	const documents = readTargets(input);
	for (const document of documents) {
		const shapeError = checkpointHooksShapeError(document.settings);
		if (shapeError) {
			throw new CheckpointGlobalError(
				`${document.path}: ${shapeError}; nothing was written`,
			);
		}
	}
	const rendered = renderScript(input);
	const scriptPath = globalHookScriptPath(env);
	const scriptWritten = writeScript(scriptPath, rendered.text);
	const targets = applyToTargets(documents, (settings) =>
		installCheckpointHooks(settings, scriptPath),
	);
	return {
		script_path: scriptPath,
		script_written: scriptWritten,
		targets,
		output: [
			`anamnesis checkpoint: global hooks ${rendered.version} (${scriptWritten ? "written" : "unchanged"}): ${scriptPath}`,
			...targetLines(targets),
			`The hooks run only while ${userSettingsPath(env)} has a checkpoint section without enabled: false.`,
			"Projects that register the anamnesis checkpoint hooks keep their own hooks; the global hooks do nothing there.",
		].join("\n"),
	};
}

export function uninstallCheckpointGlobal(
	input: CheckpointGlobalInput,
): CheckpointGlobalResult {
	const env = input.env ?? process.env;
	const documents = readTargets(input);
	const scriptPath = globalHookScriptPath(env);
	const targets = applyToTargets(documents, removeCheckpointHooks);
	return {
		script_path: scriptPath,
		script_written: false,
		targets,
		output: [
			"anamnesis checkpoint: removed the global checkpoint hooks.",
			...targetLines(targets),
			`The script stays at ${scriptPath} for other Claude config folders; delete it when no settings.json uses it.`,
		].join("\n"),
	};
}

export function inspectCheckpointGlobal(
	input: CheckpointGlobalInput,
): CheckpointGlobalStatus {
	const env = input.env ?? process.env;
	const scriptPath = globalHookScriptPath(env);
	const expected = renderScript(input);
	const installed = readText(scriptPath);
	const installedVersion = installed?.match(INSTALLED_VERSION)?.[1] ?? null;
	const installedSha = installed?.match(INSTALLED_SHA)?.[1] ?? null;
	const scriptState =
		installed === null
			? GlobalHookScriptState.Missing
			: installed === expected.text
				? GlobalHookScriptState.Current
				: installedVersion === expected.version && installedSha === expected.sha
					? GlobalHookScriptState.Modified
					: GlobalHookScriptState.Stale;
	const targets = claudeConfigDirs(input.config_dirs ?? [], env).map(
		(dir): GlobalHookTargetStatus => {
			try {
				const document = readClaudeSettings(dir);
				return {
					config_dir: dir,
					settings_path: document.path,
					events: managedCheckpointCommands(document.settings).map(
						(entry) => entry.event,
					),
					error: null,
				};
			} catch (error) {
				return {
					config_dir: dir,
					settings_path: path.join(dir, "settings.json"),
					events: [],
					error: (error as Error).message,
				};
			}
		},
	);
	return {
		script_path: scriptPath,
		script_state: scriptState,
		installed_version: installedVersion,
		expected_version: expected.version,
		targets,
	};
}
