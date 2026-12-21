import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256 } from "../util/hash.js";
import { CodexStdioAppServerTransport } from "./codex_hook_trust.js";
import { type Efficiency, efficiency } from "./efficiency.js";
import {
	type Breakdown,
	breakdown,
	type Detail,
	recordDetail,
} from "./usage_breakdown.js";
export type Cursor = {
	details?: Detail[];
	subagent?: boolean;
	compactedAt?: number;
	sessionKey?: string;
	ino: number;
	offset: number;
	cwd?: string;
	previous?: number;
	forkStart?: number;
	events: [number, number][];
	partial: boolean;
	skipping: boolean;
};
const hour = 3600000;
const metadata = /"type"\s*:\s*"(session_meta|token_count|ContextCompaction)"/;

function consume(c: Cursor, line: Buffer, since: number) {
	if (!metadata.test(line.subarray(0, 256).toString())) return;
	try {
		const { timestamp, type, payload } = JSON.parse(line.toString());
		if (
			type === "event_msg" &&
			payload.type === "item_completed" &&
			payload.item?.type === "ContextCompaction"
		) {
			const at = Date.parse(timestamp);
			if (
				Number.isFinite(at) &&
				at > since &&
				(c.forkStart === undefined || at >= c.forkStart)
			)
				c.compactedAt = at;
			return;
		}
		if (type === "session_meta") {
			if (!c.cwd) c.subagent = !!payload.source?.subagent;
			if (!c.cwd && typeof payload.id === "string")
				c.sessionKey = sha256(payload.id).slice(7);
			if (!c.cwd && payload.forked_from_id) {
				c.forkStart = Date.parse(payload.timestamp ?? timestamp);
				if (!Number.isFinite(c.forkStart)) c.partial = true;
			}
			if (
				!c.cwd &&
				typeof payload.cwd === "string" &&
				path.isAbsolute(payload.cwd)
			)
				c.cwd = path.resolve(payload.cwd);
			return;
		}
		if (type !== "event_msg" || payload.type !== "token_count" || !payload.info)
			return;
		const time = Date.parse(timestamp);
		const total = payload.info.total_token_usage?.total_tokens;
		if (!Number.isSafeInteger(total) || total < 0 || !Number.isFinite(time)) {
			c.partial = true;
			return;
		}
		const delta = total - (c.previous ?? 0);
		const first = c.previous === undefined;
		c.previous = total;
		if (time <= since || (c.forkStart !== undefined && time < c.forkStart))
			return;
		if (delta < 0) {
			c.partial = true;
			return;
		}
		const last = payload.info.last_token_usage?.total_tokens;
		if (first && Number.isSafeInteger(last) && last >= 0 && last < total) {
			c.partial = true;
			c.events.push([time, last]);
			return;
		}

		if (delta) {
			c.events.push([time, delta]);
			recordDetail(c, time, delta, payload.info.last_token_usage);
		}
	} catch {
		c.partial = true;
	}
}

// Commit only complete lines. Never cache prompt, tool output or session payloads.
function append(
	file: string,
	c: Cursor,
	end: number,
	since: number,
	buf: Buffer,
) {
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	try {
		if (fs.fstatSync(fd).ino !== c.ino) throw new Error("rollout changed");
		while (c.offset < end) {
			const n = fs.readSync(
				fd,
				buf,
				0,
				Math.min(buf.length, end - c.offset),
				c.offset,
			);
			if (!n) throw new Error("rollout truncated");
			const chunk = buf.subarray(0, n);
			let start = 0;
			for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) {
				if (!c.skipping) consume(c, chunk.subarray(start, i), since);
				c.skipping = false;
				start = i + 1;
			}
			if (!start) {
				if (n < buf.length) break;
				if (metadata.test(chunk.subarray(0, 256).toString())) c.partial = true;
				c.skipping = true;
				start = n;
			}
			c.offset += start;
		}
	} finally {
		fs.closeSync(fd);
	}
}

function* files(dir: string, depth = 0): Generator<string> {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory() && depth < 3 && /^\d{2,4}$/.test(entry.name))
			yield* files(file, depth + 1);
		if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) yield file;
	}
}

async function rateLimits() {
	const server = new CodexStdioAppServerTransport({
		cwd: os.homedir(),
		timeoutMs: 3000,
	});
	try {
		return await server.readRateLimits();
	} finally {
		await server.close();
	}
}
function weekly(response: unknown, now: number) {
	const limits = (
		response as {
			rateLimits?: Record<
				string,
				{ windowDurationMins?: number; usedPercent?: number; resetsAt?: number }
			>;
		} | null
	)?.rateLimits;
	for (const w of [limits?.primary, limits?.secondary]) {
		if (w?.windowDurationMins !== 10080) continue;
		const used = w.usedPercent;
		if (
			typeof used === "number" &&
			used >= 0 &&
			used <= 100 &&
			(w.resetsAt == null || w.resetsAt * 1000 > now)
		)
			return {
				remaining: 100 - used,
				expires: Math.min(now + 180000, (w.resetsAt ?? Infinity) * 1000),
			};
	}
}

