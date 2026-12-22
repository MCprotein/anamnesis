import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type Observation = {
	id: string;
	kind: "agent" | "shell";
	label: string;
	started: number;
	missingStart?: boolean;
	ended?: number;
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const agentId = (session: string, agent: string) =>
	rowId(session, true, agent);
const rowId = (session: string, agent: boolean, key: string) =>
	hash(JSON.stringify([session, agent, key])).slice(0, 24);
export function folder(cwd: string) {
	return path.join(
		os.homedir(),
		".anamnesis",
		"monitor",
		hash(fs.realpathSync(cwd)),
	);
}
export function observe(
	event: Record<string, unknown>,
	now: number,
): Observation | null {
	const kind = event.hook_event_name;
	const agent = kind === "SubagentStart" || kind === "SubagentStop";
	if (
		!agent &&
		(!(kind === "PreToolUse" || kind === "PostToolUse") ||
			event.tool_name !== "Bash")
	)
		return null;
	const key = agent ? event.agent_id : event.tool_use_id;
	if (!key || typeof key !== "string" || typeof event.session_id !== "string")
		return null;
	const input = event.tool_input as { command?: unknown } | undefined;
	const name = agent
		? event.agent_type
		: typeof input?.command === "string"
			? input.command.trim().split(/\s+/, 1)[0]
			: null;
	const label =
		typeof name === "string" && /^[\w.-]{1,48}$/.test(name)
			? name
			: agent
				? "agent"
				: "shell";
	return {
		id: rowId(event.session_id, agent, key),
		kind: agent ? "agent" : "shell",
		label,
		started: now,
		...(kind === "PostToolUse" || kind === "SubagentStop"
			? { ended: now }
			: {}),
	};
}
export function collectionError(cwd: string) {
	const dir = folder(cwd);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = path.join(dir, "error-" + process.pid);
	fs.writeFileSync(file, "collection_failed", { flag: "wx", mode: 0o600 });
	fs.renameSync(file, path.join(dir, "last-error"));
}
export function hadError(root: string) {
	const entry = fs.lstatSync(path.join(folder(root), "last-error"), {
		throwIfNoEntry: false,
	});
	return entry && Date.now() - entry.mtimeMs < 600000;
}
export function record(event: Record<string, unknown>) {
	const row = observe(event, Date.now());
	if (!row || typeof event.cwd !== "string" || !path.isAbsolute(event.cwd))
		return;
	const dir = folder(event.cwd);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = path.join(dir, row.id + ".json");
	if (row.ended) {
		row.missingStart = true;
		try {
			const old = JSON.parse(fs.readFileSync(file, "utf8"));
			if (old.ended) return;
			if (typeof old.started === "number" && old.started <= row.ended) {
				row.missingStart = false;
				row.started = old.started;
				row.label = old.label;
			}
		} catch {}
	}
	// Limit historical file accumulation without discarding unpaired starts.
	if (row.ended && row.id.startsWith("00")) {
		for (const name of fs.readdirSync(dir)) {
			if (!/^[a-f0-9]{24}\.json$/.test(name)) continue;
			const old = path.join(dir, name);
			try {
				const st = fs.lstatSync(old);
				if (
					st.isFile() &&
					st.size <= 1024 &&
					Date.now() - st.mtimeMs > 86400000 &&
					JSON.parse(fs.readFileSync(old, "utf8")).ended
				)
					fs.unlinkSync(old);
			} catch {}
		}
	}
	const temp = file + "." + process.pid;
	fs.writeFileSync(temp, JSON.stringify(row), { mode: 0o600, flag: "wx" });
	fs.renameSync(temp, file);
}
// A shell row is one tool call. Without an end for an hour, the end was lost,
// for example because the call was interrupted. A late end shows it again.
const lostShell = (row: Observation) =>
	row.kind === "shell" && !row.ended && Date.now() - row.started > 3600000;
export function observations(root: string) {
	const dir = folder(root);
	const result: Observation[] = [];
	if (!fs.existsSync(dir)) return result;
	for (const file of fs.readdirSync(dir)) {
		if (!/^[a-f0-9]{24}\.json$/.test(file)) continue;
		const full = path.join(dir, file);
		try {
			const stat = fs.lstatSync(full);
			if (!stat.isFile() || stat.size > 1024) continue;

			const row = JSON.parse(fs.readFileSync(full, "utf8"));
			if (row.ended && Date.now() - stat.mtimeMs > 86400000) continue;
			if (lostShell(row)) continue;
			if (
				typeof row.label === "string" &&
				typeof row.started === "number" &&
				row.id + ".json" === file
			)
				result.push(row);
		} catch {}
	}
	return result.sort(
		(a, b) =>
			Number(!!a.ended) - Number(!!b.ended) ||
			(b.ended ?? b.started) - (a.ended ?? a.started),
	);
}

export function activityTime(
	start: number | undefined,
	end: number | undefined,
	open = "미확인",
	now = Date.now(),
) {
	const clock = (t: number) => new Date(t + 9 * 3600000).toISOString();
	const today = clock(now).slice(0, 10);
	function stamp(t: number | undefined) {
		if (t === undefined || !Number.isFinite(t) || t < 0 || t > 253402268399999)
			return "미확인";
		const iso = clock(t);
		return (
			(iso.slice(0, 10) === today ? "" : iso.slice(5, 10) + " ") +
			iso.slice(11, 19)
		);
	}
	return stamp(start) + " → " + (end === undefined ? open : stamp(end));
}
