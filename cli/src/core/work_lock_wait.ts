import { performance } from "node:perf_hooks";

export const WORK_LOCK_RECLAIM_INTERVAL_MS = 100;
export const WORK_LOCK_MAX_RETRY_MS = 50;

export class WorkLockWait {
  private retryMs: number;
  private lastReclaimAt: number | null = null;

  constructor(
    private readonly baseRetryMs: number,
    private readonly now: () => number = () => performance.now(),
    private readonly random: () => number = Math.random,
  ) {
    this.retryMs = baseRetryMs;
  }

  shouldReclaim(): boolean {
    const now = this.now();
    if (
      this.lastReclaimAt !== null &&
      now - this.lastReclaimAt < WORK_LOCK_RECLAIM_INTERVAL_MS
    ) {
      return false;
    }
    this.lastReclaimAt = now;
    return true;
  }

  nextSleepMs(remainingMs: number = Number.POSITIVE_INFINITY): number {
    if (this.baseRetryMs <= 0) return 0;
    const current = this.retryMs;
    this.retryMs = Math.min(
      current * 2,
      Math.max(this.baseRetryMs, WORK_LOCK_MAX_RETRY_MS),
    );
    const jittered = Math.max(
      1,
      Math.ceil(current / 2 + this.random() * (current / 2)),
    );
    return Math.max(0, Math.min(jittered, remainingMs));
  }
}
