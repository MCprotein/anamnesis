import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
// The clocks of a process and its records differ by a few seconds.
const slack = 60000;
// A direct call starts its thread within four seconds. A longer wait, for example
// for a permission, is not a match, because it could be the thread of another call.
const early = 1000;
const late = 10000;

// A Claude Code shell call that runs `codex exec`. The command can hold prompt
// text, so only the folders where Codex starts are kept.
export type CodexCall = { sessions: string[]; at: number; folders: string[] };
export type ExecThread = {
	id: string;
	cwd: string;
	created: number;
	rollout: string;
};

const value = `("(?:\\\\.|[^"\\\\])*"|'[^']*'|(?:\\\\.|[^\\s;&|()"'\\\\])+)`;
const gap = "(?:\\\\\\n|[ \\t])+";
const invocation = new RegExp(
	`(?<![\\w.-])codex(?:${gap}[^\\s;&|]+){0,16}?${gap}(?:exec|e)(?=\\s|$)`,
	"g",
);
const change = new RegExp(`(?:^|[\\s;&|(])cd[ \\t]+${value}`, "g");
const option = new RegExp(`\\s(?:-C[ \\t]*=?|--cd(?:=|[ \\t]+))${value}`);
const simple = /(?:"(?:\\.|[^"\\])*"|'[^']*'|\\[\s\S]|[^;&|\n"'\\])*/y;

