import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	acceptedLocatedTranscript,
	claudeConfigDir,
	claudeProjectSlug,
	locateClaudeTranscript,
	projectTranscripts,
	safeSessionId,
} from "./checkpoint_transcript_locate.js";

const SESSION = "11111111-2222-3333-4444-555555555555";
const roots: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function configRoot(): string {
	const root = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-locate-")),
	);
	roots.push(root);
	fs.mkdirSync(path.join(root, "projects"));
	return root;
}

function transcript(config: string, slug: string, sessionId = SESSION): string {
	const dir = path.join(config, "projects", slug);
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${sessionId}.jsonl`);
	fs.writeFileSync(file, "{}\n");
	return file;
}

describe("Claude Code transcript lookup by session id", () => {
	it("uses the Claude Code folder name rule and only one config root", () => {
		expect(claudeProjectSlug("/Users/me/Desktop/codes/anamnesis")).toBe(
			"-Users-me-Desktop-codes-anamnesis",
		);
		expect(claudeProjectSlug("/repo/.claude/worktrees/a_b")).toBe(
			"-repo--claude-worktrees-a-b",
		);
		expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "/profiles/one" })).toBe(
			"/profiles/one",
		);
		expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "relative" })).toBe(
			path.join(os.homedir(), ".claude"),
		);
		expect(safeSessionId(SESSION)).toBe(true);
		expect(safeSessionId("../x")).toBe(false);
		expect(safeSessionId("a/b")).toBe(false);
		expect(safeSessionId("..")).toBe(false);
	});

	it("finds the file in the project folder, and by a scan when the cwd is a subfolder", () => {
		const config = configRoot();
		const project = "/work/app";
		const file = transcript(config, claudeProjectSlug(project));
		const env = { CLAUDE_CONFIG_DIR: config };
		expect(
			locateClaudeTranscript({
				session_id: SESSION,
				env,
				project_dirs: [undefined, project],
			}),
		).toBe(file);
		expect(
			locateClaudeTranscript({
				session_id: SESSION,
				env,
				project_dirs: [undefined, "/work/app/packages/web"],
			}),
		).toBe(file);
		expect(acceptedLocatedTranscript(file, SESSION)).toBe(true);
		expect(acceptedLocatedTranscript(file, "other")).toBe(false);
	});

	it("finds nothing when two folders hold the same session id or the id is unsafe", () => {
		const config = configRoot();
		transcript(config, "-work-app");
		transcript(config, "-work-app-copy");
		const env = { CLAUDE_CONFIG_DIR: config };
		expect(
			locateClaudeTranscript({
				session_id: SESSION,
				env,
				project_dirs: ["/elsewhere"],
			}),
		).toBeNull();
		expect(
			locateClaudeTranscript({
				session_id: "../../etc/passwd",
				env,
				project_dirs: ["/work/app"],
			}),
		).toBeNull();
	});

	it.skipIf(process.platform === "win32")(
		"rejects a symbolic link transcript or project folder, and follows a linked projects folder",
		() => {
			const config = configRoot();
			const real = transcript(config, "-real", "other-session");
			const linkedDir = path.join(config, "projects", "-work-app");
			fs.mkdirSync(linkedDir);
			fs.symlinkSync(real, path.join(linkedDir, `${SESSION}.jsonl`));
			const env = { CLAUDE_CONFIG_DIR: config };
			expect(
				locateClaudeTranscript({
					session_id: SESSION,
					env,
					project_dirs: ["/work/app"],
				}),
			).toBeNull();
			const target = transcript(config, "-target");
			fs.symlinkSync(
				path.dirname(target),
				path.join(config, "projects", "-work-other"),
			);
			fs.rmSync(path.join(linkedDir, `${SESSION}.jsonl`));
			expect(
				locateClaudeTranscript({
					session_id: SESSION,
					env,
					project_dirs: ["/work/other"],
				}),
			).toBe(target);
			const outer = configRoot();
			fs.rmSync(path.join(outer, "projects"), { recursive: true });
			fs.symlinkSync(
				path.join(config, "projects"),
				path.join(outer, "projects"),
			);
			expect(
				locateClaudeTranscript({
					session_id: SESSION,
					env: { CLAUDE_CONFIG_DIR: outer },
					project_dirs: ["/work/other"],
				}),
			).toBe(path.join(outer, "projects", "-target", `${SESSION}.jsonl`));
		},
	);

	it.skipIf(process.platform === "win32")(
		"follows a linked projects folder of the current user and keeps the unresolved path",
		() => {
			const target = configRoot();
			const file = transcript(target, "-work-app");
			const outer = configRoot();
			fs.rmSync(path.join(outer, "projects"), { recursive: true });
			fs.symlinkSync(
				path.join(target, "projects"),
				path.join(outer, "projects"),
			);
			const env = { CLAUDE_CONFIG_DIR: outer };
			const input = { session_id: SESSION, env, project_dirs: ["/work/app"] };
			expect(file.startsWith(target)).toBe(true);
			expect(locateClaudeTranscript(input)).toBe(
				path.join(outer, "projects", "-work-app", `${SESSION}.jsonl`),
			);
			const owner = fs.statSync(
				fs.realpathSync(path.join(outer, "projects")),
			).uid;
			vi.spyOn(process, "getuid").mockReturnValue(owner + 1);
			expect(locateClaudeTranscript(input)).toBeNull();
			expect(projectTranscripts(env, ["/work/app"]).files).toEqual([]);
		},
	);

	it("lists the transcripts of the project folder newest first", () => {
		const config = configRoot();
		const older = transcript(config, "-work-app", "older-session");
		const newer = transcript(config, "-work-app", "newer-session");
		fs.utimesSync(older, new Date(1_000_000), new Date(1_000_000));
		fs.writeFileSync(
			path.join(config, "projects", "-work-app", "notes.txt"),
			"",
		);
		const listed = projectTranscripts({ CLAUDE_CONFIG_DIR: config }, [
			"/work/app",
		]);
		expect(listed.files.map((file) => file.path)).toEqual([newer, older]);
		expect(listed.files[0]?.session_id).toBe("newer-session");
	});
});