export function codexUsage(
	home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
	query = rateLimits,
	cursors = new Map<string, Cursor>(),
	maxBytes = 256 * 1024 * 1024,
	observe = true,
) {
	const buf = Buffer.alloc(1024 * 1024);
	let quota: ReturnType<typeof weekly>,
		checked = 0,
		next = 0;
	return async (roots: string[], now = Date.now()) => {
		if (now >= next) {
			checked = now;
			quota = weekly(await query().catch(() => undefined), now);
			next = quota?.expires ?? now + 180000;
		}
		let partial = false,
			projectTokens = 0,
			totalTokens = 0,
			available = false;
		const seen = new Set<string>();
		const sessions = new Set<string>();
		const included: Cursor[] = [];
		const since = now - (observe ? 2 : 1) * hour;
		let budget = maxBytes;
		let backlog = false;
		let projectFive = 0,
			projectFifteen = 0;
		let five = 0,
			fifteen = 0;
		try {
			for (const file of files(path.join(home, "sessions"))) {
				try {
					const stat = fs.lstatSync(file);
					if (!stat.isFile() || stat.mtimeMs <= since) continue;
					let c = cursors.get(file);
					if (
						!c ||
						c.ino !== stat.ino ||
						!Number.isSafeInteger(c.offset) ||
						c.offset < 0 ||
						c.offset > stat.size
					) {
						c = {
							ino: stat.ino,
							offset: 0,
							events: [],
							partial: observe && !!c,
							skipping: false,
						};
						cursors.set(file, c);
					}
					seen.add(file);
					if (c.offset < stat.size && budget > 0) {
						const before = c.offset;
						append(file, c, Math.min(stat.size, before + budget), since, buf);
						budget -= c.offset - before;
					}
					backlog ||= budget <= 0 && c.offset < stat.size;
					partial ||= c.partial || !c.cwd || c.offset < stat.size;
					c.events = c.events.filter(([t]) => t > since);
					c.details = c.details?.filter((d) => d.at > now - 1900000);
					if (observe) {
						if (c.sessionKey) {
							if (sessions.has(c.sessionKey)) {
								partial = true;
								continue;
							}
							sessions.add(c.sessionKey);
						}
						included.push(c);
					}
					const sum = c.events.reduce(
						(n, [t, count]) => (t <= now && t > now - hour ? n + count : n),
						0,
					);
					totalTokens += sum;
					for (const [t, count] of c.events) {
						if (t > now) continue;
						if (t > now - 900000) fifteen += count;
						if (t > now - 300000) five += count;
					}
					const cwd = c.cwd;
					if (
						cwd &&
						roots.some(
							(root) => cwd === root || cwd.startsWith(root + path.sep),
						)
					) {
						projectTokens += sum;
						for (const [t, count] of c.events) {
							if (t > now) continue;
							if (t > now - 300000) projectFive += count;
							if (t > now - 900000) projectFifteen += count;
						}
					}
				} catch {
					partial = true;
				}
			}
			available = true;
		} catch {
			partial = true;
		}
		for (const key of cursors.keys()) if (!seen.has(key)) cursors.delete(key);
		const project = included.filter(
			(c) =>
				c.cwd &&
				roots.some(
					(root) => c.cwd === root || c.cwd?.startsWith(root + path.sep),
				),
		);
		return {
			diagnostics:
				observe && !partial && available
					? {
							five: breakdown(included, now, 5),
							fifteen: breakdown(included, now, 15),
							projectFive: breakdown(project, now, 5),
							projectFifteen: breakdown(project, now, 15),
						}
					: undefined,
			efficiency: observe
				? efficiency(home, included, now, partial)
				: undefined,
			backlog,
			five,
			fifteen,
			projectFive,
			projectFifteen,
			weeklyRemaining: quota?.remaining,
			updatedAt: checked,
			projectTokens,
			totalTokens,
			partial,
			available,
		};
	};
}
export interface Usage {
	diagnostics?: {
		five: Breakdown;
		fifteen: Breakdown;
		projectFive: Breakdown;
		projectFifteen: Breakdown;
	};
	efficiency?: Efficiency;
	projectFive?: number;
	projectFifteen?: number;
	five?: number;
	fifteen?: number;
	weeklyRemaining?: number;
	updatedAt: number;
	projectTokens: number;
	totalTokens: number;
	available?: boolean;
	partial: boolean;
}