function resolve(base: string | undefined, raw: string) {
	const literal = raw.startsWith("'");
	// Only the shell knows the value of a variable.
	if (!literal && /[$`]/.test(raw)) return undefined;
	let dir = /^["']/.test(raw) ? raw.slice(1, -1) : raw;
	if (!literal) dir = dir.replace(/\\(.)/g, "$1");
	if (/^~(?=\/|$)/.test(raw)) dir = os.homedir() + dir.slice(1);
	if (path.isAbsolute(dir)) return path.normalize(dir);
	return base === undefined ? undefined : path.resolve(base, dir);
}
// The folders where a shell command runs `codex exec`.
export function codexExecFolders(command: unknown, cwd: string): string[] {
	if (typeof command !== "string" || !command.includes("codex")) return [];
	const folders = new Set<string>();
	for (const m of command.matchAll(invocation)) {
		let dir: string | undefined = path.isAbsolute(cwd) ? cwd : undefined;
		for (const cd of command.slice(0, m.index).matchAll(change))
			dir = resolve(dir, cd[1]!);
		simple.lastIndex = m.index;
		const own = simple.exec(command)?.[0].match(option)?.[1];
		if (own) dir = resolve(dir, own);
		if (dir) folders.add(dir);
	}
	return [...folders];
}

const real = (dir: string) => {
	try {
		return fs.realpathSync(dir);
	} catch {
		return dir;
	}
};
// Finds the threads that a session of the project started. A process link is
// certain. Without one, a call must name the folder and the time of the thread,
// and nothing may point to another session.
export function execThreads(
	threads: ExecThread[],
	links: Map<string, string>,
	calls: CodexCall[],
	sessions: string[],
): Set<string> {
	const mine = new Set(sessions);
	const result = new Set<string>();
	const found = new Map<string, CodexCall[]>();
	for (const t of threads) {
		const link = links.get(t.id);
		if (link !== undefined) {
			if (!mine.has(link)) continue;
			result.add(t.id);
		}
		const at = t.created * 1000;
		const near = calls.filter((c) => at >= c.at - early && at <= c.at + late);
		if (!near.length) continue;
		const cwd = real(t.cwd);
		const own = near.filter((c) => c.folders.some((f) => real(f) === cwd));
		if (own.length) found.set(t.id, own);
	}
	for (const [id, own] of found) {
		// More threads than calls means that something else started one of them.
		const rivals = [...found.values()].filter((other) =>
			other.some((c) => own.includes(c)),
		);
		if (
			rivals.length <= own.length &&
			own.every((c) => c.sessions.every((s) => mine.has(s)))
		)
			result.add(id);
	}
	return result;
}

type Process = { parent: number; start: number; name: string };
async function processes() {
	const { stdout } = await exec(
		"ps",
		// The arguments of a process can hold a prompt, so read only its name.
		["-A", "-o", "pid=,ppid=,lstart=,comm="],
		{
			timeout: 1000,
			maxBuffer: 8 * 1024 * 1024,
			env: { ...process.env, LC_ALL: "C" },
		},
	);
	const found = new Map<number, Process>();
	for (const line of stdout.split("\n")) {
		const m = line.match(
			/^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.+?)\s*$/,
		);
		if (m)
			found.set(Number(m[1]), {
				parent: Number(m[2]),
				start: Date.parse(m[3]!),
				name: path.basename(m[4]!),
			});
	}
	return found;
}
// The .key files next to the registry are secrets, so read only <pid>.json.
function sessionOf(homes: string[], pid: number, start: number) {
	for (const home of homes)
		try {
			const file = path.join(home, "sessions", pid + ".json");
			const st = fs.lstatSync(file);
			if (!st.isFile() || st.size > 256 * 1024) continue;
			const r = JSON.parse(fs.readFileSync(file, "utf8"));
			if (typeof r?.sessionId !== "string" || r.pid !== pid) continue;
			// A later process can have the ID of a Claude Code process that is gone.
			if (!(start <= r.startedAt + slack)) continue;
			return r.sessionId as string;
		} catch {}
	return undefined;
}
// A running Codex keeps the logs of its threads open. Returns the file names.
async function openLogs(pids: number[]) {
	const logs = new Map<number, string[]>();
	const add = (pid: number, file: string) => {
		if (file.endsWith(".jsonl"))
			logs.set(pid, [...(logs.get(pid) ?? []), path.basename(file)]);
	};
	if (process.platform === "linux") {
		for (const pid of pids)
			try {
				const dir = `/proc/${pid}/fd`;
				for (const fd of fs.readdirSync(dir))
					try {
						add(pid, fs.readlinkSync(path.join(dir, fd)));
					} catch {}
			} catch {}
		return logs;
	}
	let out = "";
	try {
		out = (
			await exec("lsof", ["-nP", "-w", "-p", pids.join(","), "-Fpn"], {
				timeout: 1000,
				maxBuffer: 8 * 1024 * 1024,
			})
		).stdout;
	} catch (error) {
		// It also fails when one of the processes is gone.
		const e = error as { code?: unknown; stdout?: unknown };
		if (e.code !== 1) throw error;
		out = String(e.stdout ?? "");
	}
	let pid = 0;
	for (const line of out.split("\n"))
		if (line.startsWith("p")) pid = Number(line.slice(1));
		else if (line.startsWith("n")) add(pid, line.slice(1));
	return logs;
}

// The parents of a process are gone after its end, so keep what was seen.
const links = new Map<string, string>();
const checked = new Map<string, string>();
// Finds the Claude Code session above each running `codex exec`. The key of a
// thread changes with its turn, because another session can resume the thread.
export async function execLinks(
	homes: string[],
	threads: (ExecThread & { key?: string })[],
	now: number,
) {
	const known = new Set(threads.map((t) => t.id));
	for (const map of [links, checked])
		for (const id of map.keys()) if (!known.has(id)) map.delete(id);
	const open = threads.filter(
		(t) => t.key !== undefined && checked.get(t.id) !== t.key,
	);
	if (open.length)
		try {
			const all = await processes();
			const owners = new Map<number, string>();
			for (const [pid, p] of all) {
				if (!/^codex(?!\w)/.test(p.name)) continue;
				const passed = new Set([pid]);
				for (let up = p.parent; up > 1 && !passed.has(up); ) {
					passed.add(up);
					const parent = all.get(up);
					if (!parent) break;
					const session = sessionOf(homes, up, parent.start);
					if (session) {
						owners.set(pid, session);
						break;
					}
					up = parent.parent;
				}
			}
			const logs = owners.size
				? await openLogs([...owners.keys()])
				: new Map<number, string[]>();
			for (const t of open) {
				const pid = [...logs].find(([, files]) =>
					files.includes(path.basename(t.rollout)),
				)?.[0];
				if (pid !== undefined) links.set(t.id, owners.get(pid)!);
				// A new process can be visible before its log is open.
				if (pid !== undefined || now - t.created * 1000 > slack)
					checked.set(t.id, t.key!);
			}
		} catch {
			// The next refresh tries again.
		}
	return new Map(links);
}
