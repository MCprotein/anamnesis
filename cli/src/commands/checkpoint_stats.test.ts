import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	claudeProjectSlug,
	MAX_LISTED_TRANSCRIPTS,
} from "../core/checkpoint_transcript_locate.js";
import {
	collectTranscriptStats,
	transcriptStatsPath,
} from "../core/checkpoint_transcript_stats.js";
import { sessionStateFor } from "./checkpoint_hook.js";
import { checkpointStats, StatsSessionSource } from "./checkpoint_stats.js";
import { CHECKPOINT_STATS_COMMAND_HEADER } from "./checkpoint_stats_block.js";

const SESSION = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const OTHER = "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee";
const NOW = "2026-12-16T02:00:00.000Z";
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

interface Fixture {
	project: string;
	stateRoot: string;
	config: string;
	folder: string;
	env: NodeJS.ProcessEnv;
}

function fixture(): Fixture {
	const root = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-ckpt-cmd-")),
	);
	roots.push(root);
	const project = path.join(root, "project");
	const stateRoot = path.join(root, "state");
	const config = path.join(root, "config");
	const folder = path.join(config, "projects", claudeProjectSlug(project));
	fs.mkdirSync(project, { recursive: true });
	fs.mkdirSync(folder, { recursive: true });
	return {
		project,
		stateRoot,
		config,
		folder,
		env: { CLAUDE_CONFIG_DIR: config },
	};
}

function writeSession(
	folder: string,
	sessionId: string,
	reads: number[],
): string {
	const file = path.join(folder, `${sessionId}.jsonl`);
	fs.appendFileSync(
		file,
		reads
			.map(
				(read, index) =>
					`${JSON.stringify({
						type: "assistant",
						message: {
							id: `${sessionId}-${index}-${fs.existsSync(file) ? fs.statSync(file).size : 0}`,
							usage: {
								input_tokens: 1,
								cache_read_input_tokens: read,
								cache_creation_input_tokens: 0,
							},
						},
					})}\n`,
			)
			.join(""),
	);
	return file;
}

function run(
	f: Fixture,
	flags: { session_id?: string | null; transcript_path?: string | null } = {},
	clockMs?: number,
) {
	return checkpointStats({
		project_root: f.project,
		state_root: f.stateRoot,
		session_id: flags.session_id ?? null,
		transcript_path: flags.transcript_path ?? null,
		env: f.env,
		now: NOW,
		...(clockMs === undefined ? {} : { clock_ms: clockMs }),
	});
}

describe("anamnesis checkpoint stats", () => {
	it("counts the whole transcript of a session and keeps the hook state unchanged", () => {
		const f = fixture();
		const file = writeSession(f.folder, SESSION, [9, 9]);
		const session = sessionStateFor(f.project, SESSION, f.stateRoot);
		collectTranscriptStats({
			state_root: session.state.state_root,
			key: session.key,
			session_id: SESSION,
			transcript_path: file,
			now: "2026-12-16T01:00:00.000Z",
		});
		writeSession(f.folder, SESSION, [4]);
		const statePath = transcriptStatsPath(
			session.state.state_root,
			session.key,
		);
		const before = fs.readFileSync(statePath, "utf8");
		const result = run(f, { session_id: SESSION });
		expect(result.ok).toBe(true);
		expect(result.session_source).toBe(StatsSessionSource.Session);
		expect(result.transcript_path).toBe(file);
		expect(result.output).toContain(CHECKPOINT_STATS_COMMAND_HEADER);
		expect(result.output).toContain(
			"- Cache hit rate (lead only): since last check (2026-12-16T01:00:00.000Z) 80.0% (1 messages), whole session 88.0%.",
		);
		expect(result.output).not.toContain("found by session id");
		expect(fs.readFileSync(statePath, "utf8")).toBe(before);
		expect(run(f, { session_id: SESSION }).output).toBe(result.output);
	});

	it("reads an explicit transcript path without writing any state", () => {
		const f = fixture();
		const file = writeSession(f.folder, SESSION, [3]);
		const result = run(f, { transcript_path: file });
		expect(result.ok).toBe(true);
		expect(result.session_id).toBe(SESSION);
		expect(result.stats?.session.cache_read).toBe(3);
		expect(fs.existsSync(f.stateRoot)).toBe(false);
		expect(run(f, { transcript_path: "relative.jsonl" }).ok).toBe(false);
		expect(
			run(f, { transcript_path: file, session_id: OTHER }).output,
		).toContain("--transcript must be an absolute path");
	});

	it("uses the newest transcript of the folder and names it", () => {
		const f = fixture();
		writeSession(f.folder, SESSION, [3]);
		const result = run(f);
		expect(result.ok).toBe(true);
		expect(result.session_source).toBe(StatsSessionSource.Newest);
		expect(result.output.split("\n")[0]).toBe(
			`Session ${SESSION} (newest transcript in ${f.folder}; pass --session to choose).`,
		);
	});

	it("refuses to guess when two transcripts of the folder changed recently", () => {
		const f = fixture();
		writeSession(f.folder, SESSION, [3]);
		writeSession(f.folder, OTHER, [3]);
		const result = run(f);
		expect(result.ok).toBe(false);
		expect(result.stats).toBeNull();
		expect(result.candidates.map((item) => item.session_id).sort()).toEqual(
			[SESSION, OTHER].sort(),
		);
		expect(result.output).toContain("pass --session <id>");
		const later = run(f, {}, Date.now() + 60 * 60_000);
		expect(later.ok).toBe(true);
	});

	it("fails when no transcript is found for the session", () => {
		const f = fixture();
		const result = run(f, { session_id: SESSION });
		expect(result.ok).toBe(false);
		expect(result.output).toContain(
			"Cache hit rate: not checked (no transcript path, and no transcript found for this session id).",
		);
		expect(run(f).output).toContain("no Claude Code transcript found");
	});

	it("picks no newest transcript when the folder has more transcripts than the list limit", () => {
		const f = fixture();
		for (let index = 0; index <= MAX_LISTED_TRANSCRIPTS; index += 1) {
			fs.writeFileSync(path.join(f.folder, `s-${index}.jsonl`), "");
		}
		const result = run(f, {}, Date.now() + 60 * 60_000);
		expect(result.ok).toBe(false);
		expect(result.output).toContain(
			`more than ${MAX_LISTED_TRANSCRIPTS} transcripts`,
		);
		expect(result.output).toContain("pass --session <id>");
	});

	it.skipIf(process.platform === "win32")(
		"does not say the transcript was replaced when the path is spelled unlike the hook path",
		() => {
			const f = fixture();
			const file = writeSession(f.folder, SESSION, [9]);
			const linked = path.join(path.dirname(f.config), "linked-config");
			fs.symlinkSync(f.config, linked);
			const session = sessionStateFor(f.project, SESSION, f.stateRoot);
			collectTranscriptStats({
				state_root: session.state.state_root,
				key: session.key,
				session_id: SESSION,
				transcript_path: path.join(
					linked,
					"projects",
					path.basename(f.folder),
					`${SESSION}.jsonl`,
				),
				now: "2026-12-16T01:00:00.000Z",
			});
			const result = run(f, { transcript_path: file });
			expect(result.ok).toBe(true);
			expect(result.stats?.note).toBeNull();
			expect(result.output).not.toContain("transcript was replaced");
		},
	);
});
