import * as fs from "node:fs";
import * as path from "node:path";

export const STOP_LOCK_STALE_MS = 60_000;

export function stopLockPath(checkpointDir: string, key: string): string {
	return path.join(checkpointDir, `stop-${key}.lock`);
}

export function withStopLock<T>(
	lockPath: string,
	busy: () => T,
	run: () => T,
): T {
	let descriptor: number | null = null;
	for (let attempt = 0; attempt < 2 && descriptor === null; attempt += 1) {
		try {
			descriptor = fs.openSync(lockPath, "wx", 0o600);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (!stopLockIsStale(lockPath)) return busy();
			fs.rmSync(lockPath, { force: true });
		}
	}
	if (descriptor === null) return busy();
	try {
		fs.writeSync(descriptor, `${process.pid}\n`);
		return run();
	} finally {
		fs.closeSync(descriptor);
		fs.rmSync(lockPath, { force: true });
	}
}

function stopLockIsStale(lockPath: string): boolean {
	try {
		return Date.now() - fs.statSync(lockPath).mtimeMs > STOP_LOCK_STALE_MS;
	} catch {
		return true;
	}
}
