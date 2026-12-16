import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const MAX_SCANNED_PROJECT_DIRS = 2000;
export const MAX_LISTED_TRANSCRIPTS = 1000;
export const LOCATE_SCAN_BUDGET_MS = 100;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const TRANSCRIPT_FILE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})\.jsonl$/u;

export interface TranscriptLocateInput {
	session_id: string;
	env: NodeJS.ProcessEnv;
	project_dirs: Array<string | undefined>;
	scan?: boolean;
	scan_budget_ms?: number;
	clock?: () => number;
}

export interface LocatedTranscript {
	path: string | null;
	scanned: boolean;
}

export interface ProjectTranscripts {
	dirs: string[];
	files: TranscriptFile[];
	too_many: boolean;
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
): LocatedTranscript {
	const none = { path: null, scanned: false };
	if (!safeSessionId(input.session_id)) return none;
	const root = projectsRoot(input.env);
	if (!root) return none;
	const name = `${input.session_id}.jsonl`;
	for (const dir of slugDirs(root, input.project_dirs)) {
		const file = path.join(dir, name);
		if (ownedFile(file)) return { path: file, scanned: false };
	}
	if (input.scan === false) return none;
	return { path: scanProjects(root, name, input), scanned: true };
}

// comment: a partial scan cannot prove the match is the only one, so a cut scan finds nothing.
function scanProjects(
	root: string,
	name: string,
	input: TranscriptLocateInput,
): string | null {
	const clock = input.clock ?? Date.now;
	const started = clock();
	const budget = input.scan_budget_ms ?? LOCATE_SCAN_BUDGET_MS;
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return null;
	}
	if (entries.length > MAX_SCANNED_PROJECT_DIRS) return null;
	let found: string | null = null;
	for (const entry of entries) {
		if (clock() - started >= budget) return null;
		if (!entry.isDirectory()) continue;
		const file = path.join(root, entry.name, name);
		if (ownedFile(file) === null) continue;
		if (found !== null) return null;
		found = file;
	}
	return found;
}

export function projectTranscripts(
	env: NodeJS.ProcessEnv,
	projectDirs: Array<string | undefined>,
	maxListed: number = MAX_LISTED_TRANSCRIPTS,
): ProjectTranscripts {
	const root = projectsRoot(env);
	if (!root) return { dirs: [], files: [], too_many: false };
	const dirs = slugDirs(root, projectDirs);
	const files: TranscriptFile[] = [];
	let listed = 0;
	for (const dir of dirs) {
		let names: string[];
		try {
			names = fs
				.readdirSync(dir, { withFileTypes: true })
				.filter(
					(entry) => !entry.isDirectory() && TRANSCRIPT_FILE.test(entry.name),
				)
				.map((entry) => entry.name);
		} catch {
			continue;
		}
		listed += names.length;
		// comment: readdir order is not by time, so a cut list could miss the newest transcript.
		if (listed > maxListed) return { dirs, files: [], too_many: true };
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
	return { dirs, files, too_many: false };
}
