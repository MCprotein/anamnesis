import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkpointProgressFingerprint } from "../core/checkpoint_progress.js";
import {
	checkpointSessionKey,
	idleWakesPaused,
	newCheckpointSessionState,
	readCheckpointSessionState,
	recordWake,
	writeCheckpointSessionState,
} from "../core/checkpoint_state.js";
import {
	acquireWaitLock,
	waitLockIsStale,
} from "../core/checkpoint_wait_lock.js";
import { resolveWorkStateRoot } from "../core/work_storage.js";
import {
	CheckpointWaitStatus,
	formatCheckpointShow,
	showCheckpoint,
	waitCheckpoint,
} from "./checkpoint.js";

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

	it("sleeps for the interval, prints the prompt, and releases the lock", async () => {
		const { root, env } = setup(
			"checkpoint:\n  interval: PT20M\n  prompt: Check now.\n",
		);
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
				"anamnesis checkpoint (wake timer, PT20M): run this check now, then continue or wait again.",
				"Re-check the current state with tools. Do not repeat your previous answer.",
				"Check now.",
				"To wait again, run `anamnesis checkpoint wait --session 'session-1'` in the background and stop.",
			].join("\n"),
		);
		expect(fs.existsSync(result.lock_path ?? "")).toBe(false);
		const state = readCheckpointSessionState(
			resolveWorkStateRoot(root).state_root,
			checkpointSessionKey("claude", "session-1"),
		);
		expect(state?.last_checkpoint_at).toBe("2026-12-01T00:00:00.000Z");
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
		const progress = checkpointProgressFingerprint({
			project_root: root,
			ledger_head: null,
		});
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
		expect(second.output).toContain("Check now.");
		expect(second.output).not.toContain("To wait again");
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
		expect(
			recordWake(base, { ...input, progress: "a", start_progress: "a" }).idle_wakes,
		).toBe(6);
		const moved = recordWake(base, { ...input, progress: "b", start_progress: "b" });
		expect(moved.idle_wakes).toBe(0);
		expect(idleWakesPaused(moved, "b", 1)).toBe(false);
		expect(
			recordWake(newCheckpointSessionState(input.now), {
				...input,
				progress: "x",
				start_progress: "x",
			}).idle_wakes,
		).toBe(1);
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
			progress_at_checkpoint: checkpointProgressFingerprint({
				project_root: root,
				ledger_head: null,
			}),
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
