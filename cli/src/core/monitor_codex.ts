import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { clean, duration, working } from "./claude_usage.js";
import {
	type CodexCall,
	type ExecLink,
	execLinks,
	execThreads,
	processes,
} from "./monitor_codex_exec.js";
import { activityTime, agentId } from "./monitor_events.js";

const exec = promisify(execFile);
const hour = 3600000;
const tailBytes = 256 * 1024;
const jobBytes = 4 * 1024 * 1024;
// A job without a thread row is shown this long while it has no end.
const jobWindow = 6 * hour;
const shown = 5;
// A tool can run this long without a new line in the log.
const threadWindow = 6 * hour;
// The two clocks of a job and its thread differ by a few seconds.
const slack = 60000;
// Without a process to check, an open tool is no sign of work after this time.
const guess = hour / 2;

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
	updated: number;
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
	// The process ID now belongs to a process that started after the job.
	reused?: boolean;
	// The start of the process is not known, so it can be another process.
	unchecked?: boolean;
};
type Turn = {
	open?: boolean;
	aborted: boolean;
	started?: number;
	// The last line of an earlier turn.
	before?: number;
	at?: number;
	tool?: string;
	seen: number;
};
type Status = {
	name: string;
	end?: number;
	unknown?: boolean;
	note?: string;
	// The last sign of life, and how long a row without an end stays after it.
	seen?: number;
	keep?: number;
};
export type CodexRecords = {
	available: boolean;
	threads: Thread[];
	jobs: Job[];
	// The Claude Code session whose process started a thread.
	links: Map<string, ExecLink>;
};
// One root thread and its subagents. The lines stay together on the screen.
// The IDs are those of the hook rows of the same subagents.
export type CodexGroup = { lines: string[]; ids: string[]; end?: number };
export type CodexActivity = {
	available: boolean;
	groups: CodexGroup[];
	live: number;
	unknown: number;
	total: number;
	// The hook collector can see the same subagents. Only those with a row count.
	observed: Set<string>;
	// When a subagent ended, also without a row. A hook can miss that end.
	ended: Map<string, number>;
};

const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const time = (v: unknown) => {
	const at = typeof v === "string" ? Date.parse(v) : NaN;
	return Number.isFinite(at) ? at : undefined;
};

