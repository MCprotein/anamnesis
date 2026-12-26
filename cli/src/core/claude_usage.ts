import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { claudeConfigDir } from "./checkpoint_transcript_locate.js";
import { type CodexCall, codexExecFolder } from "./monitor_codex_exec.js";
import { activityTime } from "./monitor_events.js";

const minute = 60000;
const hour = 60 * minute;
// Idle teammates and long shells of a running session stay visible this long.
const sessionWindow = 6 * hour;
export const working = 90000;
const chunkBytes = 4 * 1024 * 1024;
const headBytes = 256 * 1024;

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
type End = { end: number; status: string };
type Shell = {
	file: string;
	session: string;
	cwd: string;
	start: number;
	label: string;
	// Kept only for the interactive screen, because a command can hold a secret.
	command?: string;
	monitor: boolean;
	finish?: End;
	timeout?: number;
	endsWithOwner: boolean;
	// A fork copies the lines of its session, and the process can move to the
	// fork. So keep every session that has the start, the original first.
	holders: { file: string; session: string }[];
};
type Row = {
	start?: number;
	seen: number;
	label: string;
	model?: string;
	effort?: string;
	background?: boolean;
	monitor?: boolean;
	command?: string;
	description?: string;
	waiting?: boolean;
	// How the last turn of a waiting teammate ended, when it was not normal.
	outcome?: string;
	finish?: End;
	tool?: string;
	session?: SessionState;
};
// "none" means that this Claude version or profile keeps no session registry.
type SessionState = "live" | "ended" | "unknown" | "none";
type AgentRow = Row & {
	cwd?: string;
	file: string;
	owner: string;
	teammate: string;
	last: number;
	turnEnd?: number;
};
type Source = {
	file: string;
	stat: fs.Stats;
	sub: boolean;
	session: string;
};
export type ClaudeTotals = { total: number; net: number; subagent: number };
export type ClaudeWindow = { project: ClaudeTotals; local: ClaudeTotals };
export interface ClaudeUsage {
	available: boolean;
	partial: boolean;
	five: ClaudeWindow;
	fifteen: ClaudeWindow;
	sixty: ClaudeWindow;
	sessions: ClaudeActivity;
	// Sessions that started in this project. A Codex job names its session.
	sessionIds: string[];
	// Shell calls of all sessions that run `codex exec`.
	codexCalls?: CodexCall[];
	agents: ClaudeActivity;
	shells: ClaudeActivity;
}
// In the interactive screen a row has parts split by a newline: the name, the
// time and task, and the command of a shell. A plain report has one line.
export type ClaudeActivity = {
	live: string[];
	waiting: number;
	unknown: number;
	total: number;
	ended: string[];
};

