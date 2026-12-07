import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import {
	CheckpointScope,
	outsideCheckpointStateRoot,
	resolveCheckpointLocation,
} from "../core/checkpoint_location.js";
import {
	checkpointSessionKey,
	checkpointStateDir,
	ensureCheckpointStateDir,
} from "../core/checkpoint_state.js";
import { stopLockPath } from "../core/checkpoint_stop_lock.js";
import {
	CheckpointBatchStatus,
	CheckpointStopDecision,
	CheckpointStopReason,
	handleCheckpointPostToolBatch,
	handleCheckpointStop,
} from "./checkpoint_hook.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

const STOP_ON = {
	interval: "PT20M",
	prompt: "Check now.",
	stop_continue: true,
};

function tempDir(prefix: string): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	roots.push(dir);
	return dir;
}

function userHome(checkpoint: Record<string, unknown>): {
	home: string;
	env: NodeJS.ProcessEnv;
} {
	const home = tempDir("anamnesis-cp-outside-home-");
	const anamnesis = path.join(home, ".anamnesis");
	fs.mkdirSync(anamnesis);
	fs.writeFileSync(
		path.join(anamnesis, "settings.yaml"),
		YAML.stringify({ checkpoint }),
	);
	return { home, env: { ANAMNESIS_HOME: anamnesis } };
}

function stopAt(
	root: string,
	env: NodeJS.ProcessEnv,
	promptId: string,
	now: string,
	sessionId = "session-1",
): ReturnType<typeof handleCheckpointStop> {
	return handleCheckpointStop({
		project_root: root,
		client: "claude-code",
		payload: {
			session_id: sessionId,
			prompt_id: promptId,
			stop_hook_active: false,
			ends_with_question: false,
		},
		now,
		env,
	});
}

describe("checkpoint state outside a project", () => {
	it("keeps a plain folder's state under ANAMNESIS_HOME/sessions", () => {
		const { env } = userHome(STOP_ON);
		const folder = tempDir("anamnesis-cp-plain-");
		const location = resolveCheckpointLocation(folder, undefined, env);
		expect(location.scope).toBe(CheckpointScope.Outside);
		expect(location.work).toBeNull();
		expect(location.state_root).toBe(outsideCheckpointStateRoot(folder, env));
		expect(
			location.state_root.startsWith(
				path.join(env.ANAMNESIS_HOME ?? "", "sessions"),
			),
		).toBe(true);
	});

	it("keeps a folder with an Agentfile or .anamnesis inside the project", () => {
		const { env } = userHome(STOP_ON);
		const folder = tempDir("anamnesis-cp-agentfile-");
		fs.writeFileSync(path.join(folder, "Agentfile"), "version: 2\n");
		expect(resolveCheckpointLocation(folder, undefined, env).state_root).toBe(
			path.join(folder, ".anamnesis"),
		);
	});

	it("keeps a Git repository's state in the repository", () => {
		const { env } = userHome(STOP_ON);
		const repo = tempDir("anamnesis-cp-git-");
		execFileSync("git", ["init", "-q", repo]);
		const location = resolveCheckpointLocation(repo, undefined, env);
		expect(location.scope).toBe(CheckpointScope.Project);
		expect(location.git_progress).toBe(true);
		expect(location.state_root).toBe(path.join(repo, ".anamnesis"));
	});

	it("creates no .anamnesis in a plain folder and holds its Stop only once", () => {
		const { env } = userHome(STOP_ON);
		const folder = tempDir("anamnesis-cp-plain-");
		const batch = handleCheckpointPostToolBatch({
			project_root: folder,
			client: "claude-code",
			payload: { session_id: "session-1", prompt_id: "p0", events: [] },
			now: "2026-12-01T00:00:00.000Z",
			env,
		});
		expect(batch.checkpoint).toBe(CheckpointBatchStatus.NotDue);
		const first = stopAt(folder, env, "p1", "2026-12-01T00:30:00.000Z");
		expect(first.decision).toBe(CheckpointStopDecision.Block);
		const reasons = [2, 3, 4, 5, 6].map(
			(turn) =>
				stopAt(
					folder,
					env,
					`p${turn}`,
					new Date(
						Date.parse("2026-12-01T00:30:00.000Z") + turn * 3_600_000,
					).toISOString(),
				).reason,
		);
		expect(reasons).toEqual(Array(5).fill(CheckpointStopReason.UntrackedLimit));
		expect(fs.readdirSync(folder)).toEqual([]);
		expect(
			fs.existsSync(
				checkpointStateDir(outsideCheckpointStateRoot(folder, env)),
			),
		).toBe(true);
	});

	it("does not mix the home folder state with the user settings folders", () => {
		const { home, env } = userHome(STOP_ON);
		expect(resolveCheckpointLocation(home, undefined, env).scope).toBe(
			CheckpointScope.Outside,
		);
		expect(stopAt(home, env, "p1", "2026-12-01T00:30:00.000Z").decision).toBe(
			CheckpointStopDecision.Block,
		);
		expect(fs.readdirSync(home)).toEqual([".anamnesis"]);
		expect(fs.readdirSync(path.join(home, ".anamnesis")).sort()).toEqual([
			"sessions",
			"settings.yaml",
		]);
	});
});

