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
// text, so only the folder where Codex starts is kept.
export type CodexCall = {
	sessions: string[];
	at: number;
	folder: string;
	// The transcript has a result, and the call was not refused.
	ran: boolean;
};
export type ExecThread = {
	id: string;
	cwd: string;
	created: number;
	rollout: string;
};

// The next word of a shell command. Without a text, only the shell knows it.
type Word = { text?: string; end: number };
function nextWord(command: string, from: number): Word | undefined {
	let i = from;
	for (;;)
		if (/[ \t]/.test(command[i] ?? "")) i++;
		else if (command.startsWith("\\\n", i)) i += 2;
		else break;
	// The rest of the line is a comment.
	if (command[i] === "#") return undefined;
	const start = i;
	let text = "";
	let known = true;
	while (i < command.length && !/[\s;&|()<>]/.test(command[i]!)) {
		const quote = command[i]!;
		if (quote === "'") {
			const end = command.indexOf("'", i + 1);
			if (end < 0) return undefined;
			text += command.slice(i + 1, end);
			i = end + 1;
		} else if (quote === '"') {
			for (i++; command[i] !== '"'; i++) {
				if (i >= command.length || command[i] === "`") return undefined;
				if (command[i] === "$") {
					if (command[i + 1] === "(") return undefined;
					known = false;
				}
				if (command[i] === "\\") i++;
				text += command[i] ?? "";
			}
			i++;
		} else {
			if (quote === "`") return undefined;
			if (/[$*?[{]/.test(quote)) known = false;
			if (quote === "\\") i++;
			text += command[i] ?? "";
			i++;
		}
	}
	if (i === start) return undefined;
	if (command[start] === "~") {
		if (!/^~(?:\/|$)/.test(text)) known = false;
		text = os.homedir() + text.slice(1);
	}
	return { text: known ? text : undefined, end: i };
}
// The folder where a shell command runs `codex exec`. This is not a shell. It
// knows one form: `cd` first if needed, then Codex. Any other command has no
// folder here, because a wrong link is worse than a missing one.
export function codexExecFolder(
	command: unknown,
	cwd: string,
): string | undefined {
	if (typeof command !== "string" || !command.includes("codex"))
		return undefined;
	let dir = cwd;
	let word = nextWord(command, command.length - command.trimStart().length);
	const next = () => {
		word = word && nextWord(command, word.end);
		return word?.text;
	};
	for (;;)
		if (word?.text === "cd") {
			const to = next();
			const then =
				word && command.slice(word.end).match(/^[ \t]*(?:&&|;|\n)\s*/);
			if (!to || to.startsWith("-") || !then) return undefined;
			dir = path.resolve(dir, to);
			word = nextWord(command, word!.end + then[0].length);
		} else if (word?.text === "timeout") {
			if (!/^\d+[smh]?$/.test(next() ?? "")) return undefined;
			next();
		} else if (word?.text === "nohup" || /^\w+=/.test(word?.text ?? "")) next();
		else break;
	if (!word?.text || path.basename(word.text) !== "codex") return undefined;
	let runs = false;
	let option = false;
	let folder: string | undefined;
	let end = word.end;
	for (;;) {
		next();
		if (!word) break;
		end = word.end;
		const text: string | undefined = word.text;
		if (text === "--") return runs ? (folder ?? dir) : undefined;
		const inline = text?.match(/^(?:--cd=|-C=?)(.+)$/)?.[1];
		if (inline || text === "-C" || text === "--cd") {
			const to = inline ?? next();
			if (!to || folder) return undefined;
			folder = path.resolve(dir, to);
			end = word!.end;
			option = false;
		} else if (text === "--help" || text === "-h") return undefined;
		else if (text?.startsWith("-")) option = !text.includes("=");
		else if (!runs && (text === "exec" || text === "e")) {
			runs = true;
			option = false;
			// A resumed thread is older than the call.
			const after = nextWord(command, end)?.text;
			if (after === "resume" || after === "help") return undefined;
		} else if (!runs && !option) return undefined;
		else option = false;
	}
	if (!runs) return undefined;
	// The words after a redirect or a substitution are not read.
	const rest = command.slice(end);
	if (!folder && !/^\s*(?:$|[;&|\n#])/.test(rest) && /-C|--cd/.test(rest))
		return undefined;
	return path.isAbsolute(dir) ? (folder ?? dir) : undefined;
}

const real = (dir: string) => {
	try {
		return fs.realpathSync(dir);
	} catch {
		return dir;
	}
};
// The Claude Code session above the process of a thread. An empty session means
// that the process is not from Claude Code, or that this is not certain.
export type ExecLink = { session: string; start: number; running: boolean };
// Finds the threads that a session of the project started. A process link is
// certain. Without one, a call must name the folder and the time of the thread,
// and nothing may point to another session.
export function execThreads(
	threads: ExecThread[],
	links: Map<string, ExecLink>,
	calls: CodexCall[],
	sessions: string[],
): Set<string> {
	const mine = new Set(sessions);
	const result = new Set<string>();
	const found = new Map<string, CodexCall[]>();
	const near = new Map<CodexCall, string[]>();
	const folders = new Map(calls.map((c) => [c.folder, ""]));
	for (const dir of folders.keys()) folders.set(dir, real(dir));
	for (const t of threads) {
		const link = links.get(t.id);
		// Without a session, the thread can still be the one of a call.
		if (link?.session) {
			if (!mine.has(link.session)) continue;
			result.add(t.id);
		}
		// Codex records the start of a thread in whole seconds.
		const own = calls.filter(
			(c) =>
				t.created >= Math.floor(c.at / 1000) &&
				t.created * 1000 <= c.at + late &&
				folders.get(c.folder) === real(t.cwd),
		);
		if (own.length) found.set(t.id, own);
		for (const c of own) near.set(c, [...(near.get(c) ?? []), t.id]);
	}
	for (const [id, own] of found) {
		// More threads than calls means that something else started one of them.
		const rivals = new Set(own.flatMap((c) => near.get(c)!));
		if (
			!links.has(id) &&
			rivals.size <= own.filter((c) => c.ran).length &&
			own.every((c) => c.sessions.every((s) => mine.has(s)))
		)
			result.add(id);
	}
	return result;
}

type Process = {
	parent: number;
	start: number;
	name: string;
};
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
		// The output of `codex exec --json` can also be a .jsonl file.
		const name = path.basename(file);
		if (/^rollout-.+\.jsonl$/.test(name))
			logs.set(pid, [...(logs.get(pid) ?? []), name]);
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

type Codex = {
	pid: number;
	start: number;
	// Kept when the parents end before Codex.
	session?: string;
	files?: string[];
};
const running = new Map<string, Codex>();
const links = new Map<string, ExecLink>();
const checked = new Map<string, string>();
// Finds the Claude Code session above each running Codex, and the threads from
// the logs that it holds open. `ps` runs each time, but `lsof` only for a new
// process, a new open turn, whose start is the key of a thread, or a thread that
// goes back to an older process.
export async function execLinks(
	homes: string[],
	threads: (ExecThread & { key?: string; sub?: boolean })[],
	now: number,
) {
	const known = new Set(threads.map((t) => t.id));
	for (const map of [links, checked])
		for (const id of map.keys()) if (!known.has(id)) map.delete(id);
	const roots = threads.filter((t) => !t.sub);
	if (!roots.length) return new Map<string, ExecLink>();
	const subs = new Set(
		threads.filter((t) => t.sub).map((t) => path.basename(t.rollout)),
	);
	const holder = (t: ExecThread) =>
		[...running.values()]
			.filter((p) => p.files?.includes(path.basename(t.rollout)))
			.sort((a, b) => b.start - a.start)[0];
	try {
		const all = await processes();
		const seen = new Set<string>();
		for (const [pid, p] of all) {
			if (!/^codex(?:-(?:x86|aarch|arm).*)?$/.test(p.name)) continue;
			const key = pid + "-" + p.start;
			seen.add(key);
			const codex = running.get(key) ?? { pid, start: p.start };
			running.set(key, codex);
			const passed = new Set([pid]);
			for (let up = p.parent; !codex.session && !passed.has(up); ) {
				passed.add(up);
				const parent = all.get(up);
				if (!parent) break;
				codex.session = sessionOf(homes, up, parent.start);
				up = parent.parent;
			}
		}
		for (const key of running.keys()) if (!seen.has(key)) running.delete(key);
		const open = roots.filter(
			(t) => t.key !== undefined && checked.get(t.id) !== t.key,
		);
		// The list of an older process can be from before the end of the last one.
		const older = roots.some(
			(t) => (holder(t)?.start ?? Infinity) < (links.get(t.id)?.start ?? 0),
		);
		const every = older || open.some((t) => !holder(t));
		const look = [...running.values()].filter(
			(p) => every || !p.files || (!p.files.length && now - p.start < slack),
		);
		if (look.length) {
			const logs = await openLogs(look.map((p) => p.pid));
			for (const p of look) p.files = logs.get(p.pid) ?? [];
		}
		// An open turn in the log means that its process has the log open. Only a
		// new thread without a turn needs another try.
		for (const t of open)
			if (t.key || now - t.created * 1000 > slack) checked.set(t.id, t.key!);
		for (const t of roots) {
			const p = holder(t);
			const old = links.get(t.id);
			if (!p) {
				if (old) links.set(t.id, { ...old, running: false });
				continue;
			}
			// A server of several threads does not tell who asked for each one.
			const single = p.files!.every(
				(f) => f === path.basename(t.rollout) || subs.has(f),
			);
			links.set(t.id, {
				session: (single && p.session) || "",
				start: p.start,
				running: true,
			});
		}
		return new Map(links);
	} catch {
		// The next refresh tries again. Until then, the process of an open turn is
		// not known, so a call must not decide.
		const result = new Map(links);
		for (const t of roots)
			if (t.key !== undefined && !result.has(t.id))
				result.set(t.id, { session: "", start: 0, running: false });
		return result;
	}
}
