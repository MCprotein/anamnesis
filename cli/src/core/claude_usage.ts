import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { claudeConfigDir } from "./checkpoint_transcript_locate.js";
import { activityTime } from "./monitor_events.js";

const minute = 60000;
const hour = 60 * minute;
const working = 90000;
const chunkBytes = 4 * 1024 * 1024;
const headBytes = 256 * 1024;
const safeLabel = /^[\w.-]{1,48}$/;
const notification =
	/<task-notification>\s*<task-id>([\w-]+)<\/task-id>([\s\S]*?)<\/task-notification>/g;

type Json = Record<string, unknown>;
type Message = {
	at: number;
	input: number;
	read: number;
	write: number;
	output: number;
	cwd: string;
	sub: boolean;
};
type Cursor = {
	ino: number;
	offset: number;
	skipping: boolean;
	skippedAt?: number;
	cwd?: string;
	start?: number;
};
type Shell = { file: string; cwd: string; start: number; end?: number };
type Source = { file: string; stat: fs.Stats; sub: boolean };
export type ClaudeTotals = { total: number; net: number; subagent: number };
export type ClaudeWindow = { project: ClaudeTotals; local: ClaudeTotals };
export interface ClaudeUsage {
	available: boolean;
	partial: boolean;
	five: ClaudeWindow;
	fifteen: ClaudeWindow;
	sixty: ClaudeWindow;
	agents: ClaudeActivity;
	shells: ClaudeActivity;
}
export type ClaudeActivity = {
	running: string[];
	unknown: string[];
	ended: string[];
};

function object(value: unknown): Json | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Json)
		: undefined;
}
const count = (value: unknown) =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

// Only the harness writes these three record shapes. Other lines can quote the same tag.
function notices(r: Json): string {
	const attachment = object(r.attachment);
	const origin = object(r.origin);
	const content =
		r.type === "queue-operation"
			? r.content
			: attachment?.type === "queued_command" &&
					attachment.commandMode === "task-notification"
				? attachment.prompt
				: r.type === "user" && origin?.kind === "task-notification"
					? object(r.message)?.content
					: undefined;
	if (typeof content === "string") return content;
	return Array.isArray(content)
		? content.map((b) => object(b)?.text ?? "").join("\n")
		: "";
}

function* transcripts(
	projects: string,
	since: number,
	unreadable: () => void,
): Generator<Source> {
	function* walk(dir: string, sub: boolean): Generator<Source> {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadable();
			return;
		}
		for (const entry of entries) {
			const file = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				yield* walk(sub ? file : path.join(file, "subagents"), true);
			} else if (
				entry.isFile() &&
				entry.name.endsWith(".jsonl") &&
				(!sub || entry.name.startsWith("agent-"))
			) {
				let stat: fs.Stats | undefined;
				try {
					stat = fs.lstatSync(file, { throwIfNoEntry: false });
				} catch {
					// A folder can be listed but not entered.
					unreadable();
				}
				if (stat?.isFile() && stat.mtimeMs > since) yield { file, stat, sub };
			}
		}
	}
	for (const entry of fs.readdirSync(projects, { withFileTypes: true }))
		if (entry.isDirectory())
			yield* walk(path.join(projects, entry.name), false);
}

function activity(
	rows: { start?: number; end?: number; seen: number; text: string[] }[],
	now: number,
): ClaudeActivity {
	const line = (r: (typeof rows)[number], open: string, state: string) =>
		[activityTime(r.start, r.end, open, now), r.text[0], state, r.text[1]].join(
			" · ",
		);
	const result: ClaudeActivity = { running: [], unknown: [], ended: [] };
	for (const r of rows.sort(
		(a, b) => (b.end ?? b.start ?? b.seen) - (a.end ?? a.start ?? a.seen),
	)) {
		if (r.end !== undefined) {
			if (result.ended.length < 5) result.ended.push(line(r, "", "종료"));
		} else if (now - r.seen < working)
			result.running.push(line(r, "진행 추정", "작업 중 추정"));
		else result.unknown.push(line(r, "미확인", "종료 미확인"));
	}
	return result;
}

/**
 * Reads local Claude Code transcripts of the current profile. Message text, commands,
 * descriptions and names are never kept: only counters, times, folders and identifiers.
 */
