import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { sha256 } from "../util/hash.js";

const nightSchema = z.object({
	id: z.string().uuid(),
	root: z.string(),
	accountHome: z.string(),
	work: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
	until: z.number().int().positive().max(253402300799999),
	terminal: z.string().optional(),
	binding: z.string().optional(),
	holds: z.number().int().nonnegative(),
	wakes: z.number().int().nonnegative(),
	turn: z.string().optional(),
	extensionAtHigh: z.number().int().nonnegative().optional(),
	evidence: z
		.object({ refs: z.array(z.string()), blocked: z.array(z.string()) })
		.optional(),
	verifiedHigh: z.number().int().nonnegative().optional(),
	hookGeneration: z.number().int().nonnegative().optional(),
	verifiedAtHold: z.number().int().nonnegative().optional(),
	progress: z.string(),
	stalled: z.number().int().nonnegative(),
	plan: z
		.object({
			head: z.string(),
			progress: z.string(),
			initial: z.boolean().optional(),
			inferred: z.boolean().optional(),
			ready: z.array(z.string()).min(1).max(64),
			approval: z.array(z.string()).max(64),
			waiting: z.array(z.string()).max(64),
			external: z
				.array(
					z.object({
						work: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),
						item: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),
						reason: z.enum(["approval", "waiting"]),
						repository: z.string().min(1),
						revision: z.string().min(1),
					}),
				)
				.max(64)
				.optional(),
		})
		.optional(),
	checkedProgress: z.string().optional(),
	pending: z
		.object({
			digest: z.string(),
			after: z.number(),
			planned: z.boolean().optional(),
		})
		.optional(),
	expecting: z.number().optional(),
	receipt: z.string().min(1).max(512).optional(),
	reason: z.string().optional(),
	stoppedAt: z.number().optional(),
	discarded: z
		.object({
			at: z.number(),
			reason: z.enum([
				"working",
				"reply_changed",
				"progress_question",
				"read_error",
			]),
		})
		.optional(),
});
export type Night = z.infer<typeof nightSchema>;

export function nightPath(session: string) {
	if (!session || session.length > 512)
		throw new Error("missing Codex session ID");
	return path.join(
		os.homedir(),
		".anamnesis",
		"codex-night",
		sha256(session).slice(7) + ".json",
	);
}
export function readNight(file: string): Night | undefined {
	if (!fs.existsSync(file)) return;
	const s = nightSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
	if (
		!s.reason &&
		(fs.existsSync(file + ".off") ||
			fs.existsSync(file + "." + s.id + ".cancel"))
	) {
		const off = file + ".off",
			marker = fs.existsSync(off) ? off : file + "." + s.id + ".cancel";
		s.reason = "cancelled";
		s.stoppedAt = fs.statSync(marker).mtimeMs;
	}
	return s;
}
// Persist opt-out even before the first Stop or during a concurrent arm.
export function disableNight(file: string) {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	fs.writeFileSync(file + ".off", "", { flag: "a", mode: 0o600 });
}
export function cancelNight(file: string, id: string) {
	fs.writeFileSync(file + "." + id + ".cancel", "", { mode: 0o600 });
}
// Only the owner of this short critical section may consume a retry.
export function changeNight<T>(
	file: string,
	fn: (state: Night | undefined) => [Night, T],
): T {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const lock = file + ".lock";
	const tmp = file + "." + randomUUID();
	fs.mkdirSync(lock, { mode: 0o700 });
	try {
		const [next, result] = fn(readNight(file));
		if (next.reason) next.stoppedAt ??= Date.now();
		fs.writeFileSync(tmp, JSON.stringify(nightSchema.parse(next)), {
			mode: 0o600,
			flag: "wx",
		});
		fs.renameSync(tmp, file);
		return result;
	} finally {
		fs.rmSync(tmp, { force: true });
		fs.rmdirSync(lock);
	}
}

export const accountHome = () =>
	sha256(process.env.CODEX_HOME || os.homedir() + "/.codex");