// Profiles can share one projects folder through a link.
function claudeHomes(home: string) {
	try {
		return [home, path.dirname(fs.realpathSync(path.join(home, "projects")))];
	} catch {
		return [home];
	}
}
const jobCache = new Map<string, { key: string; job?: Job }>();
// The Codex plugin of Claude Code writes one file for each job. The title, the
// summary and the result can hold prompt text, so they are not kept.
function readJobs(homes: string[], now: number) {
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

// An open turn proves nothing if its process ID was used again.
async function checkProcesses(jobs: Job[]) {
	const open = jobs.filter((j) => running(j) && alive(j.pid));
	if (!open.length) return jobs;
	let out = "";
	try {
		const pids = open.map((j) => j.pid).join(",");
		out = (
			await exec("ps", ["-o", "pid=,lstart=", "-p", pids], {
				timeout: 1000,
				env: { ...process.env, LC_ALL: "C" },
			})
		).stdout;
	} catch (error) {
		// It also fails when one of the processes is gone.
		out = String((error as { stdout?: unknown }).stdout ?? "");
	}
	const starts = new Map(
		out.split("\n").map((line) => {
			const [, pid, at] = line.match(/^\s*(\d+)\s+(.+?)\s*$/) ?? [];
			return [Number(pid), Date.parse(at ?? "")];
		}),
	);
	return jobs.map((j) => {
		if (!open.includes(j)) return j;
		const at = starts.get(j.pid!);
		if (!at || !j.start) return { ...j, unchecked: true };
		return at > j.start + slack ? { ...j, reused: true } : j;
	});
}

type Columns = { threads: Set<string>; edges: boolean };
const required = [
	"id",
	"rollout_path",
	"cwd",
	"source",
	"created_at",
	"updated_at",
];
// The title, name and first message of a thread hold prompt text. A parent can
// be quiet while its subagents work, so the parents are read too.
function threadSql(ids: string[], columns?: Columns) {
	const known = ids.filter((id) => /^[\w-]{1,64}$/.test(id));
	const optional = (name: string) =>
		!columns || columns.threads.has(name) ? "t." + name : "NULL";
	const edges =
		!columns || columns.edges
			? "thread_spawn_edges"
			: "(SELECT NULL AS parent_thread_id,NULL AS child_thread_id)";
	return `WITH RECURSIVE recent AS (
 SELECT id FROM threads
 WHERE updated_at BETWEEN unixepoch()-${threadWindow / 1000} AND unixepoch()+60
 ORDER BY updated_at DESC LIMIT 600),
 tree(id) AS (SELECT id FROM recent UNION
 SELECT id FROM threads WHERE id IN (${known.map((id) => `'${id}'`).join(",")}) UNION
 SELECT e.parent_thread_id FROM tree JOIN ${edges} e ON e.child_thread_id=tree.id)
 SELECT t.id,t.cwd,t.created_at AS created,t.updated_at AS updated,t.rollout_path AS rollout,
 ${optional("agent_path")} AS path,${optional("agent_nickname")} AS nickname,
 ${optional("model")} AS model,${optional("reasoning_effort")} AS effort,
 substr(t.source,1,12) AS source,${optional("originator")} AS originator,
 e.parent_thread_id AS parent
 FROM tree JOIN threads t ON t.id=tree.id
 LEFT JOIN ${edges} e ON e.child_thread_id=t.id;`;
}

async function readThreads(home: string, ids: string[]) {
	const state = path.join(sqliteHome(home), "state_5.sqlite");
	if (!fs.existsSync(state)) return [];
	const query = async (sql: string) => {
		const { stdout } = await exec(
			"sqlite3",
			[
				"-batch",
				"-init",
				os.devNull,
				"-readonly",
				"-json",
				state,
				"PRAGMA trusted_schema=OFF;PRAGMA query_only=ON;" + sql,
			],
			{ timeout: 1200, maxBuffer: 1024 * 1024 },
		);
		return JSON.parse(stdout.trim() || "[]");
	};
	try {
		return (await query(threadSql(ids))) as Thread[];
	} catch (error) {
		// Older Codex releases have fewer columns and no table of subagents.
		if (!/no such (column|table)/.test(String(error))) throw error;
		const rows: { part: string; name: string }[] = await query(
			`SELECT 'thread' AS part,name FROM pragma_table_info('threads')
 UNION ALL SELECT 'edge',name FROM pragma_table_info('thread_spawn_edges');`,
		);
		const of = (part: string) =>
			new Set(rows.filter((r) => r.part === part).map((r) => r.name));
		const columns = { threads: of("thread"), edges: of("edge").size > 0 };
		if (required.some((name) => !columns.threads.has(name))) throw error;
		return (await query(threadSql(ids, columns))) as Thread[];
	}
}

export async function codexRecords(
	// Without a Claude Code folder the jobs of its plugin are not read.
	claudeHome?: string,
	home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
	now = Date.now(),
): Promise<CodexRecords> {
	const homes = claudeHome ? claudeHomes(claudeHome) : [];
	const found = readJobs(homes, now);
	const ids = found.flatMap((j) => j.thread ?? []);
	const table = homes.length ? processes() : undefined;
	// A failure is handled later.
	table?.catch(() => {});
	const [jobs, threads] = await Promise.all([
		checkProcesses(found),
		readThreads(home, ids).catch(() => undefined),
	]);
	const helper = (t: Thread) => !!t.parent || t.source.startsWith('{"subagent');
	const links =
		table && threads
			? await execLinks(
					homes,
					threads.map((t) => {
						if (helper(t)) return { ...t, sub: true };
						const turn = lastTurn(t.rollout);
						// Empty: the log has no turn yet. Not defined: the turn ended.
						const key = turn?.open ? String(turn.started) : "";
						return { ...t, key: turn?.open === false ? undefined : key };
					}),
					now,
					table,
				)
			: new Map<string, ExecLink>();
	// The record of a plugin job already names its session.
	for (const t of threads ?? [])
		if (ids.includes(t.id) || t.originator === "Claude Code")
			links.delete(t.id);
	return { available: !!threads, jobs, threads: threads ?? [], links };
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
		let previous: number | undefined;
		const lines = buf.toString("utf8", 0, n).split("\n");
		if (buf.length < st.size) lines.shift();
		for (const line of lines) {
			try {
				const r = JSON.parse(line);
				const kind = text(r.payload?.type) ?? "";
				const id = r.payload?.call_id;
				const at = time(r.timestamp);
				if (r.type === "event_msg" && /^(task|turn)_started$/.test(kind)) {
					turn.open = true;
					turn.started = at;
					turn.before = previous;
					previous = at;
					calls.clear();
				} else if (
					r.type === "event_msg" &&
					/^((task|turn)_complete|turn_aborted)$/.test(kind)
				) {
					turn.open = false;
					turn.aborted = kind === "turn_aborted";
					turn.at = at;
					previous = at;
					calls.clear();
				} else if (r.type === "response_item") {
					// The start of a long turn can be before the tail.
					turn.open ??= true;
					previous = at ?? previous;
					if (/_call$/.test(kind) && typeof id === "string")
						calls.set(id, clean(r.payload.name) || "도구");
					// A tool_search_call ends with a tool_search_output.
					if (/_output$/.test(kind)) calls.delete(id);
				}
			} catch {}
		}
		// Codex writes little between turns. So a tail without a start or an end is
		// from the middle of a long turn.
		if (buf.length < st.size) turn.open ??= true;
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
function judge(now: number, last?: Turn, job?: Job, own = true): Status {
	let turn = last;
	// A job can resume a thread. The end of an earlier turn is not its end.
	if (
		own &&
		running(job) &&
		turn?.open === false &&
		(turn.at ?? turn.seen) < (job!.start ?? 0)
	)
		turn = { aborted: false, seen: Math.max(turn.seen, job!.start!) };
	const ended = job && !running(job) ? job.end : undefined;
	// The user can continue the thread. A cancelled or failed job can also leave
	// its turn at work, because the plugin does not wait for the end of the turn.
	// A turn that starts just after the end can also be the last thing that a
	// cancelled job did. It is a new turn if the job had an earlier one, or if it
	// goes on.
	const start = turn?.started ?? 0;
	const newer =
		ended !== undefined &&
		(start > ended + slack ||
			(start > ended && (turn?.before ?? -1) >= (job!.start ?? 0)) ||
			(!!turn?.open &&
				(turn.seen > ended + slack ||
					(start > ended && now - turn.seen < working))));
	if (own && job && !running(job) && !newer) {
		const name =
			{ completed: "완료", failed: "실패", cancelled: "중지" }[job.status] ??
			"상태 미확인";
		return name === "상태 미확인"
			? { name, unknown: true, seen: job.end ?? turn?.seen ?? job.start }
			: { name, end: job.end ?? turn?.at ?? turn?.seen ?? job.start ?? now };
	}
	if (turn?.open === false)
		return { name: turn.aborted ? "중지" : "완료", end: turn.at ?? turn.seen };
	const process = running(job) ? !job!.reused && alive(job!.pid) : undefined;
	const seen = turn?.seen ?? job?.start;
	const quiet = seen === undefined ? Infinity : now - seen;
	const note = Number.isFinite(quiet)
		? "마지막 기록 " + duration(quiet) + " 전"
		: undefined;
	const unknown = { name: "상태 미확인", unknown: true, note, seen };
	if (seen === undefined || (!turn?.open && !process)) return unknown;
	if (quiet < working)
		return { name: process === false ? "작업중 추정" : "작업중" };
	// The job of this subagent ended, or a later job resumed the thread. The
	// process of the later job says nothing about it.
	const left =
		!own &&
		(running(job)
			? seen < (job!.start ?? 0)
			: ended !== undefined && seen <= ended + slack);
	if (process === false || left || (!process && !turn?.tool)) return unknown;
	// A stopped process also leaves an open tool. A long tool looks the same.
	if (!process && quiet >= guess) return { ...unknown, keep: threadWindow };
	if (process && !job!.unchecked && turn?.tool && quiet < hour)
		return { name: "작업중", note: turn.tool + " 실행 " + duration(quiet) };
	return { name: "작업중 추정", note };
}

export function codexActivity(
	records: CodexRecords,
	roots: string[],
	sessions: string[] = [],
	now = Date.now(),
	calls: CodexCall[] = [],
): CodexActivity {
	const result: CodexActivity = {
		available: records.available,
		groups: [],
		live: 0,
		unknown: 0,
		total: 0,
		observed: new Set(),
		ended: new Map(),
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
	const started = execThreads(
		records.threads.filter(
			(t) =>
				!jobs.has(t.id) && (t.source === "exec" || records.links.has(t.id)),
		),
		records.links,
		calls,
		sessions,
	);
	const children = new Map<string, Thread[]>();
	for (const t of threads.values()) {
		if (!t.parent) continue;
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
	const recent = (s: Status) =>
		s.unknown
			? now - (s.seen ?? 0) < (s.keep ?? hour)
			: s.end === undefined || now - s.end < hour;
	for (const t of threads.values()) {
		if (t.parent) continue;
		const job = jobs.get(t.id);
		// Codex starts some helper threads itself, for example to approve a command.
		if (t.source.startsWith('{"subagent')) continue;
		if (!inside(t.cwd) && !linked(job) && !started.has(t.id)) continue;
		if (job) used.add(job.id);
		const link = job ? undefined : records.links.get(t.id);
		let turn = lastTurn(t.rollout);
		// `codex exec resume` runs, but its turn is not in the log yet.
		if (
			link?.session &&
			link.running &&
			turn?.open === false &&
			(turn.at ?? turn.seen) < link.start
		)
			turn = { open: true, aborted: false, seen: link.start };
		const own = judge(now, turn, job);
		const kids = (children.get(t.id) ?? [])
			.map((child) => {
				const status = judge(now, lastTurn(child.rollout), job, false);
				status.seen ??= child.updated * 1000;
				if (status.end !== undefined)
					for (const parent of [child.parent!, t.id])
						result.ended.set(agentId(parent, child.id), status.end);
				return { child, status };
			})
			.filter((k) => recent(k.status))
			.sort(
				(a, b) =>
					Number(a.status.end !== undefined) -
						Number(b.status.end !== undefined) ||
					Number(!!a.status.unknown) - Number(!!b.status.unknown) ||
					(b.status.end ?? 0) - (a.status.end ?? 0) ||
					a.child.created - b.child.created,
			);
		// The log can be missing. Then only the database knows the last write.
		own.seen ??= t.updated * 1000;
		if (!kids.length && !recent(own)) continue;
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
		const created = t.created * 1000;
		const resumed = link?.session && created < link.start - slack;
		const start = job?.start ?? (resumed ? link.start : created);
		const ends = [own.end, ...kids.map((k) => k.status.end)];
		const lines = [line(own, kind, start, t.cwd, t)];
		const ids: string[] = [];
		let ended = 0;
		for (const { child, status } of kids) {
			const name =
				clean(child.path?.replace(/^\/root\//, "")) ||
				clean(child.nickname) ||
				"agent " + clean(child.id.slice(-6));
			// The folder of the parent is one line above.
			const folder = child.cwd === t.cwd ? "" : child.cwd;
			const row = line(status, name, child.created * 1000, folder, child);
			if (status.end !== undefined && ended++ >= shown) continue;
			lines.push("└ " + row);
			ids.push(agentId(child.parent!, child.id), agentId(t.id, child.id));
		}
		result.groups.push({
			lines,
			ids,
			end: ends.includes(undefined)
				? undefined
				: Math.max(...ends.map((e) => e ?? 0)),
		});
	}
	// The thread can be missing, for example just after the start of a job.
	for (const job of jobs.values()) {
		if (used.has(job.id) || !linked(job)) continue;
		const status = judge(now, undefined, job);
		if (!recent(status)) continue;
		const label = job.review ? "플러그인 리뷰 " : "플러그인 작업 ";
		result.groups.push({
			lines: [
				line(status, label + clean(job.id.slice(-6)), job.start, job.cwd),
			],
			ids: [],
			end: status.end,
		});
	}
	result.groups = [
		...result.groups.filter((g) => g.end === undefined),
		...result.groups
			.filter((g) => g.end !== undefined)
			.sort((a, b) => b.end! - a.end!)
			.slice(0, shown),
	];
	// The hooks can know a subagent that has no row here.
	result.observed = new Set(result.groups.flatMap((g) => g.ids));
	const files = new Set(records.threads.map((t) => t.rollout));
	for (const file of turns.keys()) if (!files.has(file)) turns.delete(file);
	return result;
}