function object(value: unknown): Json | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Json)
		: undefined;
}
const estimated = "종료 추정";
// A command can hold a secret, so the name of a shell is only its program.
const program = (command: unknown) =>
	typeof command === "string"
		? (command
				.match(/^\s*(?:\w+=[^\s"'$`\\(]*\s+)*([\w./+-]+)(?=\s|$)/)?.[1]
				?.split("/")
				.at(-1) ?? "")
		: "";
const folderOf = (text: string): string | undefined => {
	const cwd = text.match(/[^\\]"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/)?.[1];
	return cwd && JSON.parse(cwd);
};
const encode = (folder: string) => folder.replace(/[^a-zA-Z0-9]/g, "-");
// Claude Code names the transcript folder of a main session after its first
// folder. The name does not tell "-" from "/", so take the folder from a line.
const homeOf = (text: string, name: string): string | undefined => {
	for (const m of text.matchAll(/[^\\]"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/g))
		try {
			const cwd = JSON.parse(m[1]!);
			if (encode(cwd) === name) return cwd;
		} catch {}
	return undefined;
};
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

// The name in this registry can come from a prompt, so it is not used. The .key
// files next to it are secrets.
function sessionStates(folders: string[], known: Map<string, number>) {
	const states = new Map<string, SessionState>();
	const starts = new Map<string, number>();
	const running = new Map<string, { cwd?: string; status?: unknown }>();
	const folderNames = new Map<string, string>();
	for (const folder of new Set(folders)) {
		let names: string[] = [];
		try {
			names = fs.readdirSync(folder);
		} catch {}
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			try {
				const file = path.join(folder, name);
				const stat = fs.lstatSync(file);
				if (!stat.isFile() || stat.size > headBytes) continue;
				const r = object(JSON.parse(fs.readFileSync(file, "utf8")));
				if (typeof r?.sessionId !== "string") continue;
				if (!Number.isInteger(r.pid) || Number(r.pid) <= 0) continue;
				let live = true;
				try {
					process.kill(Number(r.pid), 0);
				} catch (error) {
					live = (error as NodeJS.ErrnoException).code === "EPERM";
				}
				if (live || !states.has(r.sessionId))
					states.set(r.sessionId, live ? "live" : "ended");
				if (
					typeof r.cwd === "string" &&
					(live || !folderNames.has(r.sessionId))
				)
					folderNames.set(r.sessionId, r.cwd);
				if (live) {
					starts.set(
						r.sessionId,
						Math.min(starts.get(r.sessionId) ?? Infinity, count(r.startedAt)),
					);
					running.set(r.sessionId, {
						cwd: typeof r.cwd === "string" ? r.cwd : undefined,
						status: r.status,
					});
				}
			} catch {}
		}
	}
	for (const [session, start] of starts) known.set(session, start);
	return {
		state: (session: string): SessionState =>
			states.get(session) ?? (states.size ? "unknown" : "none"),
		// A resumed session keeps its ID, but the work of the old process is gone.
		// It stays gone after the new process ends and removes its entry.
		started: (session: string) => known.get(session) ?? 0,
		running,
		registered: (session: string) => folderNames.get(session),
	};
}

function* transcripts(
	projects: string,
	roots: string[],
	since: (session: string) => number,
	unreadable: () => void,
): Generator<Source> {
	function* walk(dir: string, owner?: string): Generator<Source> {
		const sub = owner !== undefined;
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
				yield* walk(
					sub ? file : path.join(file, "subagents"),
					owner ?? entry.name,
				);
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
				const session = owner ?? path.basename(file, ".jsonl");
				if (stat?.isFile() && stat.mtimeMs > since(session))
					yield { file, stat, sub, session };
			}
		}
	}
	const folders = roots.map(encode);
	const rank = (name: string) =>
		folders.includes(name)
			? 0
			: folders.some((f) => name.startsWith(f + "-"))
				? 1
				: 2;
	for (const entry of fs
		.readdirSync(projects, { withFileTypes: true })
		.sort((a, b) => rank(a.name) - rank(b.name)))
		if (entry.isDirectory()) yield* walk(path.join(projects, entry.name));
}

function acceptsShutdown(message: unknown) {
	let reply = object(message);
	if (typeof message === "string" && message.includes("shutdown_response"))
		try {
			reply = object(JSON.parse(message));
		} catch {}
	return reply?.type === "shutdown_response" && reply.approve === true;
}
export function clean(value: unknown, limit = 48) {
	if (typeof value !== "string") return "";
	return Array.from(
		stripVTControlCharacters(value)
			.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
			.trim(),
	)
		.slice(0, limit)
		.join("");
}
export function duration(ms: number) {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds >= 3600)
		return (
			Math.floor(seconds / 3600) + "h" + (Math.floor(seconds / 60) % 60) + "m"
		);
	return (
		(seconds >= 60 ? Math.floor(seconds / 60) + "m" : "") + (seconds % 60) + "s"
	);
}
function activity(rows: Row[], now: number, split: boolean): ClaudeActivity {
	const result: ClaudeActivity = {
		live: [],
		waiting: 0,
		unknown: 0,
		total: rows.length,
		ended: [],
	};
	for (const r of rows.sort((a, b) =>
		a.finish
			? b.finish
				? b.finish.end - a.finish.end
				: 1
			: b.finish
				? -1
				: // The overview has few rows, so show the working ones first.
					Number(!!a.waiting) - Number(!!b.waiting) ||
					(a.start ?? a.seen) - (b.start ?? b.seen),
	)) {
		const end = r.finish?.end;
		if (r.finish && result.ended.length >= 5) continue;
		const quiet = !r.finish && now - r.seen >= working;
		const unknown = quiet && r.session === "unknown";
		const tool = r.session === "live" && !r.waiting ? r.tool : undefined;
		const stale = quiet && !r.waiting && !tool;
		const state =
			r.finish?.status ??
			(unknown
				? "세션 미확인"
				: r.waiting
					? "대기"
					: stale
						? "작업중 추정"
						: "작업중");
		if (unknown) result.unknown++;
		else if (r.waiting && !r.finish) result.waiting++;
		const time =
			activityTime(r.start, end, r.waiting ? "대기" : "진행", now) +
			(r.start === undefined
				? ""
				: " (" + duration((end ?? now) - r.start) + ")");
		const name =
			["[" + state + "] " + r.label, r.model, r.effort]
				.filter(Boolean)
				.join(" · ") +
			(r.background ? " (bg)" : "") +
			(r.monitor ? " (monitor)" : "");
		(r.finish ? result.ended : result.live).push(
			name +
				(split ? "\n" : " · ") +
				[
					time,
					r.waiting && !r.finish && r.outcome ? "마지막 턴 " + r.outcome : "",
					quiet && tool ? tool + " 실행 " + duration(now - r.seen) : "",
					// A shell writes no heartbeat: its last sign is the start, already shown.
					stale && r.seen !== r.start
						? "마지막 기록 " + duration(now - r.seen) + " 전"
						: "",
					r.description,
				]
					.filter(Boolean)
					.join(" · ") +
				(r.command ? "\n" + r.command : ""),
		);
	}
	return result;
}

export function claudeUsage(
	home = claudeConfigDir(process.env),
	// The part before a cut is never read again, and it can hold the end of a
	// teammate. So the first read must reach the whole window.
	maxBytes = 4 * 1024 ** 3,
	commands = false,
) {
	const buf = Buffer.allocUnsafe(chunkBytes);
	const cursors = new Map<string, Cursor>();
	const messages = new Map<string, Message>();
	const shells = new Map<string, Shell>();
	// Files are not read in time order, so an end can come before its start.
	const ends = new Map<string, End>();
	const calls = new Map<
		string,
		{
			label: string;
			command?: string;
			monitor: boolean;
			target: string;
			at: number;
		}
	>();
	const codexCalls = new Map<string, CodexCall>();
	// Calls without a result. There are few, so each line can be checked for them.
	const codexPending = new Set<string>();
	// The result of the Agent tool tells which agents run in the background. The
	// input does not: a foreground agent can have run_in_background too.
	const background = new Set<string>();
	const processStarts = new Map<string, number>();
	// A teammate is stopped by name, and its transcript does not record the stop.
	const stops: { session: string; name: string; at: number }[] = [];
	// When a teammate last accepted a shutdown. A later message can resume it,
	// but the shells of its earlier process stay ended.
	const accepted = new Map<string, { call: string; at: number }>();
	let budget = 0;
	function finish(id: string, end: number, status: string) {
		const shell = shells.get(id);
		if (shell && (!shell.finish || shell.finish.status === estimated))
			shell.finish = { end, status };
		// An agent can be resumed and end again, so keep the latest end. A shell
		// needs it too: its start can be read again after the row was removed.
		if (!(ends.get(id)?.end! >= end)) ends.set(id, { end, status });
	}

	// A call that was refused never ran. A command that ran and failed has its exit
	// code in the result.
	function settleCodex(line: Buffer) {
		const ids = [...codexPending].filter((id) => line.includes(id));
		if (!ids.length || !line.includes('"tool_result"')) return;
		const content = object(
			object(JSON.parse(line.toString("utf8")))?.message,
		)?.content;
		if (!Array.isArray(content)) return;
		for (const b of content) {
			if (b?.type !== "tool_result" || !ids.includes(b.tool_use_id)) continue;
			const text = Array.isArray(b.content) ? b.content[0]?.text : b.content;
			codexPending.delete(b.tool_use_id);
			if (b.is_error !== true || /^\s*Exit code \d/.test(String(text)))
				codexCalls.get(b.tool_use_id)!.ran = true;
			else codexCalls.delete(b.tool_use_id);
		}
	}
	function consume(source: Source, c: Cursor, line: Buffer, since: number) {
		if (codexPending.size) settleCodex(line);
		const usage = line.includes('"usage"') && line.includes('"assistant"');
		if (
			!usage &&
			!line.includes('"tool_use"') &&
			!line.includes('"taskId"') &&
			!line.includes('"backgroundTaskId"') &&
			!line.includes("<task-notification>") &&
			!line.includes('"task_id"') &&
			!line.includes('"async_launched"') &&
			!(accepted.has(source.file) && line.includes('"is_error":true'))
		)
			return;
		const r = object(JSON.parse(line.toString("utf8")));
		if (!r) return;
		const at = Date.parse(String(r.timestamp));
		if (typeof r.cwd === "string" && path.isAbsolute(r.cwd)) c.cwd = r.cwd;
		const cwd = c.cwd ?? "";
		if (r.type === "assistant") {
			const m = object(r.message);
			if (Array.isArray(m?.content))
				for (const block of m.content) {
					const input = object(block?.input);
					const command = input?.command ?? object(input?.ws)?.url;
					if (
						block?.name === "SendMessage" &&
						Number.isFinite(at) &&
						acceptsShutdown(input?.message)
					)
						accepted.set(source.file, { call: block.id, at });
					if (
						block?.type === "tool_use" &&
						typeof block.id === "string" &&
						Number.isFinite(at) &&
						(!block.name ||
							["Bash", "Monitor", "TaskStop"].includes(block.name))
					) {
						const folder = codexExecFolder(input?.command, cwd);
						if (folder) {
							// A fork copies the call, so it can have more than one session.
							const old = codexCalls.get(block.id);
							codexCalls.set(block.id, {
								sessions: [
									...new Set([...(old?.sessions ?? []), source.session]),
								],
								at,
								folder,
								ran: old?.ran ?? false,
							});
							if (!old?.ran) codexPending.add(block.id);
						}
						calls.set(block.id, {
							label:
								clean(input?.description, 120) ||
								clean(program(input?.command), 120),
							command: commands ? clean(command, 300) : undefined,
							monitor: block.name === "Monitor",
							target:
								block.name === "TaskStop" ? clean(input?.task_id, 200) : "",
							at,
						});
					}
				}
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
				const keep = old.sub !== next.sub ? !old.sub : old.cwd <= next.cwd;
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
		if (
			r.type === "user" &&
			result?.status === "async_launched" &&
			typeof result.agentId === "string"
		)
			background.add(result.agentId);
		if (r.type === "user" && Number.isFinite(at)) {
			const content = object(r.message)?.content;
			const reply = accepted.get(source.file)?.call;
			if (
				Array.isArray(content) &&
				content.some((b) => b?.tool_use_id === reply && b?.is_error === true)
			)
				accepted.delete(source.file);
			const call = Array.isArray(content)
				? content.map((b) => calls.get(b?.tool_use_id)).find(Boolean)
				: undefined;
			const id =
				result?.backgroundTaskId ??
				(call?.monitor ? result?.taskId : undefined);
			const parent = object(r.forkedFrom)?.sessionId;
			const copied = typeof parent === "string";
			const { file, session } = source;
			const old = typeof id === "string" ? shells.get(id) : undefined;
			if (old && !old.holders.some((h) => h.file === file)) {
				if (copied) old.holders.push({ file, session });
				else {
					old.holders.unshift({ file, session });
					old.cwd = cwd;
				}
			}
			if (typeof id === "string" && !old)
				shells.set(id, {
					holders: copied
						? [
								{ file, session: parent },
								{ file, session },
							]
						: [{ file, session }],
					file,
					session,
					cwd,
					start: at,
					finish: ends.get(id),
					timeout:
						call?.monitor && result?.persistent !== true
							? count(result?.timeoutMs) || undefined
							: undefined,
					endsWithOwner: result?.backgroundEndsWithFinalResponse === true,
					command: call?.command,
					monitor: call?.monitor === true,
					label:
						call?.label ||
						(call?.monitor ? "Monitor " : "셸 ") + clean(id.slice(-6)),
				});
			if (
				result?.task_type === "local_bash" ||
				result?.task_type === "local_agent"
			)
				finish(String(result.task_id), at, "중지");
			else if (result?.task_type === "in_process_teammate" && call?.target)
				stops.push({
					session: source.session,
					name: call.target.split("@", 1)[0]!,
					at,
				});
		}
		// The result part can quote another notification.
		const text = notices(r).replace(/<result>[\s\S]*?<\/result>/g, "");
		for (const [, id, body] of text.matchAll(notification)) {
			const status = body!.match(/<status>(\w+)<\/status>/)?.[1];
			if (
				Number.isFinite(at) &&
				status &&
				["completed", "failed", "killed", "stopped"].includes(status)
			)
				finish(
					id!,
					at,
					status === "completed"
						? "완료"
						: status === "failed"
							? "실패"
							: "중지",
				);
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
			text.match(/[^\\]"timestamp"\s*:\s*"([^"\\]+)"/)?.[1] ?? "",
		);
		if (Number.isFinite(at)) c.start = at;
		c.cwd = folderOf(text);
		return n;
	}

	const tails = new Map<
		string,
		{
			ino: number;
			size: number;
			cwd?: string;
			start?: number;
			model: string;
			effort: string;
			left?: number;
			last?: number;
			turnEnd?: number;
			outcome: string;
			tool?: string;
		}
	>();
	const metas = new Map<string, { key: string; data: Json }>();
	function agent({ file, stat, session, sub }: Source): AgentRow {
		let tail = tails.get(file);
		if (!tail || tail.ino !== stat.ino || tail.size !== stat.size) {
			const fd = fs.openSync(
				file,
				fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
			);
			try {
				const c: Cursor = { ino: stat.ino, offset: 0, skipping: false };
				const size = head(fd, c);
				const folder = path.basename(path.dirname(file));
				const first = sub
					? undefined
					: homeOf(buf.toString("utf8", 0, size), folder);
				tail = {
					ino: stat.ino,
					size: stat.size,
					start: c.start,
					cwd: first ?? c.cwd,
					model: "",
					effort: "",
					outcome: "완료",
				};
				const pending = new Map<string, string>();
				let beforeResults: number | undefined;
				let leaving: string | undefined;
				const pos = Math.max(0, stat.size - headBytes);
				const n = fs.readSync(fd, buf, 0, headBytes, pos);
				const end = buf.toString("utf8", 0, n);
				if (!sub && !first) tail.cwd = homeOf(end, folder) ?? tail.cwd;
				const lines = end.split("\n");
				// The first line can be longer than the head, with its folder at the end.
				if (pos) tail.cwd ??= folderOf(lines.shift()!);
				for (const line of lines) {
					try {
						const r = JSON.parse(line);
						if (typeof r.cwd === "string" && path.isAbsolute(r.cwd))
							tail.cwd ??= r.cwd;
						if (r.type !== "assistant" && r.type !== "user") continue;
						const content = r.message?.content;
						const blocks = Array.isArray(content) ? content : [];
						const synthetic = r.message?.model === "<synthetic>";
						if (!synthetic) {
							tail.model = clean(r.message?.model) || tail.model;
							tail.effort = clean(r.effort) || tail.effort;
						}
						for (const b of blocks) {
							if (b?.type === "tool_use") pending.set(b.id, clean(b.name));
							if (b?.type === "tool_result") pending.delete(b.tool_use_id);
						}
						const first =
							typeof content === "string" ? content : blocks[0]?.text;
						const interrupted =
							r.type === "user" &&
							typeof first === "string" &&
							first.startsWith("[Request interrupted");
						const failed =
							r.type === "assistant" &&
							synthetic &&
							r.message.stop_reason === "stop_sequence";
						const at =
							typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
						// A stop can write this line late, after the results of the cancelled
						// tools. They are not a sign of new work.
						if (interrupted) tail.last = beforeResults ?? tail.last;
						else if (Number.isFinite(at)) {
							if (blocks[0]?.type !== "tool_result") beforeResults = undefined;
							else beforeResults ??= tail.last;
							tail.last = at;
						}
						// The text of a message follows its thinking block as another line.
						const ended =
							interrupted ||
							failed ||
							(r.type === "assistant" &&
								r.message?.stop_reason === "end_turn" &&
								blocks.at(-1)?.type !== "thinking");
						tail.turnEnd = ended && Number.isFinite(at) ? at : undefined;
						tail.outcome = interrupted ? "중지" : failed ? "실패" : "완료";
						if (ended) pending.clear();
						// A teammate that accepts a shutdown leaves. Results and a last
						// text can follow, but new work needs a new message to it.
						const call = blocks.find((b) => b?.name === "SendMessage");
						if (acceptsShutdown(object(call?.input)?.message)) {
							leaving = call.id;
							tail.left = at;
						} else if (
							r.type === "user" &&
							!interrupted &&
							(!blocks.length ||
								blocks.some(
									(b) =>
										b?.type !== "tool_result" ||
										(b.tool_use_id === leaving && b.is_error === true),
								))
						)
							tail.left = undefined;
					} catch {}
				}
				tail.tool = [...pending.values()].at(-1);
				tails.set(file, tail);
			} finally {
				fs.closeSync(fd);
			}
		}
		let meta: Json = {},
			done = 0;
		try {
			const name = file.replace(/\.jsonl$/, ".meta.json");
			const st = fs.lstatSync(name);
			if (st.isFile() && st.size <= headBytes) {
				const key = [st.ino, st.size, st.mtimeMs].join("-");
				if (metas.get(file)?.key !== key) {
					const raw = object(JSON.parse(fs.readFileSync(name, "utf8")));
					metas.set(file, {
						key,
						data: {
							name: clean(raw?.name),
							agentType: clean(raw?.agentType),
							spawnedAgentType: clean(raw?.spawnedAgentType),
							model: clean(raw?.model),
							description: clean(raw?.description, 120),
							finished: raw?.finished === true,
							taskKind: clean(raw?.taskKind),
							isFork: raw?.isFork === true,
						},
					});
				}
				meta = metas.get(file)!.data;
				done = st.mtimeMs;
			}
		} catch {}
		const finished = meta.finished === true && stat.mtimeMs <= done + 2000;
		const teammate = meta.taskKind === "in_process_teammate";
		const left = teammate ? tail.left : undefined;
		const waiting =
			!finished && left === undefined && tail.turnEnd !== undefined && teammate;
		const end = finished
			? done
			: (left ?? (waiting ? undefined : tail.turnEnd));
		const last = tail.last ?? stat.mtimeMs;
		// The parent transcript records how an agent ended. A later line means a resume.
		const id = path.basename(file, ".jsonl").slice("agent-".length);
		const notice = teammate ? undefined : ends.get(id);
		const type = meta.spawnedAgentType || meta.agentType;
		return {
			cwd: tail.cwd,
			file,
			owner: session,
			teammate: teammate ? String(meta.name) : "",
			last,
			turnEnd: tail.turnEnd,
			outcome: tail.outcome === "완료" ? undefined : tail.outcome,
			// A fork copies the first lines of its parent.
			start: meta.isFork && stat.birthtimeMs ? stat.birthtimeMs : tail.start,
			seen: stat.mtimeMs,
			waiting,
			tool: tail.tool,
			finish:
				notice && notice.end >= last
					? notice
					: end === undefined
						? undefined
						: { end, status: tail.outcome },
			label:
				[meta.name, type !== meta.name ? type : ""]
					.filter(Boolean)
					.join(" · ") ||
				"agent " + clean(path.basename(file, ".jsonl").slice(-6)),
			description: clean(meta.description, 120),
			model: (tail.model || clean(meta.model)).replace(/^claude-/, ""),
			effort: tail.effort,
			background: teammate || background.has(id),
		};
	}
	async function read(
		source: Source,
		since: number,
		now: number,
		from: number,
	) {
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
				if (source.sub) fresh.cwd = tails.get(file)?.cwd;
				const found = await locate(fd, stat.size, from);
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
				for (
					let i = chunk.indexOf(10);
					i !== -1;
					i = chunk.indexOf(10, start)
				) {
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
		const sources: Source[] = [];
		const mains = new Map<string, Source>();
		let running: ReturnType<typeof sessionStates>["running"] = new Map();
		let state = (_session: string): SessionState => "none";
		let started = (_session: string) => 0;
		let registered = (_session: string): string | undefined => undefined;
		const from = (session: string) =>
			state(session) === "live" ? now - sessionWindow : since;
		let partial = false,
			available = true;
		budget = maxBytes;
		try {
			// Profiles can share one projects folder through a link. Links below it are ignored.
			const projects = fs.realpathSync(path.join(home, "projects"));
			({ state, started, running, registered } = sessionStates(
				[
					path.join(home, "sessions"),
					path.join(path.dirname(projects), "sessions"),
				],
				processStarts,
			));
			for (const source of transcripts(projects, roots, from, () => {
				partial = true;
			})) {
				const { file, stat, sub } = source;
				seen.set(file, stat.mtimeMs);
				try {
					if (sub) {
						sources.push(source);
						agent(source);
					} else if (
						!(mains.get(source.session)?.stat.mtimeMs! >= stat.mtimeMs)
					)
						mains.set(source.session, source);
					if (
						budget <= 0 &&
						(cursors.get(file)?.ino !== stat.ino ||
							cursors.get(file)?.offset !== stat.size)
					) {
						partial = true;
						continue;
					}
					const c = await read(source, since, now, from(source.session));
					partial ||=
						(c.offset < stat.size && budget <= 0) ||
						(c.skippedAt !== undefined && c.skippedAt > since);
				} catch {
					partial = true;
				}
			}
		} catch {
			available = false;
			partial = true;
		}
		// The rows need the stops and ends of every file, so build them after the read.
		const team: AgentRow[] = [];
		for (const source of sources)
			try {
				team.push(agent(source));
			} catch {
				partial = true;
			}
		const stopped = new Map<string, number>();
		for (const stop of stops) {
			const row = team
				.filter(
					(r) =>
						r.owner === stop.session &&
						r.teammate === stop.name &&
						(r.start ?? r.last) <= stop.at,
				)
				.sort((a, b) => b.last - a.last)[0];
			if (row)
				stopped.set(row.file, Math.max(stop.at, stopped.get(row.file) ?? 0));
			// A line after the stop means that the teammate works again.
			if (row && row.last <= stop.at)
				row.finish = { end: stop.at, status: "중지" };
		}
		function settle<T extends Row>(row: T, session: string): T {
			row.session = state(session);
			if (!row.finish && row.session === "ended")
				row.finish = { end: row.seen, status: "세션 종료" };
			return row;
		}
		const recent = (r: Row) => !r.finish || r.finish.end > since;
		for (const row of team) {
			if (!row.finish && row.last < started(row.owner))
				row.finish = { end: row.last, status: "세션 종료" };
			settle(row, row.owner);
		}
		const sessionIds: string[] = [];
		const sessionRows: Row[] = [];
		for (const id of new Set([...running.keys(), ...mains.keys()])) {
			const info = running.get(id);
			const source = mains.get(id);
			let last: AgentRow | undefined;
			try {
				last = source && agent(source);
			} catch {
				partial = true;
			}
			if (!inside(info?.cwd ?? registered(id) ?? last?.cwd)) continue;
			sessionIds.push(id);
			const row: Row = {
				label: "본 세션 " + clean(id.slice(0, 6)),
				model: last?.model,
				effort: last?.effort,
				start: started(id) || last?.start,
				seen: last?.seen ?? now,
				tool: last?.tool,
				outcome: last?.outcome,
				finish: last?.finish,
			};
			if (info) {
				// The session itself tells if it works. An older version does not, so
				// the end of its transcript decides. No recent transcript means idle.
				const busy = info.status === "busy";
				const idle = info.status === "idle" || info.status === "waiting";
				row.waiting = idle || (!busy && (!last || last.turnEnd !== undefined));
				row.finish = undefined;
				if (busy) row.seen = now;
			}
			sessionRows.push(settle(row, id));
		}
		const owners = new Map(team.map((r) => [r.file, r]));
		// The first read looks back this far, so later reads must not show more.
		for (const [id, s] of shells)
			if (s.start <= now - sessionWindow) shells.delete(id);
			else
				Object.assign(
					s,
					s.holders.find(
						(h) => state(h.session) === "live" && started(h.session) <= s.start,
					) ?? s.holders[0],
				);
		for (const [id, s] of shells) {
			const owner = s.endsWithOwner ? owners.get(s.file) : undefined;
			const end = owner?.finish?.end ?? owner?.turnEnd;
			// The owner can be resumed, so keep the end that was seen.
			if (!s.finish && end !== undefined && end >= s.start)
				finish(id, end, estimated);
		}
		const shellRows = [...shells.values()]
			.filter((s) => inside(s.cwd))
			.map((s) => {
				const row: Row = {
					...s,
					seen: s.start,
					tool: undefined,
					session: state(s.session),
				};
				const limit = s.timeout === undefined ? now : s.start + s.timeout;
				if (!row.finish && limit < now)
					row.finish = { end: limit, status: estimated };
				if (!row.finish && s.start < started(s.session))
					row.finish = { end: started(s.session), status: "세션 종료" };
				// The shells of a teammate end with it, and no line records that. It
				// can be resumed, so do not keep this end as a recorded one.
				const gone = Math.max(
					stopped.get(s.file) ?? 0,
					accepted.get(s.file)?.at ?? 0,
				);
				if (!row.finish && gone >= s.start)
					row.finish = { end: gone, status: estimated };
				// A running session reports the end of a shell. A dead one cannot.
				if (row.session === "live") row.seen = now;
				if (row.session === "ended")
					row.seen = Math.max(s.start, seen.get(s.file) ?? 0);
				return settle(row, s.session);
			});
		for (const file of cursors.keys())
			if (!seen.has(file)) cursors.delete(file);
		for (const [id, m] of messages) if (m.at <= since) messages.delete(id);
		for (const file of accepted.keys())
			if (!seen.has(file)) accepted.delete(file);
		for (const file of tails.keys())
			if (!seen.has(file)) {
				tails.delete(file);
				metas.delete(file);
			}
		for (const [id, call] of calls)
			if (call.at <= now - sessionWindow) calls.delete(id);
		for (const [id, call] of codexCalls)
			if (call.at <= now - sessionWindow) {
				codexCalls.delete(id);
				codexPending.delete(id);
			}
		for (const [id, { end: at }] of ends)
			if (at <= now - sessionWindow) ends.delete(id);
		for (let i = stops.length; i--; )
			if (stops[i]!.at <= now - sessionWindow) stops.splice(i, 1);
		for (const [id, s] of shells)
			if (
				(!s.holders.some((h) => seen.has(h.file)) &&
					state(s.session) !== "live") ||
				(s.finish?.end ?? now) <= since
			)
				shells.delete(id);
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
			sessionIds,
			codexCalls: [...codexCalls.values()],
			sessions: activity(sessionRows.filter(recent), now, commands),
			agents: activity(
				team.filter((r) => inside(r.cwd) && recent(r)),
				now,
				commands,
			),
			shells: activity(shellRows.filter(recent), now, commands),
		};
	};
}