export function projectAutopilot(roots: string[], includeStopped = false) {
	const dir = path.join(os.homedir(), ".anamnesis", "codex-night");
	const result: {
		work: string;
		until: number;
		resume: boolean;
		watch: boolean;
		hook: boolean;
		reason?: string;
		watchAt?: number;
		bindingKey?: string;
		discarded?: Night["discarded"];
		stoppedAt?: number;
		externalApproval?: number;
		externalWaiting?: number;
		holds?: number;
		wakes?: number;
		pending?: boolean;
		expecting?: boolean;
		sent?: boolean;
		stalled?: number;
		hookAt?: number;
		planHead?: string;
		ready?: string[];
		approval?: string[];
		waiting?: string[];
	}[] = [];
	const now = Date.now(),
		account = accountHome();
	let files: string[];
	try {
		files = fs.readdirSync(dir);
	} catch {
		return result;
	}
	for (const file of files) {
		if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
		try {
			const s = readNight(path.join(dir, file));
			if (
				s &&
				(includeStopped || (!s.reason && s.until > now)) &&
				s.accountHome === account &&
				roots.includes(s.root)
			)
				result.push({
					work: s.work,
					until: s.until,
					resume: !!s.terminal,
					...nightHealth(path.join(dir, file), s, now),
					...(includeStopped
						? {
								reason: s.reason ?? (s.until <= now ? "expired" : undefined),
								discarded: s.discarded,
								stoppedAt:
									s.stoppedAt ?? (s.until <= now ? s.until : undefined),
								watchAt: markerTime(path.join(dir, file), s, "watch"),
								hookAt: markerTime(path.join(dir, file), s, "hook"),
								bindingKey: sha256(s.id),
								externalApproval: s.plan?.external?.filter(
									(x) => x.reason === "approval",
								).length,
								externalWaiting: s.plan?.external?.filter(
									(x) => x.reason === "waiting",
								).length,
								holds: s.holds,
								wakes: s.wakes,
								pending: !!s.pending,
								expecting: s.expecting !== undefined,
								sent: !!s.receipt,
								stalled: s.stalled,
								planHead: s.plan?.head,
								ready: s.plan?.ready,
								approval: s.plan?.approval,
								waiting: s.plan?.waiting,
							}
						: {}),
				});
		} catch {
			/* One unreadable guard must not break the entire monitor. */
		}
	}
	return result.sort((a, b) => a.until - b.until);
}

export function isWorkCommand(input?: { command?: unknown; cmd?: unknown }) {
	const command = input?.command ?? input?.cmd;
	if (typeof command !== "string") return false;
	// Match only a direct invocation, never snippets embedded in scripts or heredocs.
	const direct = command
		.trimStart()
		.replace(
			/^(?:[A-Za-z_]\w*=(?:[^\s;&|'"<>]+|"[^"\n]*"|'[^'\n]*')\s+)*/u,
			"",
		);
	return /^(?:(?:[^\s;&|'"<>]*\/)?anamnesis|"[^"\n]*\/anamnesis"|'[^'\n]*\/anamnesis')\s+work(?:\s|$)/u.test(
		direct,
	);
}

export function heartbeat(
	file: string,
	s: Night,
	kind: "hook" | "watch",
	now = Date.now(),
) {
	const marker = file + "." + s.id + "." + kind;
	try {
		if (fs.existsSync(marker) && now - fs.statSync(marker).mtimeMs < 15000)
			return;
		fs.writeFileSync(marker, "", { mode: 0o600 });
	} catch {
		/* telemetry must not disable the guard */
	}
}
export function nightHealth(file: string, s: Night, now = Date.now()) {
	function recent(kind: string, max: number) {
		try {
			const age = now - fs.statSync(file + "." + s.id + "." + kind).mtimeMs;
			return age >= 0 && age <= max;
		} catch {
			return false;
		}
	}
	return {
		watch: !!s.terminal && recent("watch", 90000),
		hook: recent("hook", 300000),
	};
}

function markerTime(file: string, s: Night, kind: "hook" | "watch") {
	try {
		return fs.statSync(file + "." + s.id + "." + kind).mtimeMs;
	} catch {
		return undefined;
	}
}
