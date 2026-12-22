import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { clean, duration, working } from "./claude_usage.js";
import { activityTime, agentId } from "./monitor_events.js";

const exec = promisify(execFile);
const hour = 3600000;
const tailBytes = 256 * 1024;
const jobBytes = 4 * 1024 * 1024;
// A job without a thread row is shown this long while it has no end.
const jobWindow = 6 * hour;
const shown = 5;

function sqliteHome(home: string) {
	const config = path.join(home, "config.toml");
	if (!fs.existsSync(config)) return home;
	const top = fs.readFileSync(config, "utf8").split(/^\s*\[/m, 1)[0]!;
	const setting = top.match(
		/^\s*sqlite_home\s*=\s*("[^"\n]*"|'[^'\n]*')\s*(?:#.*)?$/m,
	)?.[1];
	if (!setting) return home;
	const dir = setting.startsWith('"')
		? JSON.parse(setting)
		: setting.slice(1, -1);
	return path.resolve(home, dir);
}

type Thread = {
	id: string;
	cwd: string;
	created: number;
	rollout: string;
	path: string | null;
	nickname: string | null;
	model: string | null;
	effort: string | null;
	source: string;
	originator: string | null;
	parent: string | null;
};
type Job = {
	id: string;
	session: string;
	thread?: string;
	status: string;
	review: boolean;
	pid?: number;
	start?: number;
	end?: number;
	cwd: string;
};
type Turn = {
	open?: boolean;
	aborted: boolean;
	started?: number;
	at?: number;
	tool?: string;
	seen: number;
};
type Status = {
	name: string;
	end?: number;
	unknown?: boolean;
	note?: string;
};
export type CodexRecords = {
	available: boolean;
	threads: Thread[];
	jobs: Job[];
};
// One root thread and its subagents. The lines stay together on the screen.
export type CodexGroup = { lines: string[]; end?: number };
export type CodexActivity = {
	available: boolean;
	groups: CodexGroup[];
	live: number;
	unknown: number;
	total: number;
	// The hook collector can see the same subagents.
	observed: Set<string>;
};

const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const time = (v: unknown) => {
	const at = typeof v === "string" ? Date.parse(v) : NaN;
	return Number.isFinite(at) ? at : undefined;
};

const jobCache = new Map<string, { key: string; job?: Job }>();
// The Codex plugin of Claude Code writes one file for each job. The title, the
// summary and the result can hold prompt text, so they are not kept.
function readJobs(claudeHome: string, now: number) {
	const homes = [claudeHome];
	try {
		homes.push(
			path.dirname(fs.realpathSync(path.join(claudeHome, "projects"))),
		);
	} catch {}
	const list = (dir: string) => {
		try {
			return fs.readdirSync(dir);
		} catch {
			return [];
		}
	};
	const jobs = new Map<string, Job>();
	const seen = new Set<string>();
	for (const home of homes) {
		const data = path.join(home, "plugins", "data");
		for (const plugin of list(data)) {
			if (!plugin.startsWith("codex-")) continue;
			let state: string;
			try {
				state = fs.realpathSync(path.join(data, plugin, "state"));
			} catch {
				continue;
			}
			// Profiles can link to one folder.
			if (seen.has(state)) continue;
			seen.add(state);
			for (const workspace of list(state))
				for (const name of list(path.join(state, workspace, "jobs"))) {
					if (!name.endsWith(".json")) continue;
					const file = path.join(state, workspace, "jobs", name);
					try {
						const st = fs.lstatSync(file);
						if (!st.isFile() || st.size > jobBytes) continue;
						if (now - st.mtimeMs > jobWindow) continue;
						seen.add(file);
						const key = [st.ino, st.size, st.mtimeMs].join("-");
						if (jobCache.get(file)?.key !== key)
							jobCache.set(file, {
								key,
								job: parseJob(JSON.parse(fs.readFileSync(file, "utf8"))),
							});
						const job = jobCache.get(file)!.job;
						// A copy of the same job in another profile can be older.
						const old = job && jobs.get(job.id);
						if (job && !(old && (old.end || !job.end))) jobs.set(job.id, job);
					} catch {
						// The plugin can be writing it. The next refresh reads it again.
						const job = jobCache.get(file)?.job;
						if (job && !jobs.has(job.id)) jobs.set(job.id, job);
					}
				}
		}
	}
	for (const file of jobCache.keys())
		if (!seen.has(file)) jobCache.delete(file);
	return [...jobs.values()];
}
function parseJob(r: Record<string, unknown>): Job | undefined {
	const id = text(r?.id);
	const session = text(r?.sessionId);
	const status = text(r?.status);
	if (!id || !session || !status) return undefined;
	return {
		id,
		session,
		status,
		thread: text(r.threadId),
		review: r.jobClass === "review",
		pid:
			Number.isInteger(r.pid) && Number(r.pid) > 0 ? Number(r.pid) : undefined,
		start: time(r.startedAt) ?? time(r.createdAt),
		end: time(r.completedAt),
		cwd: text(r.workspaceRoot) ?? "",
	};
}

async function readThreads(home: string, ids: string[]) {
	const state = path.join(sqliteHome(home), "state_5.sqlite");
	if (!fs.existsSync(state)) return [];
	// The title, name and first message of a thread hold prompt text. A parent
	// can be quiet while its subagents work, so the parents are read too.
	const known = ids.filter((id) => /^[\w-]{1,64}$/.test(id));
	const sql = `PRAGMA trusted_schema=OFF;
 PRAGMA query_only=ON;
 WITH RECURSIVE recent AS (
 SELECT id FROM threads
 WHERE updated_at BETWEEN unixepoch()-3600 AND unixepoch()+60
 OR id IN (${known.map((id) => `'${id}'`).join(",")})
 ORDER BY updated_at DESC LIMIT 300),
 tree(id) AS (SELECT id FROM recent UNION
 SELECT e.parent_thread_id FROM tree JOIN thread_spawn_edges e ON e.child_thread_id=tree.id)
 SELECT t.id,t.cwd,t.created_at AS created,t.rollout_path AS rollout,
 t.agent_path AS path,t.agent_nickname AS nickname,t.model,t.reasoning_effort AS effort,
 substr(t.source,1,12) AS source,t.originator,e.parent_thread_id AS parent
 FROM tree JOIN threads t ON t.id=tree.id
 LEFT JOIN thread_spawn_edges e ON e.child_thread_id=t.id;`;
	const { stdout } = await exec(
		"sqlite3",
		["-batch", "-init", os.devNull, "-readonly", "-json", state, sql],
		{ timeout: 1200, maxBuffer: 1024 * 1024 },
	);
	return JSON.parse(stdout.trim() || "[]") as Thread[];
}

export async function codexRecords(
	// Without a Claude Code folder the jobs of its plugin are not read.
	claudeHome?: string,
	home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
	now = Date.now(),
): Promise<CodexRecords> {
	const jobs = claudeHome ? readJobs(claudeHome, now) : [];
	try {
		const ids = jobs.flatMap((j) => j.thread ?? []);
		return { available: true, jobs, threads: await readThreads(home, ids) };
	} catch {
		return { available: false, jobs, threads: [] };
	}
}

const turns = new Map<string, { key: string; turn: Turn }>();
// Codex records the start and the end of each turn. Only the kinds, times and
// tool names of the last lines are used.
function lastTurn(file: string): Turn | undefined {
	if (!path.isAbsolute(file) || !file.endsWith(".jsonl")) return undefined;
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		const st = fs.fstatSync(fd);
		if (!st.isFile()) return undefined;
		const key = [st.ino, st.size, st.mtimeMs].join("-");
		const old = turns.get(file);
		if (old?.key === key) return old.turn;
		const buf = Buffer.allocUnsafe(Math.min(tailBytes, st.size));
		const n = fs.readSync(fd, buf, 0, buf.length, st.size - buf.length);
		const turn: Turn = { aborted: false, seen: st.mtimeMs };
		const calls = new Map<string, string>();
		const lines = buf.toString("utf8", 0, n).split("\n");
		if (buf.length < st.size) lines.shift();
		// One line can be longer than the tail. It was written during a turn.
		if (buf.length < st.size && lines.length < 2) turn.open = true;
		for (const line of lines) {
			try {
				const r = JSON.parse(line);
				const kind = text(r.payload?.type) ?? "";
				const id = r.payload?.call_id;
				if (r.type === "event_msg" && /^(task|turn)_started$/.test(kind)) {
					turn.open = true;
					turn.started = time(r.timestamp);
					calls.clear();
				} else if (
					r.type === "event_msg" &&
					/^((task|turn)_complete|turn_aborted)$/.test(kind)
				) {
					turn.open = false;
					turn.aborted = kind === "turn_aborted";
					turn.at = time(r.timestamp);
					calls.clear();
				} else if (r.type === "response_item") {
					// The start of a long turn can be before the tail.
					turn.open ??= true;
					if (/_call$/.test(kind) && typeof id === "string")
						calls.set(id, clean(r.payload.name) || "도구");
					if (/_call_output$/.test(kind)) calls.delete(id);
				}
			} catch {}
		}
		turn.tool = [...calls.values()].at(-1);
		turns.set(file, { key, turn });
		return turn;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

function alive(pid?: number) {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
const running = (job?: Job) =>
	job && ["queued", "running"].includes(job.status);

// A job can say "running" after its process is gone, and a process ID can be
// used again. So an old record alone never means that something works.
function judge(now: number, turn?: Turn, job?: Job, own = true): Status {
	const newer = (turn?.started ?? 0) > (job?.end ?? Infinity);
	if (own && job && !running(job) && !newer) {
		const name =
			{ completed: "완료", failed: "실패", cancelled: "중지" }[job.status] ??
			"상태 미확인";
		return name === "상태 미확인"
			? { name, unknown: true }
			: { name, end: job.end ?? turn?.at ?? turn?.seen ?? job.start ?? now };
	}
	if (turn?.open === false)
		return { name: turn.aborted ? "중지" : "완료", end: turn.at ?? turn.seen };
	const process = running(job) ? alive(job!.pid) : undefined;
	const seen = turn?.seen ?? job?.start;
	const quiet = seen === undefined ? Infinity : now - seen;
	const last = Number.isFinite(quiet)
		? "마지막 기록 " + duration(quiet) + " 전"
		: undefined;
	if (seen === undefined || (!turn?.open && !process))
		return { name: "상태 미확인", unknown: true, note: last };
	if (quiet < working)
		return { name: process === false ? "작업중 추정" : "작업중" };
	if (process === false || (!process && !turn?.tool))
		return { name: "상태 미확인", unknown: true, note: last };
	if (process && turn?.tool && quiet < hour)
		return { name: "작업중", note: turn.tool + " 실행 " + duration(quiet) };
	return { name: "작업중 추정", note: last };
}

export function codexActivity(
	records: CodexRecords,
	roots: string[],
	sessions: string[] = [],
	now = Date.now(),
): CodexActivity {
	const result: CodexActivity = {
		available: records.available,
		groups: [],
		live: 0,
		unknown: 0,
		total: 0,
		observed: new Set(),
	};
	const inside = (cwd: string) =>
		roots.some((root) => cwd === root || cwd.startsWith(root + path.sep));
	const threads = new Map(records.threads.map((t) => [t.id, t]));
	// A job can resume the thread of an earlier job. The newest one counts.
	const jobs = new Map<string, Job>();
	for (const job of [...records.jobs].sort(
		(a, b) => (a.start ?? 0) - (b.start ?? 0),
	))
		jobs.set(job.thread ?? job.id, job);
	const linked = (job?: Job) => !!job && sessions.includes(job.session);
	const children = new Map<string, Thread[]>();
	for (const t of threads.values()) {
		if (!t.parent) continue;
		result.observed.add(agentId(t.parent, t.id));
		let top = t.parent;
		const passed = new Set([t.id]);
		while (threads.get(top)?.parent && !passed.has(top)) {
			passed.add(top);
			top = threads.get(top)!.parent!;
		}
		children.set(top, [...(children.get(top) ?? []), t]);
	}
	const used = new Set<string>();
	const line = (
		status: Status,
		label: string,
		start: number | undefined,
		cwd: string,
		t?: Thread,
	) => {
		result.total++;
		if (status.end === undefined) result.live++;
		if (status.unknown) result.unknown++;
		return (
			[
				"[" + status.name + "] Codex · " + label,
				clean(t?.model),
				clean(t?.effort),
			]
				.filter(Boolean)
				.join(" · ") +
			"\n" +
			[
				activityTime(
					start,
					status.end,
					status.unknown ? "미확인" : "진행",
					now,
				) +
					(start === undefined || status.unknown
						? ""
						: " (" + duration((status.end ?? now) - start) + ")"),
				status.note,
				cwd && !inside(cwd) ? "폴더 " + clean(path.basename(cwd)) : "",
			]
				.filter(Boolean)
				.join(" · ")
		);
	};
	const recent = (end?: number) => end === undefined || now - end < hour;
	for (const t of threads.values()) {
		if (t.parent) continue;
		const job = jobs.get(t.id);
		// Codex starts some helper threads itself, for example to approve a command.
		if (t.source.startsWith('{"subagent')) continue;
		if (!inside(t.cwd) && !linked(job)) continue;
		if (job) used.add(job.id);
		const turn = lastTurn(t.rollout);
		const own = judge(now, turn, job);
		const kids = (children.get(t.id) ?? [])
			.map((child) => ({
				child,
				status: judge(now, lastTurn(child.rollout), job, false),
			}))
			.filter((k) => recent(k.status.end))
			.sort(
				(a, b) =>
					Number(a.status.end !== undefined) -
						Number(b.status.end !== undefined) ||
					Number(!!a.status.unknown) - Number(!!b.status.unknown) ||
					(b.status.end ?? 0) - (a.status.end ?? 0) ||
					a.child.created - b.child.created,
			);
		const last = own.unknown ? turn?.seen : own.end;
		if (!kids.length && !recent(last)) continue;
		const kind = job
			? (job.review ? "플러그인 리뷰 " : "플러그인 작업 ") +
				clean(job.id.slice(-6))
			: (t.originator === "Claude Code"
					? "플러그인 작업 "
					: t.source === "cli"
						? "CLI 세션 "
						: t.source === "exec"
							? "exec 실행 "
							: "앱 세션 ") + clean(t.id.slice(-6));
		const ends = [own.end, ...kids.map((k) => k.status.end)];
		const lines = [line(own, kind, job?.start ?? t.created * 1000, t.cwd, t)];
		let ended = 0;
		for (const { child, status } of kids) {
			const name =
				clean(child.path?.replace(/^\/root\//, "")) ||
				clean(child.nickname) ||
				"agent " + clean(child.id.slice(-6));
			// The folder of the parent is one line above.
			const folder = child.cwd === t.cwd ? "" : child.cwd;
			const row = line(status, name, child.created * 1000, folder, child);
			if (status.end === undefined || ended++ < shown) lines.push("└ " + row);
		}
		result.groups.push({
			lines,
			end: ends.includes(undefined)
				? undefined
				: Math.max(...ends.map((e) => e ?? 0)),
		});
	}
	// The thread can be missing, for example just after the start of a job.
	for (const job of jobs.values()) {
		if (used.has(job.id) || !linked(job)) continue;
		const status = judge(now, undefined, job);
		if (!recent(status.end)) continue;
		if (status.unknown && now - (job.start ?? 0) > hour) continue;
		const label = job.review ? "플러그인 리뷰 " : "플러그인 작업 ";
		result.groups.push({
			lines: [
				line(status, label + clean(job.id.slice(-6)), job.start, job.cwd),
			],
			end: status.end,
		});
	}
	const files = new Set(records.threads.map((t) => t.rollout));
	for (const file of turns.keys()) if (!files.has(file)) turns.delete(file);
	return result;
}