export function claudeUsage(
	home = claudeConfigDir(process.env),
	maxBytes = 256 * 1024 * 1024,
) {
	const buf = Buffer.allocUnsafe(chunkBytes);
	const cursors = new Map<string, Cursor>();
	const messages = new Map<string, Message>();
	const shells = new Map<string, Shell>();
	// Files are not read in time order, so an end can come before its start.
	const ends = new Map<string, number>();
	let budget = 0;

	function finish(id: string, at: number) {
		const shell = shells.get(id);
		if (shell) shell.end ??= at;
		else if (!ends.has(id)) ends.set(id, at);
	}

	function consume(source: Source, c: Cursor, line: Buffer, since: number) {
		const usage = line.includes('"usage"') && line.includes('"assistant"');
		if (
			!usage &&
			!line.includes('"backgroundTaskId"') &&
			!line.includes("<task-notification>") &&
			!line.includes('"task_id"')
		)
			return;
		const r = object(JSON.parse(line.toString("utf8")));
		if (!r) return;
		const at = Date.parse(String(r.timestamp));
		if (typeof r.cwd === "string" && path.isAbsolute(r.cwd)) c.cwd = r.cwd;
		const cwd = c.cwd ?? "";
		if (r.type === "assistant") {
			const m = object(r.message);
			const u = object(m?.usage);
			if (!u || typeof m?.id !== "string" || !(at > since)) return;
			const next: Message = {
				at,
				input: count(u.input_tokens),
				read: count(u.cache_read_input_tokens),
				write: count(u.cache_creation_input_tokens),
				output: count(u.output_tokens),
				cwd,
				sub: source.sub,
			};
			const old = messages.get(m.id);
			if (old) {
				// A resumed or forked session copies lines. The choice must not depend on file order.
				const keep =
					old.sub !== next.sub ? !old.sub : old.cwd <= next.cwd;
				next.cwd = keep ? old.cwd : next.cwd;
				next.sub &&= old.sub;
				next.at = Math.min(old.at, next.at);
				for (const k of ["input", "read", "write", "output"] as const)
					next[k] = Math.max(old[k], next[k]);
			}
			messages.set(m.id, next);
			return;
		}
		const result = object(r.toolUseResult);
		if (r.type === "user" && Number.isFinite(at)) {
			const id = result?.backgroundTaskId;
			if (typeof id === "string" && !shells.has(id))
				shells.set(id, { file: source.file, cwd, start: at, end: ends.get(id) });
			if (result?.task_type === "local_bash") finish(String(result.task_id), at);
		}
		// The result part can quote another notification.
		const text = notices(r).replace(/<result>[\s\S]*?<\/result>/g, "");
		for (const [, id, body] of text.matchAll(notification)) {
			const status = body!.match(/<status>(\w+)<\/status>/)?.[1];
			if (status && status !== "running" && Number.isFinite(at))
				finish(id!, at);
		}
	}

	// Old transcripts can exceed 1 GiB, so the first read looks for the window from the end.
	async function locate(fd: number, size: number, since: number) {
		for (let end = size; end > 0; ) {
			if (budget <= 0) return { offset: end, cut: true };
			const position = Math.max(0, end - chunkBytes);
			const n = fs.readSync(fd, buf, 0, end - position, position);
			budget -= n;
			const chunk = buf.subarray(0, n);
			let start = position ? chunk.indexOf(10) + 1 : 0;
			for (
				let i = chunk.indexOf(10, start);
				i !== -1 && (start || !position);
				i = chunk.indexOf(10, start)
			) {
				const line = chunk.subarray(start, i);
				if (line.includes('"assistant"') && line.includes('"usage"')) {
					try {
						const r = JSON.parse(line.toString("utf8"));
						if (r.type === "assistant") {
							if (Date.parse(r.timestamp) < since - 5 * minute)
								return { offset: position + start, cut: false };
							break;
						}
					} catch {}
				}
				start = i + 1;
			}
			end = position;
			await yieldLoop();
		}
		return { offset: 0, cut: false };
	}

	// The first line of a subagent transcript holds its start time and folder.
	function head(fd: number, c: Cursor) {
		const n = fs.readSync(fd, buf, 0, headBytes, 0);
		const text = buf.toString("utf8", 0, n).split("\n", 1)[0]!;
		const at = Date.parse(
			text.match(/[^\\]"timestamp":"([^"\\]+)"/)?.[1] ?? "",
		);
		if (Number.isFinite(at)) c.start = at;
		const cwd = text.match(/[^\\]"cwd":("(?:[^"\\]|\\.)*")/)?.[1];
		if (cwd) c.cwd = JSON.parse(cwd);
	}

	async function read(source: Source, since: number, now: number) {
		const { file, stat } = source;
		let c = cursors.get(file);
		if (c && c.ino === stat.ino && c.offset === stat.size) return c;
		const fd = fs.openSync(
			file,
			fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
		);
		try {
			if (fs.fstatSync(fd).ino !== stat.ino) throw new Error("file changed");
			if (!c || c.ino !== stat.ino || c.offset > stat.size) {
				const fresh: Cursor = { ino: stat.ino, offset: 0, skipping: false };
				if (source.sub) head(fd, fresh);
				const found = await locate(fd, stat.size, since);
				fresh.offset = found.offset;
				if (found.cut) {
					// The offset can be inside a line, so drop bytes up to the next newline.
					fresh.skipping = true;
					fresh.skippedAt = now;
				}
				c = fresh;
				cursors.set(file, c);
			}
			while (c.offset < stat.size && budget > 0) {
				const n = fs.readSync(
					fd,
					buf,
					0,
					Math.min(chunkBytes, stat.size - c.offset),
					c.offset,
				);
				if (!n) throw new Error("file truncated");
				budget -= n;
				const chunk = buf.subarray(0, n);
				let start = 0;
				for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) {
					if (!c.skipping) {
						try {
							consume(source, c, chunk.subarray(start, i), since);
						} catch {
							c.skippedAt = now;
						}
					}
					c.skipping = false;
					start = i + 1;
				}
				if (!start) {
					if (n < chunkBytes) break;
					c.skipping = true;
					c.skippedAt = now;
					start = n;
				}
				c.offset += start;
				await yieldLoop();
			}
			return c;
		} finally {
			fs.closeSync(fd);
		}
	}

	return async (roots: string[], now = Date.now()): Promise<ClaudeUsage> => {
		const since = now - hour;
		const inside = (cwd?: string) =>
			!!cwd &&
			roots.some((root) => cwd === root || cwd.startsWith(root + path.sep));
		const seen = new Map<string, number>();
		const agents: Parameters<typeof activity>[0] = [];
		let partial = false,
			available = true;
		budget = maxBytes;
		try {
			// Profiles can share one projects folder through a link. Links below it are ignored.
			const projects = fs.realpathSync(path.join(home, "projects"));
			for (const source of transcripts(projects, since, () => {
				partial = true;
			})) {
				const { file, stat, sub } = source;
				seen.set(file, stat.mtimeMs);
				try {
					if (budget <= 0 && cursors.get(file)?.offset !== stat.size) {
						partial = true;
						continue;
					}
					const c = await read(source, since, now);
					partial ||=
						(c.offset < stat.size && budget <= 0) ||
						(c.skippedAt !== undefined && c.skippedAt > since);
					if (!sub || !inside(c.cwd)) continue;
					const metaFile = file.replace(/\.jsonl$/, ".meta.json");
					let label = "agent",
						end: number | undefined;
					try {
						const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
						// A teammate can have its own name as the type.
						const type =
							typeof meta.name === "string" && meta.agentType === meta.name
								? (meta.spawnedAgentType ?? "teammate")
								: meta.agentType;
						if (
							typeof type === "string" &&
							type !== meta.name &&
							safeLabel.test(type)
						)
							label = type;
						const done = fs.statSync(metaFile).mtimeMs;
						// A later transcript write means that the agent was resumed.
						if (meta.finished === true && stat.mtimeMs <= done + 2000)
							end = done;
					} catch {}
					agents.push({
						start: c.start,
						end,
						seen: stat.mtimeMs,
						text: ["Claude " + label, path.basename(file, ".jsonl").slice(-6)],
					});
				} catch {
					partial = true;
				}
			}
		} catch {
			available = false;
			partial = true;
		}
		for (const file of cursors.keys()) if (!seen.has(file)) cursors.delete(file);
		for (const [id, m] of messages) if (m.at <= since) messages.delete(id);
		for (const [id, at] of ends) if (at <= since) ends.delete(id);
		for (const [id, s] of shells)
			if (!seen.has(s.file) || (s.end ?? now) <= since) shells.delete(id);
		const sum = (minutes: number): ClaudeWindow => {
			const zero = () => ({ total: 0, net: 0, subagent: 0 });
			const window = { project: zero(), local: zero() };
			for (const m of messages.values()) {
				if (m.at > now || m.at <= now - minutes * minute) continue;
				const net = m.input + m.write + m.output;
				for (const t of inside(m.cwd)
					? [window.local, window.project]
					: [window.local]) {
					t.total += net + m.read;
					t.net += net;
					if (m.sub) t.subagent += net + m.read;
				}
			}
			return window;
		};
		return {
			available,
			partial,
			five: sum(5),
			fifteen: sum(15),
			sixty: sum(60),
			agents: activity(agents, now),
			shells: activity(
				[...shells]
					.filter(([, s]) => inside(s.cwd))
					.map(([id, s]) => ({
						start: s.start,
						end: s.end,
						// A shell writes no heartbeat, so only a recent start suggests activity.
						seen: s.start,
						text: ["Claude 백그라운드 셸", id.slice(-6)],
					})),
				now,
			),
		};
	};
}
