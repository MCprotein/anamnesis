import { describe, expect, it } from "vitest";
import {
  WORK_LOCK_MAX_RETRY_MS,
  WORK_LOCK_RECLAIM_INTERVAL_MS,
  WorkLockWait,
} from "./work_lock_wait.js";

describe("WorkLockWait", () => {
  it("reclaims on the first miss and then once per interval", () => {
    let clock = 1_000;
    const wait = new WorkLockWait(2, () => clock, () => 1);
    expect(wait.shouldReclaim()).toBe(true);
    clock += WORK_LOCK_RECLAIM_INTERVAL_MS - 1;
    expect(wait.shouldReclaim()).toBe(false);
    clock += 1;
    expect(wait.shouldReclaim()).toBe(true);
    expect(wait.shouldReclaim()).toBe(false);
  });

  it("doubles the sleep up to the cap and keeps jitter inside the current step", () => {
    const highest = new WorkLockWait(2, () => 0, () => 1);
    expect(Array.from({ length: 7 }, () => highest.nextSleepMs())).toEqual([
      2, 4, 8, 16, 32, WORK_LOCK_MAX_RETRY_MS, WORK_LOCK_MAX_RETRY_MS,
    ]);
    const lowest = new WorkLockWait(8, () => 0, () => 0);
    expect(Array.from({ length: 4 }, () => lowest.nextSleepMs())).toEqual([4, 8, 16, 25]);
  });

  it("never sleeps past the remaining lock wait", () => {
    const wait = new WorkLockWait(40, () => 0, () => 1);
    expect(wait.nextSleepMs(7)).toBe(7);
    expect(wait.nextSleepMs(0)).toBe(0);
    expect(wait.nextSleepMs(-5)).toBe(0);
    expect(wait.nextSleepMs(1_000)).toBe(WORK_LOCK_MAX_RETRY_MS);
  });

  it("keeps a zero retry as a busy retry and a larger base as its own cap", () => {
    const busy = new WorkLockWait(0, () => 0, () => 1);
    expect([busy.nextSleepMs(), busy.nextSleepMs()]).toEqual([0, 0]);
    const slow = new WorkLockWait(80, () => 0, () => 1);
    expect([slow.nextSleepMs(), slow.nextSleepMs()]).toEqual([80, 80]);
  });
});
