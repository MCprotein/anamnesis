import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { detectIndent } from "./settings.js";

export const CLAUDE_CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR";
export const CLAUDE_SETTINGS_FILENAME = "settings.json";
export const SETTINGS_BACKUP_SUFFIX = ".anamnesis-backup";

export class ClaudeSettingsError extends Error {}

export interface ClaudeSettingsDocument {
	config_dir: string;
	path: string;
	real_path: string;
	exists: boolean;
	indent: number | string;
	text: string;
	settings: Record<string, unknown>;
}

export function claudeConfigDirs(
	explicit: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const dirs =
		explicit.length > 0
			? explicit
			: [env[CLAUDE_CONFIG_DIR_ENV] || path.join(os.homedir(), ".claude")];
	return [...new Set(dirs.map((dir) => path.resolve(dir)))];
}

function settingsRealPath(file: string): string {
	try {
		return fs.realpathSync(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	let link: fs.Stats | null = null;
	try {
		link = fs.lstatSync(file);
	} catch {
		link = null;
	}
	if (link?.isSymbolicLink()) {
		throw new ClaudeSettingsError(
			`${file} is a symlink to a missing file; fix the link first`,
		);
	}
	const dir = path.dirname(file);
	try {
		return path.join(fs.realpathSync(dir), path.basename(file));
	} catch {
		return file;
	}
}

export function readClaudeSettings(configDir: string): ClaudeSettingsDocument {
	const file = path.join(configDir, CLAUDE_SETTINGS_FILENAME);
	const realPath = settingsRealPath(file);
	let text: string;
	try {
		text = fs.readFileSync(realPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return {
			config_dir: configDir,
			path: file,
			real_path: realPath,
			exists: false,
			indent: 2,
			text: "",
			settings: {},
		};
	}
	let parsed: unknown;
	try {
		parsed = text.trim().length === 0 ? {} : JSON.parse(text);
	} catch (error) {
		throw new ClaudeSettingsError(
			`${file} is not valid JSON; nothing was written: ${(error as Error).message}`,
		);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new ClaudeSettingsError(
			`${file} must hold a JSON object; nothing was written`,
		);
	}
	return {
		config_dir: configDir,
		path: file,
		real_path: realPath,
		exists: true,
		indent: detectIndent(text),
		text,
		settings: parsed as Record<string, unknown>,
	};
}

export function renderClaudeSettings(
	document: ClaudeSettingsDocument,
	settings: Record<string, unknown>,
): string {
	return `${JSON.stringify(settings, null, document.indent)}\n`;
}

export function writeClaudeSettings(
	document: ClaudeSettingsDocument,
	text: string,
): string | null {
	const target = document.real_path;
	fs.mkdirSync(path.dirname(target), { recursive: true });
	let backup: string | null = null;
	let mode = 0o600;
	if (document.exists) {
		mode = fs.statSync(target).mode & 0o777;
		backup = `${target}${SETTINGS_BACKUP_SUFFIX}`;
		fs.writeFileSync(backup, document.text, { encoding: "utf8", mode });
	}
	const temp = `${target}.${process.pid}.anamnesis.tmp`;
	try {
		fs.writeFileSync(temp, text, { encoding: "utf8", mode });
		fs.renameSync(temp, target);
	} finally {
		fs.rmSync(temp, { force: true });
	}
	return backup;
}
