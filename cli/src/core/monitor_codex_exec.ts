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
const late = 5000;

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
// Codex is the command itself, not a word that another command looks for.
const position =
	/(?:^|[;&|({\n!]|\s-\w*c\s+["']|\b(?:if|then|else|do|while)\s)\s*(?:(?:\w+=(?:"[^"]*"|'[^']*'|[^\s"']*)|nohup|env|time|command|exec|setsid|g?timeout(?:\s+-\S+)*\s+[\d.]+\w?)\s+)*(?:[\w.~/-]*\/)?$/;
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
		if (!position.test(command.slice(Math.max(0, m.index - 300), m.index)))
			continue;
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
		// Codex records the start of a thread in whole seconds.
		const near = calls.filter(
			(c) => t.created >= Math.floor(c.at / 1000) && at <= c.at + late,
		);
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

type Process = {
	parent: number;
	start: number;
	terminal: boolean;
	name: string;
};
async function processes() {
	const { stdout } = await exec(
		"ps",
		// The arguments of a process can hold a prompt, so read only its name.
		["-A", "-o", "pid=,ppid=,lstart=,tty=,comm="],
		{
			timeout: 1000,
			maxBuffer: 8 * 1024 * 1024,
			env: { ...process.env, LC_ALL: "C" },
		},
	);
	const found = new Map<number, Process>();
	for (const line of stdout.split("\n")) {
		const m = line.match(
			/^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(\S+)\s+(.+?)\s*$/,
		);
		if (m)
			found.set(Number(m[1]), {
				parent: Number(m[2]),
				start: Date.parse(m[3]!),
				terminal: !/^[?-]+$/.test(m[4]!),
				name: path.basename(m[5]!),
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
// Finds the Claude Code session above each running Codex. An empty session means
// that the user started it in a terminal. The key of a thread is the start of its
// open turn, because another session can resume the thread.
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
				if (!/^codex(?:-(?:x86|aarch|arm).*)?$/.test(p.name)) continue;
				if (p.terminal) owners.set(pid, "");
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
				const own = pid === undefined ? undefined : owners.get(pid);
				// A server of several threads does not tell who asked for each one.
				const shared =
					own !== undefined &&
					threads.filter((o) =>
						logs.get(pid!)!.includes(path.basename(o.rollout)),
					).length > 1;
				if (own !== undefined && !shared) links.set(t.id, own);
				// An open turn in the log means that its process has the log open. Only a
				// new thread without a turn needs another try.
				if (own !== undefined || t.key || now - t.created * 1000 > slack)
					checked.set(t.id, t.key!);
			}
		} catch {
			// The next refresh tries again.
		}
	return new Map(links);
}
