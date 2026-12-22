import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CheckpointProgress,
	checkpointProgress,
} from "../core/checkpoint_progress.js";
import {
	checkpointSessionKey,
	idleWakesPaused,
	markWakeDue,
	newCheckpointSessionState,
	PROJECT_CHECKPOINT_KEY,
	pausedCheckpointState,
	readCheckpointSessionState,
	recordStopBlock,
	recordWake,
	sameBlockProgress,
	unproductiveCount,
	writeCheckpointSessionState,
} from "../core/checkpoint_state.js";
import {
	acquireWaitLock,
	processIsCheckpointWait,
	waitLockIsStale,
	waitLockPath,
} from "../core/checkpoint_wait_lock.js";
import { resolveWorkStateRoot } from "../core/work_storage.js";
import {
	CheckpointWaitStatus,
	formatCheckpointShow,
	pauseCheckpoint,
	resumeCheckpoint,
	showCheckpoint,
	waitCheckpoint,
} from "./checkpoint.js";
import {
	CHECKPOINT_ITEMS_LINE,
	CHECKPOINT_SCOPE_LINE,
} from "./checkpoint_hook.js";

function full(fingerprint: string): CheckpointProgress {
	return { fingerprint, partial: false };
}

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function tempDir(): string {
	const dir = fs.mkdtempSync(
		path.join(os.tmpdir(), "anamnesis-checkpoint-cmd-"),
	);
	roots.push(dir);
	return dir;
}

function setup(policy: string | null): {
	root: string;
	env: NodeJS.ProcessEnv;
} {
	const home = tempDir();
	if (policy !== null) {
		fs.writeFileSync(path.join(home, "settings.yaml"), policy, "utf8");
	}
	return { root: tempDir(), env: { ANAMNESIS_HOME: home } };
}

const START = Date.parse("2026-12-01T00:00:00.000Z");

describe("checkpoint show", () => {
	it("shows each value with its layer", () => {
		const { root, env } = setup(
			"checkpoint:\n  interval: PT15M\n  prompt: Check now.\n",
		);
		const result = showCheckpoint(root, env);
		expect(result.policy.interval).toBe("PT15M");
		expect(result.sources.interval).toBe("user");
		expect(result.sources.stop_continue).toBe("product");
		const text = formatCheckpointShow(result);
		expect(text).toContain("interval");
		expect(text).toContain("PT15M  (user)");
		expect(text).toContain("    Check now.");
	});
});

