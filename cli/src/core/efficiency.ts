import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256 } from "../util/hash.js";
import type { Cursor } from "./codex_usage.js";
import { accountHome, nightPath, readNight } from "./night_state.js";

export interface Efficiency {
	windows: {
		minutes: number;
		perMinute: number;
		previousPerMinute?: number;
		events: number;
		average?: number;
	}[];
	comparable?: number;
	byBinding?: Record<string, number>;
	repeatedQueries: number;
	repeatedFailures: number;
	attributedTokens: number;
	unattributedTokens: number;
}
type Sample = {
	at: number;
	scope: string;
	bindingKey?: string;
	kind?: "query" | "failure";
	fingerprint?: string;
	id?: string;
};
const directory = (home: string) =>
	path.join(
		os.homedir(),
		".anamnesis",
		"codex-observation",
		sha256(home).slice(7),
	);
function samples(file: string, now: number): Sample[] {
	try {
		return (JSON.parse(fs.readFileSync(file, "utf8")) as Sample[]).filter(
			(s) => s.at > now - 3600000 && s.at <= now,
		);
	} catch {
		return [];
	}
}
// Only compare allowlisted commands with an explicit exit status and complete output.
interface ToolEvent {
	session_id: string;
	tool_use_id?: string;
	cwd?: string;
	tool_input?: { cmd?: string; command?: string; workdir?: string };
	tool_response?: {
		exit_code?: number;
		exitCode?: number;
		output?: string;
		stdout?: string;
		stderr?: string;
		truncated?: boolean;
	};
}
function signal(
	event: ToolEvent,
	digest: (value: unknown) => string,
): Partial<Sample> {
	const cmd = event.tool_input?.cmd ?? event.tool_input?.command;
	const response = event.tool_response;
	if (
		typeof cmd !== "string" ||
		!/^[\w. /:@-]{1,512}$/.test(cmd) ||
		(event.tool_input?.workdir && event.tool_input.workdir !== event.cwd)
	)
		return {};
	const code = response?.exit_code ?? response?.exitCode;
	const output = response?.output ?? response?.stdout;
	if (
		!response ||
		!Number.isInteger(code) ||
		typeof output !== "string" ||
		response.truncated ||
		output.length > 65536
	)
		return {};
	const query =
		/^(git (status|log|diff)|gh (pr (checks|view)|run view)|ls|cat)( |$)/.test(
			cmd,
		);
	const failure =
		/^(npm (run )?test|npx vitest run|pytest|cargo test|go test)( |$)/.test(
			cmd,
		) && code !== 0;
	if (!failure && !(query && code === 0)) return {};
	return {
		kind: failure ? "failure" : "query",
		fingerprint: digest([event.cwd, cmd, code, output, response.stderr]),
	};
}
export function observeTool(event: ToolEvent, now = Date.now()) {
	try {
		const state = readNight(nightPath(event.session_id));
		if (
			!state ||
			state.accountHome !== accountHome() ||
			state.reason ||
			state.until <= now
		)
			return;
		const dir = directory(
			process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
		);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const keyPath = path.join(dir, "key");
		if (!fs.existsSync(keyPath))
			fs.writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: "wx" });
		const key = fs.readFileSync(keyPath);
		if (key.length !== 32) return;
		const digest = (value: unknown) =>
			createHmac("sha256", key).update(JSON.stringify(value)).digest("hex");
		const file = path.join(dir, sha256(event.session_id).slice(7) + ".json");
		const rows = samples(file, now);
		const id =
			typeof event.tool_use_id === "string"
				? digest(event.tool_use_id)
				: undefined;
		if (id && rows.some((s) => s.id === id)) return;
		rows.push({
			at: now,
			bindingKey: sha256(state.id),
			scope: digest([state.root, state.work, state.id]),
			id,
			...signal(event, digest),
		});
		const tmp = file + "." + randomUUID();
		try {
			fs.writeFileSync(tmp, JSON.stringify(rows.slice(-512)), {
				mode: 0o600,
				flag: "wx",
			});
			fs.renameSync(tmp, file);
		} finally {
			fs.rmSync(tmp, { force: true });
		}
	} catch {
		/* Observation cannot change hook decisions. */
	}
}
// Only the monitor prunes inactive sessions. Never touch delivery or Work state.
function removeExpired(home: string, now: number) {
	const dir = directory(home);
	try {
		for (const file of fs.readdirSync(dir)) {
			if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
			const full = path.join(dir, file);
			const stat = fs.lstatSync(full);
			if (stat.isFile() && stat.mtimeMs <= now - 3600000) fs.unlinkSync(full);
		}
	} catch {
		/* Missing or unavailable observation storage. */
	}
}
// A notification must describe the current guard, never another Work or session.
export function currentRepeat(session: string, binding: string, now: number) {
	const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
	const rows = samples(
		path.join(directory(home), sha256(session).slice(7) + ".json"),
		now,
	).slice(-3);
	const last = rows.at(-1);
	if (
		rows.length === 3 &&
		last?.fingerprint &&
		rows.every(
			(row) =>
				row.at > now - 300000 &&
				row.bindingKey === sha256(binding) &&
				row.scope === last.scope &&
				row.fingerprint === last.fingerprint,
		)
	)
		return { kind: last.kind, key: last.fingerprint };
}
export function efficiency(
	home: string,
	cursors: Iterable<Cursor>,
	now: number,
	partial: boolean,
): Efficiency {
	removeExpired(home, now);
	const windows = [5, 15, 60].map((minutes) => ({
		minutes,
		total: 0,
		previous: 0,
		events: 0,
	}));
	const byBinding: Record<string, number> = Object.create(null);
	let comparable = 0,
		repeatedQueries = 0,
		repeatedFailures = 0,
		attributedTokens = 0;
	for (const c of cursors) {
		const rows =
			c.sessionKey && c.forkStart === undefined
				? samples(path.join(directory(home), c.sessionKey + ".json"), now)
				: [];
		let streak = 0,
			prior: Sample | undefined;
		for (const row of rows) {
			if (row.at <= now - 300000) continue;
			if (row.fingerprint) comparable++;
			streak =
				row.fingerprint &&
				prior?.scope === row.scope &&
				prior.fingerprint === row.fingerprint
					? streak + 1
					: 1;
			if (streak === 3) {
				if (row.kind === "failure") repeatedFailures++;
				else if (row.kind === "query") repeatedQueries++;
			}
			prior = row;
		}
		let start = 0;
		let previous = 0,
			index = 0;
		for (const [time, n] of c.events) {
			if (time > now) continue;
			for (const w of windows) {
				const span = w.minutes * 60000;
				if (time > now - span) {
					w.total += n;
					w.events++;
				} else if (time > now - 2 * span) w.previous += n;
			}
			// Both ends of the usage delta must be inside one observed binding generation.
			while (index < rows.length && rows[index].at < time) {
				if (rows[index].scope !== rows[index - 1]?.scope) start = index;
				index++;
			}
			const after = rows[index];
			if (
				!partial &&
				time > now - 3600000 &&
				after &&
				previous < time &&
				rows[start]?.at <= previous &&
				rows[index - 1]?.scope === after.scope
			) {
				attributedTokens += n;
				if (after.bindingKey)
					byBinding[after.bindingKey] = (byBinding[after.bindingKey] ?? 0) + n;
			}
			previous = time;
		}
	}
	return {
		comparable,
		byBinding,
		windows: windows.map((w) => ({
			minutes: w.minutes,
			events: w.events,
			perMinute: w.total / w.minutes,
			previousPerMinute: partial ? undefined : w.previous / w.minutes,
			average: w.events ? w.total / w.events : undefined,
		})),
		repeatedQueries,
		repeatedFailures,
		attributedTokens,
		unattributedTokens: windows[2].total - attributedTokens,
	};
}
