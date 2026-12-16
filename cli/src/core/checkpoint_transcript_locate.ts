import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const MAX_SCANNED_PROJECT_DIRS = 2000;
const MAX_LISTED_TRANSCRIPTS = 1000;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const TRANSCRIPT_FILE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})\.jsonl$/u;

export interface TranscriptLocateInput {
	session_id: string;
	env: NodeJS.ProcessEnv;
	project_dirs: Array<string | undefined>;
}

export interface TranscriptFile {
	session_id: string;
	path: string;
	mtime_ms: number;
}

export function claudeConfigDir(env: NodeJS.ProcessEnv): string {
	const configured = env.CLAUDE_CONFIG_DIR ?? "";
	// comment: only one config root is searched, so a session of another Claude profile is never read.
	return configured && path.isAbsolute(configured)
		? configured
		: path.join(os.homedir(), ".claude");
}

export function claudeProjectSlug(dir: string): string {
	return dir.replace(/[^A-Za-z0-9]/gu, "-");
}

export function safeSessionId(value: string): boolean {
	return SESSION_ID.test(value) && value !== "." && value !== "..";
}

function plainDir(dir: string): boolean {
	try {
		const stat = fs.lstatSync(dir);
		return stat.isDirectory() && !stat.isSymbolicLink();
	} catch {
		return false;
	}
}

function ownedFile(file: string): fs.Stats | null {
	try {
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.isSymbolicLink()) return null;
		const uid = process.getuid?.();
		return uid === undefined || stat.uid === uid ? stat : null;
	} catch {
		return null;
	}
}

export function acceptedLocatedTranscript(
	file: string,
	sessionId: string,
): boolean {
	return (
		path.isAbsolute(file) &&
		path.basename(file) === `${sessionId}.jsonl` &&
		plainDir(path.dirname(file)) &&
		ownedFile(file) !== null
	);
}

// comment: profile managers link a profile's projects folder to ~/.claude/projects, so only this root may be a link; it must resolve to a folder of the current user.
function projectsRoot(env: NodeJS.ProcessEnv): string | null {
	const root = path.join(claudeConfigDir(env), "projects");
	try {
		const stat = fs.statSync(fs.realpathSync(root));
		const uid = process.getuid?.();
		return stat.isDirectory() && (uid === undefined || stat.uid === uid)
			? root
			: null;
	} catch {
		return null;
	}
}

function slugDirs(
	root: string,
	projectDirs: Array<string | undefined>,
): string[] {
	const dirs = projectDirs
		.filter((dir): dir is string => Boolean(dir) && path.isAbsolute(dir ?? ""))
		.map((dir) => path.join(root, claudeProjectSlug(path.resolve(dir))));
	return [...new Set(dirs)].filter(plainDir);
}

export function locateClaudeTranscript(
	input: TranscriptLocateInput,
): string | null {
	if (!safeSessionId(input.session_id)) return null;
	const root = projectsRoot(input.env);
	if (!root) return null;
	const name = `${input.session_id}.jsonl`;
	for (const dir of slugDirs(root, input.project_dirs)) {
		const file = path.join(dir, name);
		if (ownedFile(file)) return file;
	}
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return null;
	}
	// comment: a partial scan cannot prove the match is the only one, so it finds nothing.
	if (entries.length > MAX_SCANNED_PROJECT_DIRS) return null;
	const matches = entries
		.filter((entry) => entry.isDirectory())
		.map((entry) => path.join(root, entry.name, name))
		.filter((file) => ownedFile(file) !== null);
	return matches.length === 1 ? (matches[0] ?? null) : null;
}

export function projectTranscripts(
	env: NodeJS.ProcessEnv,
	projectDirs: Array<string | undefined>,
): { dirs: string[]; files: TranscriptFile[] } {
	const root = projectsRoot(env);
	if (!root) return { dirs: [], files: [] };
	const dirs = slugDirs(root, projectDirs);
	const files: TranscriptFile[] = [];
	for (const dir of dirs) {
		let names: string[];
		try {
			names = fs.readdirSync(dir).slice(0, MAX_LISTED_TRANSCRIPTS);
		} catch {
			continue;
		}
		for (const name of names) {
			const match = TRANSCRIPT_FILE.exec(name);
			const sessionId = match?.[1];
			if (!sessionId || !safeSessionId(sessionId)) continue;
			const file = path.join(dir, name);
			const stat = ownedFile(file);
			if (stat) {
				files.push({
					session_id: sessionId,
					path: file,
					mtime_ms: stat.mtimeMs,
				});
			}
		}
	}
	files.sort((left, right) => right.mtime_ms - left.mtime_ms);
	return { dirs, files };
}
