import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";

export const waitLockSchema = z
	.object({
		pid: z.number().int().positive(),
		session_id: z.string().nullable(),
		started_at: z.string(),
		duration_ms: z.number().int().positive(),
	})
	.strict();
export type WaitLock = z.infer<typeof waitLockSchema>;

export interface WaitLockHeld {
	holder: WaitLock | null;
}

export function waitLockPath(
	checkpointDir: string,
	key: string | null,
): string {
	return path.join(checkpointDir, `wait-${key ?? "project"}.lock`);
}

export function acquireWaitLock(
	lockPath: string,
	record: WaitLock,
	nowMs: number,
	isAlive: (pid: number) => boolean,
): WaitLockHeld | null {
	const temp = `${lockPath}.${record.pid}.${nowMs}.tmp`;
	fs.writeFileSync(temp, `${JSON.stringify(record)}\n`, "utf8");
	try {
		for (let attempt = 0; attempt < 2; attempt += 1) {
			try {
				// comment: link fails when the lock exists, so a complete lock file appears in one step.
				fs.linkSync(temp, lockPath);
				return null;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const holder = readWaitLock(lockPath);
			const stale = holder
				? waitLockIsStale(holder, nowMs, isAlive)
				: unreadableLockIsStale(lockPath, nowMs, record.duration_ms);
			if (!stale) return { holder };
			fs.rmSync(lockPath, { force: true });
		}
		return { holder: readWaitLock(lockPath) };
	} finally {
		fs.rmSync(temp, { force: true });
	}
}

export function hasLiveWaitLock(
	lockPath: string,
	nowMs: number,
	durationMs: number,
	isAlive: (pid: number) => boolean = processIsAlive,
): boolean {
	if (!fs.existsSync(lockPath)) return false;
	const holder = readWaitLock(lockPath);
	if (!holder) return !unreadableLockIsStale(lockPath, nowMs, durationMs);
	return !waitLockIsStale(holder, nowMs, isAlive);
}

function unreadableLockIsStale(
	lockPath: string,
	nowMs: number,
	durationMs: number,
): boolean {
	try {
		return nowMs - fs.statSync(lockPath).mtimeMs > durationMs * 2;
	} catch {
		return true;
	}
}

export function waitLockIsStale(
	holder: WaitLock,
	nowMs: number,
	isAlive: (pid: number) => boolean,
): boolean {
	const startedMs = Date.parse(holder.started_at);
	return (
		!isAlive(holder.pid) ||
		!Number.isFinite(startedMs) ||
		nowMs - startedMs > holder.duration_ms * 2
	);
}

export function readWaitLock(lockPath: string): WaitLock | null {
	try {
		const parsed = waitLockSchema.safeParse(
			JSON.parse(fs.readFileSync(lockPath, "utf8")),
		);
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

export function releaseWaitLock(lockPath: string, record: WaitLock): void {
	const holder = readWaitLock(lockPath);
	if (
		holder &&
		holder.pid === record.pid &&
		holder.started_at === record.started_at
	) {
		fs.rmSync(lockPath, { force: true });
	}
}

export function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function processIsCheckpointWait(pid: number): boolean {
	const result = spawnSync("ps", ["-o", "command=", "-p", String(pid)], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 2_000,
	});
	if (result.error || result.status !== 0) return false;
	return /\bcheckpoint\b.*\bwait\b/u.test(result.stdout);
}

export interface StopWaitLockInput {
	lock_path: string;
	session_id: string | null;
	now_ms: number;
	is_alive?: (pid: number) => boolean;
	is_wait_process?: (pid: number) => boolean;
	signal?: (pid: number) => void;
}

export interface StoppedWaitLock {
	pid: number;
	signaled: boolean;
}

export function stopWaitLock(input: StopWaitLockInput): StoppedWaitLock | null {
	const isAlive = input.is_alive ?? processIsAlive;
	const holder = readWaitLock(input.lock_path);
	if (!holder || holder.session_id !== input.session_id) return null;
	fs.rmSync(input.lock_path, { force: true });
	if (waitLockIsStale(holder, input.now_ms, isAlive)) return null;
	// comment: an unconfirmed process gets no signal; the paused state makes that wait end without output.
	if (!(input.is_wait_process ?? processIsCheckpointWait)(holder.pid)) {
		return { pid: holder.pid, signaled: false };
	}
	(input.signal ?? ((pid: number) => process.kill(pid, "SIGTERM")))(holder.pid);
	return { pid: holder.pid, signaled: true };
}