describe("checkpoint wait", () => {
	it("prints nothing when checkpoint is off", async () => {
		const { root, env } = setup(null);
		let slept = false;
		const result = await waitCheckpoint({
			project_root: root,
			session_id: null,
			for_duration: null,
			env,
			sleep: async () => {
				slept = true;
			},
		});
		expect(result).toEqual({
			status: CheckpointWaitStatus.Disabled,
			output: null,
			lock_path: null,
		});
		expect(slept).toBe(false);
	});

	it("sleeps for the interval, marks the check due for the hook, and releases the lock", async () => {
		const { root, env } = setup(
			"checkpoint:\n  interval: PT20M\n  prompt: Check now.\n",
		);
		const stateRoot = resolveWorkStateRoot(root).state_root;
		const key = checkpointSessionKey("claude", "session-1");
		writeCheckpointSessionState(stateRoot, key, {
			...newCheckpointSessionState("2026-11-30T23:00:00.000Z"),
			session_id: "session-1",
			last_checkpoint_at: "2026-11-30T23:40:00.000Z",
			prompt_hash: "old-hash",
		});
		const sleeps: number[] = [];
		const result = await waitCheckpoint({
			project_root: root,
			session_id: "session-1",
			for_duration: null,
			env,
			clock: () => START,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		expect(sleeps).toEqual([20 * 60_000]);
		expect(result.status).toBe(CheckpointWaitStatus.Woke);
		expect(result.output).toBe(
			[
				"anamnesis checkpoint (wake timer, PT20M): the check is due now. The checkpoint hook adds the check text after your next tool call, so run a tool now (for example the wait command below, when one is shown). Then do the check, report it to the user, and continue the task if work that you can do now remains.",
				"To wait again, run `anamnesis checkpoint wait --session 'session-1'` in the background and stop.",
			].join("\n"),
		);
		expect(result.output).not.toContain("Check now.");
		expect(fs.existsSync(result.lock_path ?? "")).toBe(false);
		const state = readCheckpointSessionState(stateRoot, key);
		expect(state?.last_checkpoint_at).toBe("2026-11-30T23:40:00.000Z");
		expect(state?.prompt_hash).toBe("old-hash");
		expect(state?.wake_due_at).toBe("2026-12-01T00:00:00.000Z");
		expect(state?.next_probe_at).toBe("2026-12-01T00:00:00.000Z");
		expect(state?.checked_at).toBe("2026-12-01T00:00:00.000Z");
		expect(state?.idle_wakes).toBe(1);
	});

	it("keeps printing and recording the check for a wait without a session", async () => {
		const { root, env } = setup(
			"checkpoint:\n  interval: PT20M\n  prompt: Check now.\n",
		);
		const result = await waitCheckpoint({
			project_root: root,
			session_id: null,
			for_duration: null,
			env,
			clock: () => START,
			sleep: async () => {},
		});
		expect(result.status).toBe(CheckpointWaitStatus.Woke);
		expect(result.output).toBe(
			[
				"anamnesis checkpoint (wake timer, PT20M): run this check now, report the result to the user, then continue or wait again.",
				"Re-check the current state with tools. Base every answer on what you find now, not on an earlier answer.",
				"Check now.",
				CHECKPOINT_ITEMS_LINE,
				"Write the report in your reply to the user. Start it with a line that begins with [checkpoint]. Keep that tag as it is and write the rest in the user's language.",
				CHECKPOINT_SCOPE_LINE,
				"To wait again, run `anamnesis checkpoint wait` in the background and stop.",
			].join("\n"),
		);
		const state = readCheckpointSessionState(
			resolveWorkStateRoot(root).state_root,
			PROJECT_CHECKPOINT_KEY,
		);
		expect(state?.last_checkpoint_at).toBe("2026-12-01T00:00:00.000Z");
		expect(state?.wake_due_at).toBeNull();
		expect(state?.next_probe_at).toBe("2026-12-01T00:20:00.000Z");
	});

	it("uses --for and rejects an invalid duration", async () => {
		const { root, env } = setup("checkpoint:\n  prompt: Check now.\n");
		const sleeps: number[] = [];
		await waitCheckpoint({
			project_root: root,
			session_id: null,
			for_duration: "PT5S",
			env,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		expect(sleeps).toEqual([5_000]);
		await expect(
			waitCheckpoint({
				project_root: root,
				session_id: null,
				for_duration: "5m",
				env,
				sleep: async () => {},
			}),
		).rejects.toThrow("--for must be an ISO duration");
	});

	it("prints the exact next wait command and does not count a wake as unproductive", async () => {
		const { root, env } = setup("checkpoint:\n  prompt: Check now.\n");
		const stateRoot = resolveWorkStateRoot(root).state_root;
		const key = checkpointSessionKey("claude", "it's-1");
		const progress = checkpointProgress({
			project_root: root,
			ledger_head: null,
		}).fingerprint;
		writeCheckpointSessionState(stateRoot, key, {
			...newCheckpointSessionState("2026-12-01T00:00:00.000Z"),
			progress_at_checkpoint: progress,
			unproductive_count: 1,
		});
		for (let round = 0; round < 3; round += 1) {
			const result = await waitCheckpoint({
				project_root: root,
				session_id: "it's-1",
				for_duration: "PT5M",
				env,
				sleep: async () => {},
			});
			expect(result.status).toBe(CheckpointWaitStatus.Woke);
			expect(result.output?.split("\n").at(-1)).toBe(
				"To wait again, run `anamnesis checkpoint wait --session 'it'\"'\"'s-1' --for PT5M` in the background and stop.",
			);
		}
		expect(readCheckpointSessionState(stateRoot, key)?.unproductive_count).toBe(
			1,
		);
	});

	it("pauses the timer chain after max_idle_wakes wakes without progress", async () => {
		const { root, env } = setup(
			"checkpoint:\n  prompt: Check now.\n  max_idle_wakes: 2\n",
		);
		const wake = () =>
			waitCheckpoint({
				project_root: root,
				session_id: "session-1",
				for_duration: null,
				env,
				sleep: async () => {},
			});
		const first = await wake();
		expect(first.status).toBe(CheckpointWaitStatus.Woke);
		expect(first.output).toContain("To wait again");
		const second = await wake();
		expect(second.status).toBe(CheckpointWaitStatus.WokeIdlePaused);
		expect(second.output).toContain("the check is due now.");
		expect(second.output).not.toContain("Check now.");
		expect(second.output).not.toContain("To wait again");
		expect(
			readCheckpointSessionState(
				resolveWorkStateRoot(root).state_root,
				checkpointSessionKey("claude", "session-1"),
			)?.wake_due_at,
		).not.toBeNull();
		expect(second.output?.split("\n").at(-1)).toBe(
			"anamnesis checkpoint: paused: no progress for 2 wakes; no next timer.",
		);
	});

	it("resets the idle wake count when progress changes", () => {
		const base = {
			...newCheckpointSessionState("2026-12-01T00:00:00.000Z"),
			wake_progress: "a",
			idle_wakes: 5,
		};
		const input = { now: "2026-12-01T01:00:00.000Z", prompt_hash: "h" };
		const a = full("a");
		const b = full("b");
		expect(
			recordWake(base, { ...input, progress: a, start_progress: a }).idle_wakes,
		).toBe(6);
		const moved = recordWake(base, {
			...input,
			progress: b,
			start_progress: b,
		});
		expect(moved.idle_wakes).toBe(0);
		expect(idleWakesPaused(moved, b, 1)).toBe(false);
		expect(
			recordWake(newCheckpointSessionState(input.now), {
				...input,
				progress: full("x"),
				start_progress: full("x"),
			}).idle_wakes,
		).toBe(1);
	});

	it("counts a partial fingerprint as no progress and keeps the full fingerprint base", () => {
		const base = {
			...newCheckpointSessionState("2026-12-01T00:00:00.000Z"),
			wake_progress: "a",
			idle_wakes: 3,
			progress_at_checkpoint: "a",
			last_block_progress: "a",
			unproductive_count: 2,
		};
		const input = { now: "2026-12-01T01:00:00.000Z", prompt_hash: "h" };
		const partial = { fingerprint: "other", partial: true };
		const woke = recordWake(base, {
			...input,
			progress: partial,
			start_progress: partial,
		});
		expect(woke.idle_wakes).toBe(4);
		expect(woke.wake_progress).toBe("a");
		expect(unproductiveCount(base, partial)).toBe(2);
		expect(sameBlockProgress(base, partial)).toBe(true);
		const blocked = recordStopBlock(base, {
			...input,
			progress: partial,
			turn: "t",
			full: false,
		});
		expect(blocked.unproductive_count).toBe(3);
		expect(blocked.progress_at_checkpoint).toBe("a");
		expect(blocked.last_block_progress).toBe("a");
		expect(blocked.last_block_turn).toBe("t");
		expect(idleWakesPaused({ ...base, idle_wakes: 6 }, partial, 6)).toBe(true);
	});

	it("counts a due wake like recordWake, clears it on a check or pause, and counts its held stop like the re-arm hold", () => {
		const base = {
			...newCheckpointSessionState("2026-12-01T00:00:00.000Z"),
			last_checkpoint_at: "2026-12-01T00:00:00.000Z",
			wake_progress: "a",
			idle_wakes: 2,
			progress_at_checkpoint: "a",
			last_block_progress: "a",
			unproductive_count: 1,
		};
		const input = {
			now: "2026-12-01T00:20:00.000Z",
			progress: full("a"),
			start_progress: full("a"),
		};
		const due = markWakeDue(base, input);
		const woke = recordWake(base, { ...input, prompt_hash: "h" });
		expect(due.idle_wakes).toBe(woke.idle_wakes);
		expect(due.wake_progress).toBe(woke.wake_progress);
		expect(due.unproductive_count).toBe(1);
		expect(due.last_checkpoint_at).toBe("2026-12-01T00:00:00.000Z");
		expect(due.wake_due_at).toBe(input.now);
		expect(woke.wake_due_at).toBeNull();
		const held = recordStopBlock(due, {
			now: "2026-12-01T00:21:00.000Z",
			progress: full("a"),
			prompt_hash: "h",
			turn: "t",
			full: true,
			wake: true,
		});
		const rearmHold = recordStopBlock(base, {
			now: "2026-12-01T00:21:00.000Z",
			progress: full("a"),
			prompt_hash: "h",
			turn: "t",
			full: false,
		});
		expect(held.unproductive_count).toBe(rearmHold.unproductive_count);
		expect(held.unproductive_count).toBe(2);
		expect(held.wake_due_at).toBeNull();
		expect(held.last_checkpoint_at).toBe("2026-12-01T00:21:00.000Z");
		const moved = { ...due, last_block_progress: "b" };
		expect(
			recordStopBlock(moved, {
				now: "2026-12-01T00:21:00.000Z",
				progress: full("a"),
				prompt_hash: "h",
				turn: "t",
				full: true,
				wake: true,
			}).unproductive_count,
		).toBe(1);
		expect(
			recordStopBlock(moved, {
				now: "2026-12-01T00:21:00.000Z",
				progress: full("a"),
				prompt_hash: "h",
				turn: "t",
				full: true,
			}).unproductive_count,
		).toBe(2);
		expect(pausedCheckpointState(due, input.now).wake_due_at).toBeNull();
	});

	it("saves wake state under the project key without --session and stops the chain", async () => {
		const { root, env } = setup(
			"checkpoint:\n  prompt: Check now.\n  max_idle_wakes: 2\n",
		);
		const stateRoot = resolveWorkStateRoot(root).state_root;
		const wake = () =>
			waitCheckpoint({
				project_root: root,
				session_id: null,
				for_duration: null,
				env,
				progress: () => full("same"),
				sleep: async () => {},
			});
		expect((await wake()).status).toBe(CheckpointWaitStatus.Woke);
		expect(
			readCheckpointSessionState(stateRoot, PROJECT_CHECKPOINT_KEY)?.idle_wakes,
		).toBe(1);
		expect((await wake()).status).toBe(CheckpointWaitStatus.WokeIdlePaused);
		const third = await waitCheckpoint({
			project_root: root,
			session_id: null,
			for_duration: null,
			env,
			progress: () => full("same"),
			sleep: async () => {
				throw new Error("must not sleep");
			},
		});
		expect(third).toEqual({
			status: CheckpointWaitStatus.IdlePaused,
			output:
				"anamnesis checkpoint: paused: no progress for 2 wakes; no next timer.",
			lock_path: null,
		});
	});

	it("stops the wait chain at max_idle_wakes when the fingerprint is always partial", async () => {
		const { root, env } = setup(
			"checkpoint:\n  prompt: Check now.\n  max_idle_wakes: 2\n",
		);
		let round = 0;
		const result = async () =>
			waitCheckpoint({
				project_root: root,
				session_id: "session-1",
				for_duration: null,
				env,
				progress: () => {
					round += 1;
					return { fingerprint: `slow-${round}`, partial: true };
				},
				sleep: async () => {},
			});
		expect((await result()).status).toBe(CheckpointWaitStatus.Woke);
		expect((await result()).status).toBe(CheckpointWaitStatus.WokeIdlePaused);
		expect((await result()).status).toBe(CheckpointWaitStatus.IdlePaused);
		const state = readCheckpointSessionState(
			resolveWorkStateRoot(root).state_root,
			checkpointSessionKey("claude", "session-1"),
		);
		expect(state?.idle_wakes).toBe(2);
		expect(state?.wake_progress).toBeNull();
	});

	it("runs one timer per session and reports a running one", async () => {
		const { root, env } = setup("checkpoint:\n  prompt: Check now.\n");
		let release: () => void = () => {};
		const first = waitCheckpoint({
			project_root: root,
			session_id: "session-1",
			for_duration: null,
			env,
			pid: 4242,
			is_alive: () => true,
			sleep: () =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		});
		await new Promise((resolve) => setImmediate(resolve));
		const second = await waitCheckpoint({
			project_root: root,
			session_id: "session-1",
			for_duration: null,
			env,
			pid: 4343,
			is_alive: () => true,
			sleep: async () => {},
		});
		expect(second.status).toBe(CheckpointWaitStatus.AlreadyRunning);
		expect(second.output).toContain("pid 4242");
		const other = await waitCheckpoint({
			project_root: root,
			session_id: "session-2",
			for_duration: null,
			env,
			pid: 4444,
			is_alive: () => true,
			sleep: async () => {},
		});
		expect(other.status).toBe(CheckpointWaitStatus.Woke);
		release();
		expect((await first).status).toBe(CheckpointWaitStatus.Woke);
	});

	it("prints nothing when checkpoint was turned off during the wait", async () => {
		const { root, env } = setup("checkpoint:\n  prompt: Check now.\n");
		const result = await waitCheckpoint({
			project_root: root,
			session_id: null,
			for_duration: null,
			env,
			sleep: async () => {
				fs.writeFileSync(
					path.join(env.ANAMNESIS_HOME ?? "", "settings.yaml"),
					"checkpoint:\n  enabled: false\n",
				);
			},
		});
		expect(result.status).toBe(CheckpointWaitStatus.DisabledAfterWake);
		expect(result.output).toBeNull();
	});

	it("starts no timer after max_unproductive checks without progress", async () => {
		const { root, env } = setup(
			"checkpoint:\n  prompt: Check now.\n  max_unproductive: 2\n",
		);
		const stateRoot = resolveWorkStateRoot(root).state_root;
		const key = checkpointSessionKey("claude", "session-1");
		writeCheckpointSessionState(stateRoot, key, {
			...newCheckpointSessionState("2026-12-01T00:00:00.000Z"),
			progress_at_checkpoint: checkpointProgress({
				project_root: root,
				ledger_head: null,
			}).fingerprint,
			unproductive_count: 2,
		});
		const result = await waitCheckpoint({
			project_root: root,
			session_id: "session-1",
			for_duration: null,
			env,
			sleep: async () => {
				throw new Error("must not sleep");
			},
		});
		expect(result.status).toBe(CheckpointWaitStatus.Paused);
	});
});

function seedSession(
	root: string,
	sessionId: string,
	checkedAt: string,
	extra: Partial<ReturnType<typeof newCheckpointSessionState>> = {},
): string {
	const stateRoot = resolveWorkStateRoot(root).state_root;
	const key = checkpointSessionKey("claude", sessionId);
	writeCheckpointSessionState(stateRoot, key, {
		...newCheckpointSessionState(checkedAt),
		session_id: sessionId,
		...extra,
	});
	return key;
}

describe("checkpoint pause and resume", () => {
	it("pauses the most recent session and stops its own live wait timer", () => {
		const { root, env } = setup("checkpoint:\n  prompt: Check now.\n");
		const stateRoot = resolveWorkStateRoot(root).state_root;
		seedSession(root, "old", "2026-12-01T00:00:00.000Z");
		const key = seedSession(root, "new", "2026-12-01T01:00:00.000Z");
		const lockPath = waitLockPath(path.join(stateRoot, "checkpoints"), key);
		fs.writeFileSync(
			lockPath,
			JSON.stringify({
				pid: 4242,
				session_id: "new",
				started_at: "2026-12-01T01:00:00.000Z",
				duration_ms: 1_200_000,
			}),
		);
		const signaled: number[] = [];
		const result = pauseCheckpoint({
			project_root: root,
			env,
			now: "2026-12-01T01:05:00.000Z",
			is_alive: () => true,
			is_wait_process: () => true,
			signal: (pid) => signaled.push(pid),
		});
		expect(result.session_id).toBe("new");
		expect(result.stopped_wait_pid).toBe(4242);
		expect(result.output).toContain("paused session new");
		expect(signaled).toEqual([4242]);
		expect(fs.existsSync(lockPath)).toBe(false);
		expect(readCheckpointSessionState(stateRoot, key)?.paused).toBe(true);
		expect(
			readCheckpointSessionState(
				stateRoot,
				checkpointSessionKey("claude", "old"),
			)?.paused,
		).toBe(false);
	});

	it("leaves another session's lock and deletes an unconfirmed lock without a signal", () => {
		const { root, env } = setup("checkpoint:\n  prompt: Check now.\n");
		const stateRoot = resolveWorkStateRoot(root).state_root;
		const key = seedSession(root, "s1", "2026-12-01T01:00:00.000Z");
		const lockPath = waitLockPath(path.join(stateRoot, "checkpoints"), key);
		const lock = {
			pid: 4242,
			session_id: "s1",
			started_at: "2026-12-01T01:00:00.000Z",
			duration_ms: 1_200_000,
		};
		fs.writeFileSync(lockPath, JSON.stringify({ ...lock, session_id: "s2" }));
		const signaled: number[] = [];
		const base = {
			project_root: root,
			env,
			session_id: "s1",
			now: "2026-12-01T01:05:00.000Z",
			is_alive: () => true,
			signal: (pid: number) => signaled.push(pid),
		};
		pauseCheckpoint({ ...base, is_wait_process: () => true });
		expect(fs.existsSync(lockPath)).toBe(true);
		fs.writeFileSync(lockPath, JSON.stringify(lock));
		const result = pauseCheckpoint({ ...base, is_wait_process: () => false });
		expect(signaled).toEqual([]);
		expect(result.stopped_wait_pid).toBeNull();
		expect(result.output).toContain("That wait can wake once more");
		expect(result.output).not.toContain("No running wait timer.");
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it("does not treat a process as a wait when ps cannot read it", () => {
		expect(processIsCheckpointWait(2 ** 22 + 12_345)).toBe(false);
	});

	it("skips wait while paused, before and after the sleep", async () => {
		const { root, env } = setup("checkpoint:\n  prompt: Check now.\n");
		seedSession(root, "s1", "2026-12-01T01:00:00.000Z", { paused: true });
		const before = await waitCheckpoint({
			project_root: root,
			session_id: "s1",
			for_duration: null,
			env,
			sleep: async () => {
				throw new Error("must not sleep");
			},
		});
		expect(before.status).toBe(CheckpointWaitStatus.UserPaused);
		expect(before.output).not.toContain("Check now.");
		expect(before.output).not.toContain("To wait again");
		resumeCheckpoint({ project_root: root, env, session_id: "s1" });
		const after = await waitCheckpoint({
			project_root: root,
			session_id: "s1",
			for_duration: null,
			env,
			sleep: async () => {
				pauseCheckpoint({ project_root: root, env, session_id: "s1" });
			},
		});
		expect(after).toMatchObject({
			status: CheckpointWaitStatus.UserPaused,
			output: null,
		});
	});

	it("resumes with counts reset and prints the next wait command last", () => {
		const { root, env } = setup("checkpoint:\n  prompt: Check now.\n");
		const stateRoot = resolveWorkStateRoot(root).state_root;
		const key = seedSession(root, "s1", "2026-12-01T01:00:00.000Z", {
			paused: true,
			idle_wakes: 4,
			unproductive_count: 3,
		});
		const result = resumeCheckpoint({ project_root: root, env });
		expect(result.session_id).toBe("s1");
		expect(result.output.split("\n").at(-1)).toBe(
			"To wait again, run `anamnesis checkpoint wait --session 's1'` in the background and stop.",
		);
		const state = readCheckpointSessionState(stateRoot, key);
		expect(state).toMatchObject({
			paused: false,
			idle_wakes: 0,
			unproductive_count: 0,
		});
	});

	it("prints no wait command on resume when wake_timer is off", () => {
		const { root, env } = setup(
			"checkpoint:\n  prompt: Check now.\n  wake_timer: false\n",
		);
		seedSession(root, "s1", "2026-12-01T01:00:00.000Z", { paused: true });
		const result = resumeCheckpoint({ project_root: root, env });
		expect(result.output).not.toContain("To wait again");
	});

	it("shows the session state in show", () => {
		const { root, env } = setup(
			"checkpoint:\n  prompt: Check now.\n  max_idle_wakes: 5\n",
		);
		seedSession(root, "s1", "2026-12-01T01:00:00.000Z", {
			paused: true,
			idle_wakes: 2,
			unproductive_count: 1,
			next_probe_at: "2026-12-01T01:20:00.000Z",
		});
		const result = showCheckpoint(root, env);
		expect(result.session).toEqual({
			session_id: "s1",
			paused: true,
			next_probe_at: "2026-12-01T01:20:00.000Z",
			idle_wakes: 2,
			max_idle_wakes: 5,
			unproductive_count: 1,
			max_unproductive: 3,
		});
		const text = formatCheckpointShow(result);
		expect(text).toContain("state of session s1");
		expect(text).toContain("idle wakes         2/5");
		expect(text).toContain("unproductive stops 1/3");
		expect(formatCheckpointShow(showCheckpoint(tempDir(), env))).toContain(
			"state: no session recorded yet",
		);
	});
});

describe("checkpoint wait lock", () => {
	const holder = {
		pid: 100,
		session_id: "s",
		started_at: "2026-12-01T00:00:00.000Z",
		duration_ms: 60_000,
	};

	it("treats a dead pid or a lock older than twice the duration as stale", () => {
		expect(waitLockIsStale(holder, START + 1_000, () => true)).toBe(false);
		expect(waitLockIsStale(holder, START + 1_000, () => false)).toBe(true);
		expect(waitLockIsStale(holder, START + 120_001, () => true)).toBe(true);
	});

	it("keeps a fresh lock that it cannot read and leaves no temp file", () => {
		const dir = tempDir();
		const lockPath = path.join(dir, "wait.lock");
		fs.writeFileSync(lockPath, "");
		const mine = { ...holder, pid: 200 };
		expect(acquireWaitLock(lockPath, mine, Date.now(), () => true)).toEqual({
			holder: null,
		});
		expect(fs.readFileSync(lockPath, "utf8")).toBe("");
		expect(fs.readdirSync(dir)).toEqual(["wait.lock"]);
	});

	it("replaces a stale lock", () => {
		const lockPath = path.join(tempDir(), "wait.lock");
		fs.writeFileSync(lockPath, JSON.stringify(holder));
		const mine = {
			...holder,
			pid: 200,
			started_at: "2026-12-01T01:00:00.000Z",
		};
		expect(
			acquireWaitLock(lockPath, mine, START + 3_600_000, () => false),
		).toBeNull();
		expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid).toBe(200);
	});
});