describe("checkpoint Stop lock", () => {
	it("allows the second of two parallel stops in one session", () => {
		const { env } = userHome(STOP_ON);
		const folder = tempDir("anamnesis-cp-lock-");
		const key = checkpointSessionKey("claude", "session-1");
		const lock = stopLockPath(
			ensureCheckpointStateDir(outsideCheckpointStateRoot(folder, env)),
			key,
		);
		fs.writeFileSync(lock, "4242\n");
		const parallel = stopAt(folder, env, "p1", "2026-12-01T00:30:00.000Z");
		expect(parallel.reason).toBe(CheckpointStopReason.StopInProgress);
		fs.rmSync(lock);
		const results = [
			stopAt(folder, env, "p1", "2026-12-01T00:30:00.000Z"),
			stopAt(folder, env, "p1", "2026-12-01T00:30:00.000Z"),
		];
		expect(
			results.filter((r) => r.decision === CheckpointStopDecision.Block),
		).toHaveLength(1);
		expect(results[1]?.reason).toBe(
			CheckpointStopReason.AlreadyBlockedThisTurn,
		);
		expect(fs.existsSync(lock)).toBe(false);
	});

	it("replaces a stop lock older than one minute", () => {
		const { env } = userHome(STOP_ON);
		const folder = tempDir("anamnesis-cp-lock-");
		const lock = stopLockPath(
			ensureCheckpointStateDir(outsideCheckpointStateRoot(folder, env)),
			checkpointSessionKey("claude", "session-1"),
		);
		fs.writeFileSync(lock, "4242\n");
		const old = new Date(Date.now() - 120_000);
		fs.utimesSync(lock, old, old);
		expect(stopAt(folder, env, "p1", "2026-12-01T00:30:00.000Z").decision).toBe(
			CheckpointStopDecision.Block,
		);
	});
});

describe("ANAMNESIS_CHECKPOINT=off", () => {
	it("turns the checkpoint off for Stop and PostToolBatch", () => {
		const { env } = userHome(STOP_ON);
		const off = { ...env, ANAMNESIS_CHECKPOINT: "off" };
		const folder = tempDir("anamnesis-cp-off-");
		expect(stopAt(folder, off, "p1", "2026-12-01T00:30:00.000Z").reason).toBe(
			CheckpointStopReason.Disabled,
		);
		expect(
			handleCheckpointPostToolBatch({
				project_root: folder,
				client: "claude-code",
				payload: { session_id: "session-1", prompt_id: "p0", events: [] },
				now: "2026-12-01T00:00:00.000Z",
				env: off,
			}).checkpoint,
		).toBe(CheckpointBatchStatus.Disabled);
	});
});
