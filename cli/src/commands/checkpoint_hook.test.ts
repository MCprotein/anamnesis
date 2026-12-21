import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import {
	briefingPendingPath,
	checkpointSessionKey,
	ensureCheckpointStateDir,
	readCheckpointSessionState,
	writeCheckpointSessionState,
} from "../core/checkpoint_state.js";
import { claudeProjectSlug } from "../core/checkpoint_transcript_locate.js";
import { waitLockPath } from "../core/checkpoint_wait_lock.js";
import { CodexStdioAppServerTransport } from "../core/codex_hook_trust.js";
import { nightPath, projectAutopilot, readNight } from "../core/night_state.js";
import { newWorkCursor, writeWorkCursorAtomic } from "../core/work_cursor.js";
import { resolveWorkStateRoot } from "../core/work_storage.js";
import { runAutopilot } from "../dispatch/autopilot.js";
import {
	CheckpointWaitStatus,
	pauseCheckpoint,
	resumeCheckpoint,
	waitCheckpoint,
} from "./checkpoint.js";
import {
	CHECKPOINT_EVIDENCE_LINE,
	CHECKPOINT_ITEMS_LINE,
	CHECKPOINT_ONLY_BATCH_FIELD,
	CHECKPOINT_RECHECK_LINE,
	CHECKPOINT_REPORT_TOOLS_LINE,
	CHECKPOINT_SCOPE_LINE,
	CHECKPOINT_TOOL_TRACKING_FIELD,
	CheckpointBatchStatus,
	CheckpointStopDecision,
	CheckpointStopReason,
	handleCheckpointPostToolBatch,
	handleCheckpointStop,
} from "./checkpoint_hook.js";
import {
	armNight,
	decideStop,
	handleNight,
	queueRecovery,
	recoveryIntent,
	recoveryObserver,
	runNightHook,
} from "./checkpoint_night.js";
import {
	CHECKPOINT_LOCATED_LINE,
	CHECKPOINT_NO_END_RECORD_LINE,
	CHECKPOINT_STATS_HEADER,
	CHECKPOINT_TRANSCRIPT_PATH_FIELD,
} from "./checkpoint_stats_block.js";
import {
	closeWork,
	createWork,
	transitionWork,
	type WorkMutationInput,
} from "./work.js";
import { deriveWorkHookCursorId } from "./work_hook.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function tempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

function fixture(checkpoint: Record<string, unknown> | null): {
	root: string;
	env: NodeJS.ProcessEnv;
} {
	const root = tempDir("anamnesis-checkpoint-hook-");
	const home = tempDir("anamnesis-checkpoint-home-");
	fs.writeFileSync(
		path.join(root, "Agentfile"),
		YAML.stringify({
			version: 2,
			project: { name: "checkpoint-hook-test" },
			tools: ["claude-code"],
			fragments: [],
			settings: { work_policy: { reconciliation: { preset: "off" } } },
		}),
	);
	if (checkpoint) {
		fs.writeFileSync(
			path.join(home, "settings.yaml"),
			YAML.stringify({ checkpoint }),
		);
	}
	return {
		root,
		env: {
			ANAMNESIS_HOME: home,
			CLAUDE_CONFIG_DIR: path.join(home, "claude-config"),
		},
	};
}

function mutation(
	root: string,
	overrides: Partial<WorkMutationInput> = {},
): WorkMutationInput {
	return {
		project_root: root,
		work_id: "wu_checkpoint",
		event_id: "evt_create",
		occurred_at: "2026-12-01T00:00:00.000Z",
		draft: Buffer.from(
			YAML.stringify({
				work: { title: "Checkpoint Work", completion_contract: "Verify it" },
				boundary: {
					state: "accepted",
					classification: "new_unit",
					reason_codes: ["same_deliverable"],
					confidence: "high",
				},
				requirements: [
					{
						id: "req_a",
						summary: "Finish the checkpoint fixture",
						source_event_ids: ["src_create"],
					},
				],
				open_conflicts: [],
			}),
		),
		source_stdin: {
			event_id: "src_create",
			captured_at: "2026-12-01T00:00:00.000Z",
			client: "claude-code",
			content_type: "text/plain; charset=utf-8",
			fidelity: "native_exact" as const,
			allocation_status: "allocated",
			body: Buffer.from("fixture source"),
		},
		...overrides,
	} as WorkMutationInput;
}

function linkWork(
	root: string,
	sessionId: string,
	client: "claude-code" | "codex" = "claude-code",
): string | null {
	const created = createWork(mutation(root));
	const state = resolveWorkStateRoot(root);
	writeWorkCursorAtomic(
		state.state_root,
		newWorkCursor({
			cursor_id: deriveWorkHookCursorId(client, sessionId),
			client_session_ref: sessionId,
			worktree_fingerprint: state.worktree_fingerprint,
			updated_at: "2026-12-01T00:00:00.000Z",
			truth: {
				work_id: created.projection.work_id,
				revision: created.projection.contract_revision,
				last_event_id: created.projection.last_event_id,
				projection_hash: created.projection.projection_hash,
			},
		}),
		{ expectedCursorRevision: null },
	);
	return created.projection.ledger_head;
}

function batch(
	root: string,
	env: NodeJS.ProcessEnv,
	now: string,
	sessionId = "session-1",
	extra: Record<string, unknown> = {},
) {
	return handleCheckpointPostToolBatch({
		project_root: root,
		client: "claude-code",
		payload: {
			session_id: sessionId,
			prompt_id: "prompt-1",
			events: [],
			...extra,
		},
		now,
		env,
	});
}

function holdWaitLock(root: string, sessionId = "session-1"): void {
	const stateRoot = resolveWorkStateRoot(root).state_root;
	fs.writeFileSync(
		waitLockPath(
			ensureCheckpointStateDir(stateRoot),
			checkpointSessionKey("claude", sessionId),
		),
		JSON.stringify({
			pid: process.pid,
			session_id: sessionId,
			started_at: "2026-12-01T01:00:00.000Z",
			duration_ms: 20 * 60_000,
		}),
	);
}

function stop(
	root: string,
	env: NodeJS.ProcessEnv,
	payload: Record<string, unknown> = {},
	now = "2026-12-01T01:00:00.000Z",
) {
	return handleCheckpointStop({
		project_root: root,
		client: "claude-code",
		payload: {
			session_id: "session-1",
			prompt_id: "prompt-1",
			stop_hook_active: false,
			ends_with_question: false,
			...payload,
		},
		now,
		env,
	});
}

describe("checkpoint PostToolBatch", () => {
	it("stays silent and records a later probe time while checkpoint is off", () => {
		const { root, env } = fixture(null);
		const result = batch(root, env, "2026-12-01T00:00:00.000Z");
		expect(result.checkpoint).toBe(CheckpointBatchStatus.Disabled);
		expect(result.context).toBeNull();
		const state = readCheckpointSessionState(
			resolveWorkStateRoot(root).state_root,
			checkpointSessionKey("claude", "session-1"),
		);
		expect(state?.next_probe_at).toBe("2026-12-01T00:05:00.000Z");
	});

	it("injects the configured prompt once per interval without a Work", () => {
		const { root, env } = fixture({
			interval: "PT20M",
			prompt: "Check the rules.\nReport the status.",
		});
		expect(batch(root, env, "2026-12-01T00:00:00.000Z").checkpoint).toBe(
			CheckpointBatchStatus.NotDue,
		);
		expect(batch(root, env, "2026-12-01T00:19:59.000Z").checkpoint).toBe(
			CheckpointBatchStatus.NotDue,
		);
		const due = batch(root, env, "2026-12-01T00:20:00.000Z");
		expect(due.checkpoint).toBe(CheckpointBatchStatus.Injected);
		expect(due.context).toBe(
			[
				"anamnesis checkpoint (every PT20M): the user set this check. Run it now and report the result to the user.",
				"Re-check the current state with tools. Base every answer on what you find now, not on an earlier answer.",
				"Check the rules.",
				"Report the status.",
				CHECKPOINT_STATS_HEADER,
				"- Teammates, subagents, TaskStop results: not checked (no transcript path, and no transcript found for this session id).",
				"- Cache hit rate: not checked (no transcript path, and no transcript found for this session id).",
				"- To count them now, run `anamnesis checkpoint stats --session session-1`.",
				CHECKPOINT_ITEMS_LINE,
				CHECKPOINT_EVIDENCE_LINE,
				"Write the report as visible text to the user before you continue the task. Start it with a line that begins with [checkpoint]. Keep that tag as it is and write the rest in the user's language.",
				CHECKPOINT_SCOPE_LINE,
				"Then continue the current task. Do not stop only because of this check.",
				"When this turn ends, start your final reply with one [checkpoint] status line. This line does not replace the report.",
			].join("\n"),
		);
		expect(CHECKPOINT_ITEMS_LINE).toBe(
			"Answer each item of the check separately: what you found and what you did. Do not skip or merge an item because nothing changed.",
		);
		expect(CHECKPOINT_EVIDENCE_LINE).toBe(
			"For each claim, write the tool you ran in this check and its result (a count or an ID). If you did not check it with a tool in this check, write that it is not checked. Fix a violation first, then report what you fixed.",
		);
		expect(CHECKPOINT_SCOPE_LINE).toBe(
			"The user set this check. It is not a notification, so a rule to answer notifications in one line does not apply to this report.",
		);
		expect(due.context).not.toContain("in one sentence");
		expect(due.context).not.toContain("Do not repeat your previous answer");
		expect(batch(root, env, "2026-12-01T00:21:00.000Z").context).toBeNull();
		expect(batch(root, env, "2026-12-01T00:40:00.000Z").checkpoint).toBe(
			CheckpointBatchStatus.Injected,
		);
	});

	it("keeps sessions apart and stores only the prompt hash", () => {
		const { root, env } = fixture({
			interval: "PT1M",
			prompt: "PRIVATE-PROMPT",
		});
		batch(root, env, "2026-12-01T00:00:00.000Z", "session-a");
		batch(root, env, "2026-12-01T00:01:00.000Z", "session-a");
		expect(
			batch(root, env, "2026-12-01T00:01:00.000Z", "session-b").checkpoint,
		).toBe(CheckpointBatchStatus.NotDue);
		const dir = path.join(resolveWorkStateRoot(root).state_root, "checkpoints");
		for (const name of fs.readdirSync(dir)) {
			expect(fs.readFileSync(path.join(dir, name), "utf8")).not.toContain(
				"PRIVATE-PROMPT",
			);
		}
		expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf8")).toContain(
			"*",
		);
	});

	it("records the raw session id and injects nothing while paused", () => {
		const { root, env } = fixture({ interval: "PT1M", prompt: "Check now." });
		batch(root, env, "2026-12-01T00:00:00.000Z");
		const stateRoot = resolveWorkStateRoot(root).state_root;
		const key = checkpointSessionKey("claude", "session-1");
		expect(readCheckpointSessionState(stateRoot, key)?.session_id).toBe(
			"session-1",
		);
		pauseCheckpoint({ project_root: root, env });
		const paused = batch(root, env, "2026-12-01T00:05:00.000Z");
		expect(paused.checkpoint).toBe(CheckpointBatchStatus.Paused);
		expect(paused.context).toBeNull();
		resumeCheckpoint({ project_root: root, env });
		expect(batch(root, env, "2026-12-01T00:20:00.000Z").checkpoint).toBe(
			CheckpointBatchStatus.Injected,
		);
	});

	it("fails open on a payload without a session", () => {
		const { root, env } = fixture({ prompt: "x" });
		const result = handleCheckpointPostToolBatch({
			project_root: root,
			client: "claude-code",
			payload: { events: [] },
			env,
		});
		expect(result.checkpoint).toBe(CheckpointBatchStatus.Unavailable);
		expect(result.context).toBeNull();
	});

	it("adds the hook-counted agent and cache block from the session transcript", () => {
		const { root, env } = fixture({ interval: "PT20M", prompt: "Check." });
		const transcript = writeTranscript(root, "session-1");
		batch(root, env, "2026-12-01T00:00:00.000Z");
		const due = batch(root, env, "2026-12-01T00:20:00.000Z", "session-1", {
			[CHECKPOINT_TRANSCRIPT_PATH_FIELD]: transcript,
		});
		expect(due.checkpoint).toBe(CheckpointBatchStatus.Injected);
		const lines = due.context?.split("\n") ?? [];
		const header = lines.indexOf(CHECKPOINT_STATS_HEADER);
		expect(header).toBe(lines.indexOf("Check.") + 1);
		expect(lines.slice(header + 1, header + 5)).toEqual([
			`- Teammates started: 2. Ended (TaskStop or shutdown notice): 1. No end record: 1: worker-b. ${CHECKPOINT_NO_END_RECORD_LINE}`,
			"- Background subagents started: 0. Finished: 0.",
			"- TaskStop results: stopped 1, no task found 0, not running 0, other errors 0.",
			"- Cache hit rate (lead only): since last check (first check, whole session) 75.0%, whole session 75.0%.",
		]);
		expect(due.context).not.toContain("PRIVATE");
	});

	it("finds the transcript by session id when an older wrapper sends no path", () => {
		const { root, env } = fixture({ interval: "PT20M", prompt: "Check." });
		const projectDir = path.join(
			env.CLAUDE_CONFIG_DIR ?? "",
			"projects",
			claudeProjectSlug(path.resolve(root)),
		);
		fs.mkdirSync(projectDir, { recursive: true });
		const source = writeTranscript(root, "session-1");
		fs.renameSync(source, path.join(projectDir, "session-1.jsonl"));
		batch(root, env, "2026-12-01T00:00:00.000Z");
		const due = batch(root, env, "2026-12-01T00:20:00.000Z");
		expect(due.checkpoint).toBe(CheckpointBatchStatus.Injected);
		expect(due.context).toContain(
			"- Cache hit rate (lead only): since last check (first check, whole session) 75.0%, whole session 75.0%.",
		);
		expect(due.context).toContain(CHECKPOINT_LOCATED_LINE);
		expect(due.context).not.toContain("Cache hit rate: not checked");
	});

	it("does not look for a transcript by session id for Codex", () => {
		const { root, env } = fixture({ interval: "PT20M", prompt: "Check." });
		const projectDir = path.join(
			env.CLAUDE_CONFIG_DIR ?? "",
			"projects",
			claudeProjectSlug(path.resolve(root)),
		);
		fs.mkdirSync(projectDir, { recursive: true });
		fs.renameSync(
			writeTranscript(root, "session-1"),
			path.join(projectDir, "session-1.jsonl"),
		);
		const result = handleCheckpointPostToolBatch({
			project_root: root,
			client: "codex",
			payload: { session_id: "session-1", prompt_id: "p", events: [] },
			now: "2026-12-01T00:00:00.000Z",
			env,
		});
		expect(result.checkpoint).toBe(CheckpointBatchStatus.NotDue);
		const due = handleCheckpointPostToolBatch({
			project_root: root,
			client: "codex",
			payload: { session_id: "session-1", prompt_id: "p2", events: [] },
			now: "2026-12-01T00:20:00.000Z",
			env,
		});
		expect(due.context).toContain(
			"- Cache hit rate: not checked (no transcript path).",
		);
	});

	it("keeps the checkpoint text when the transcript cannot be read", () => {
		const { root, env } = fixture({ interval: "PT20M", prompt: "Check." });
		batch(root, env, "2026-12-01T00:00:00.000Z");
		const due = batch(root, env, "2026-12-01T00:20:00.000Z", "session-1", {
			[CHECKPOINT_TRANSCRIPT_PATH_FIELD]: path.join(root, "session-1.jsonl"),
		});
		expect(due.checkpoint).toBe(CheckpointBatchStatus.Injected);
		expect(due.context).toContain("Check.");
		expect(due.context).toContain(
			"- Cache hit rate: not checked (transcript not readable).",
		);
	});
});

function writeTranscript(root: string, sessionId: string): string {
	const file = path.join(root, `${sessionId}.jsonl`);
	const lines = [
		{
			type: "assistant",
			message: {
				id: "msg_1",
				content: [
					{
						type: "tool_use",
						id: "toolu_stop",
						name: "TaskStop",
						input: { task_id: "worker-a" },
					},
				],
				usage: {
					input_tokens: 20,
					cache_read_input_tokens: 75,
					cache_creation_input_tokens: 5,
				},
			},
		},
		...["worker-a", "worker-b"].map((name) => ({
			type: "user",
			message: {
				content: [{ type: "tool_result", tool_use_id: `spawn-${name}` }],
			},
			toolUseResult: {
				status: "teammate_spawned",
				name,
				agent_id: `a${name}`,
				prompt: "PRIVATE",
			},
		})),
		{
			type: "user",
			message: {
				content: [
					{
						type: "tool_result",
						tool_use_id: "toolu_stop",
						content: "Successfully stopped task: t1 (PRIVATE)",
					},
				],
			},
			toolUseResult: {
				message: "Successfully stopped task: t1 (PRIVATE)",
				task_id: "t1",
				task_type: "in_process_teammate",
			},
		},
	];
	fs.writeFileSync(
		file,
		lines.map((line) => `${JSON.stringify(line)}\n`).join(""),
	);
	return file;
}

describe("checkpoint Stop", () => {
	const stopOn = { prompt: "Check the rules.", stop_continue: true };

	it("adds the hook-counted block to the Stop hold reason", () => {
		const { root, env } = fixture(stopOn);
		const transcript = writeTranscript(root, "session-1");
		const held = stop(root, env, {
			[CHECKPOINT_TRANSCRIPT_PATH_FIELD]: transcript,
		});
		expect(held.decision).toBe(CheckpointStopDecision.Block);
		expect(held.block_reason).toContain(CHECKPOINT_STATS_HEADER);
		expect(held.block_reason).toContain("No end record: 1: worker-b.");
		expect(held.block_reason).toContain("whole session 75.0%");
	});

	it("does not block when stop_continue is off (the default)", () => {
		const { root, env } = fixture({ prompt: "x" });
		linkWork(root, "session-1");
		expect(stop(root, env).reason).toBe(CheckpointStopReason.StopContinueOff);
	});

	it("blocks once without a linked Work", () => {
		const { root, env } = fixture(stopOn);
		const first = stop(root, env);
		expect(first.decision).toBe(CheckpointStopDecision.Block);
		expect(first.block_reason).toContain("Check the rules.");
		expect(first.block_reason).toContain(
			"Re-check the current state with tools. Base every answer on what you find now, not on an earlier answer.",
		);
		expect(first.block_reason).toContain(CHECKPOINT_ITEMS_LINE);
		expect(first.block_reason).toContain(CHECKPOINT_EVIDENCE_LINE);
		expect(first.block_reason).toContain(CHECKPOINT_SCOPE_LINE);
		expect(first.block_reason).not.toContain(
			"Do not repeat your previous answer",
		);
		holdWaitLock(root);
		expect(stop(root, env, { prompt_id: "prompt-2" }).reason).toBe(
			CheckpointStopReason.SameProgress,
		);
	});

	it("does not block or re-arm while paused", () => {
		const { root, env } = fixture(stopOn);
		expect(stop(root, env).reason).toBe(CheckpointStopReason.Blocked);
		pauseCheckpoint({ project_root: root, env, session_id: "session-1" });
		const paused = stop(root, env, { prompt_id: "prompt-2" });
		expect(paused.decision).toBe(CheckpointStopDecision.Allow);
		expect(paused.reason).toBe(CheckpointStopReason.Paused);
		fs.writeFileSync(path.join(root, "new-file.txt"), "progress");
		expect(stop(root, env, { prompt_id: "prompt-3" }).reason).toBe(
			CheckpointStopReason.Paused,
		);
		resumeCheckpoint({ project_root: root, env, session_id: "session-1" });
		expect(stop(root, env, { prompt_id: "prompt-4" }).decision).toBe(
			CheckpointStopDecision.Block,
		);
	});

	it("stops holding at max_unproductive when the fingerprint is always partial", () => {
		const { root, env } = fixture({ ...stopOn, max_unproductive: 2 });
		let round = 0;
		const partialStop = (promptId: string, now: string) =>
			handleCheckpointStop({
				project_root: root,
				client: "claude-code",
				payload: {
					session_id: "session-1",
					prompt_id: promptId,
					stop_hook_active: false,
					ends_with_question: false,
				},
				now,
				env,
				progress: () => {
					round += 1;
					return { fingerprint: `slow-${round}`, partial: true };
				},
			});
		expect(partialStop("p1", "2026-12-01T01:00:00.000Z").decision).toBe(
			CheckpointStopDecision.Block,
		);
		batch(root, env, "2026-12-01T01:20:00.000Z");
		expect(partialStop("p2", "2026-12-01T01:20:00.000Z").reason).toBe(
			CheckpointStopReason.RearmTimer,
		);
		batch(root, env, "2026-12-01T01:40:00.000Z");
		expect(partialStop("p3", "2026-12-01T01:40:00.000Z").reason).toBe(
			CheckpointStopReason.Unproductive,
		);
		expect(partialStop("p4", "2026-12-01T01:40:00.000Z").reason).toBe(
			CheckpointStopReason.Unproductive,
		);
	});

	it("does not re-arm while wakes are paused for no progress", () => {
		const { root, env } = fixture(stopOn);
		expect(stop(root, env).reason).toBe(CheckpointStopReason.Blocked);
		const stateRoot = resolveWorkStateRoot(root).state_root;
		const key = checkpointSessionKey("claude", "session-1");
		const state = readCheckpointSessionState(stateRoot, key);
		if (!state) throw new Error("missing state");
		writeCheckpointSessionState(stateRoot, key, {
			...state,
			wake_progress: state.last_block_progress,
			idle_wakes: 6,
		});
		expect(stop(root, env, { prompt_id: "prompt-2" }).reason).toBe(
			CheckpointStopReason.SameProgress,
		);
	});

	it("holds a same-progress stop to re-arm the timer until max_unproductive", () => {
		const { root, env } = fixture(stopOn);
		expect(stop(root, env).reason).toBe(CheckpointStopReason.Blocked);
		const rearm = stop(root, env, { prompt_id: "prompt-2" });
		expect(rearm.reason).toBe(CheckpointStopReason.RearmTimer);
		expect(rearm.block_reason).toBe(
			"anamnesis checkpoint (Stop): no wake timer is running. Re-check the current state with tools. Base every answer on what you find now, not on an earlier answer. If you are waiting for other work, run `anamnesis checkpoint wait --session 'session-1'` in the background and stop.",
		);
		expect(stop(root, env, { prompt_id: "prompt-3" }).reason).toBe(
			CheckpointStopReason.SameProgress,
		);
		batch(root, env, "2026-12-01T01:20:00.000Z");
		expect(
			stop(root, env, { prompt_id: "prompt-4" }, "2026-12-01T01:20:00.000Z")
				.reason,
		).toBe(CheckpointStopReason.RearmTimer);
		batch(root, env, "2026-12-01T01:40:00.000Z");
		expect(
			stop(root, env, { prompt_id: "prompt-5" }, "2026-12-01T01:40:00.000Z")
				.reason,
		).toBe(CheckpointStopReason.Unproductive);
	});

	it("does not re-arm when wake_timer is off", () => {
		const { root, env } = fixture({ ...stopOn, wake_timer: false });
		expect(stop(root, env).decision).toBe(CheckpointStopDecision.Block);
		expect(stop(root, env, { prompt_id: "prompt-2" }).reason).toBe(
			CheckpointStopReason.SameProgress,
		);
	});

	it("does not block while a project layer alone sets stop_continue", () => {
		const { root, env } = fixture({ prompt: "x" });
		fs.writeFileSync(
			path.join(root, "Agentfile"),
			YAML.stringify({
				version: 2,
				project: { name: "checkpoint-hook-test" },
				tools: ["claude-code"],
				fragments: [],
				settings: { checkpoint: { stop_continue: true } },
			}),
		);
		expect(stop(root, env).reason).toBe(CheckpointStopReason.StopContinueOff);
	});

	it("blocks once for an open Work with remaining requirements", () => {
		const { root, env } = fixture(stopOn);
		linkWork(root, "session-1");
		const first = stop(root, env);
		expect(first.decision).toBe(CheckpointStopDecision.Block);
		expect(first.block_reason).toContain("Check the rules.");
		expect(first.block_reason).toContain(
			"If you need the user's answer, leave the question and stop.",
		);
		expect(first.block_reason).toContain(
			"`anamnesis checkpoint wait --session 'session-1'`",
		);
		expect(stop(root, env).reason).toBe(
			CheckpointStopReason.AlreadyBlockedThisTurn,
		);
		holdWaitLock(root);
		expect(stop(root, env, { prompt_id: "prompt-2" }).reason).toBe(
			CheckpointStopReason.SameProgress,
		);
	});

	it("blocks again on a later turn after Work progress", () => {
		const { root, env } = fixture(stopOn);
		const head = linkWork(root, "session-1");
		expect(stop(root, env).decision).toBe(CheckpointStopDecision.Block);
		const status = transitionWork(
			mutation(root, {
				expected_head: head,
				event_id: "evt_progress",
				occurred_at: "2026-12-01T00:30:00.000Z",
				draft: Buffer.from(
					YAML.stringify({
						requirement_id: "req_a",
						status: "in_progress",
						evidence_refs: [],
					}),
				),
				source_stdin: undefined,
			}),
		);
		expect(status.projection.lifecycle).toBe("open");
		expect(
			stop(root, env, { prompt_id: "prompt-2" }, "2026-12-01T01:20:00.000Z")
				.reason,
		).toBe(CheckpointStopReason.Blocked);
	});

	function progressStop(
		root: string,
		env: NodeJS.ProcessEnv,
		promptId: string,
		now: string,
		fingerprint: string,
	) {
		return handleCheckpointStop({
			project_root: root,
			client: "claude-code",
			payload: {
				session_id: "session-1",
				prompt_id: promptId,
				stop_hook_active: false,
				ends_with_question: false,
			},
			now,
			env,
			progress: () => ({ fingerprint, partial: false }),
		});
	}

	it("runs the full Stop check once per interval while progress continues", () => {
		const { root, env } = fixture({ ...stopOn, interval: "PT20M" });
		const results = [
			progressStop(root, env, "p1", "2026-12-01T01:00:00.000Z", "f1"),
			progressStop(root, env, "p2", "2026-12-01T01:05:00.000Z", "f2"),
			progressStop(root, env, "p3", "2026-12-01T01:10:00.000Z", "f3"),
			progressStop(root, env, "p4", "2026-12-01T01:19:59.000Z", "f4"),
		];
		expect(results.map((result) => result.reason)).toEqual([
			CheckpointStopReason.Blocked,
			CheckpointStopReason.RearmTimer,
			CheckpointStopReason.WithinInterval,
			CheckpointStopReason.WithinInterval,
		]);
		expect(results[1]?.block_reason).not.toContain("Check the rules.");
		const due = progressStop(root, env, "p5", "2026-12-01T01:20:00.000Z", "f5");
		expect(due.reason).toBe(CheckpointStopReason.Blocked);
		expect(due.block_reason).toContain("Check the rules.");
	});

	it("still runs the full check after the interval when re-arm holds saw the same new progress", () => {
		const { root, env } = fixture({
			...stopOn,
			interval: "PT20M",
			max_unproductive: 1,
		});
		const reasons = [
			["p1", "2026-12-01T01:00:00.000Z", "a"],
			["p2", "2026-12-01T01:05:00.000Z", "b"],
			["p3", "2026-12-01T01:06:00.000Z", "b"],
			["p4", "2026-12-01T01:07:00.000Z", "b"],
			["p5", "2026-12-01T01:08:00.000Z", "b"],
			["p6", "2026-12-01T01:20:00.000Z", "b"],
		].map(
			([id, now, fingerprint]) =>
				progressStop(root, env, id ?? "", now ?? "", fingerprint ?? "").reason,
		);
		expect(reasons).toEqual([
			CheckpointStopReason.Blocked,
			CheckpointStopReason.RearmTimer,
			CheckpointStopReason.WithinInterval,
			CheckpointStopReason.WithinInterval,
			CheckpointStopReason.WithinInterval,
			CheckpointStopReason.Blocked,
		]);
	});

	it("reads a session state file written before last_rearm_at existed", () => {
		const { root, env } = fixture(stopOn);
		progressStop(root, env, "p1", "2026-12-01T01:00:00.000Z", "a");
		const stateRoot = resolveWorkStateRoot(root).state_root;
		const key = checkpointSessionKey("claude", "session-1");
		const file = path.join(stateRoot, "checkpoints", `session-${key}.json`);
		const { last_rearm_at: _drop, ...old } = JSON.parse(
			fs.readFileSync(file, "utf8"),
		);
		fs.writeFileSync(file, JSON.stringify(old));
		expect(readCheckpointSessionState(stateRoot, key)?.last_rearm_at).toBe(
			null,
		);
	});

	it("holds at most one full check and one re-arm per interval while progress continues without a wait", () => {
		const { root, env } = fixture({ ...stopOn, interval: "PT20M" });
		const start = Date.parse("2026-12-01T01:00:00.000Z");
		const reasons: string[] = [];
		for (let minute = 0; minute < 60; minute += 1) {
			reasons.push(
				progressStop(
					root,
					env,
					`p${minute}`,
					new Date(start + minute * 60_000).toISOString(),
					`f${minute}`,
				).reason,
			);
		}
		const count = (reason: string): number =>
			reasons.filter((item) => item === reason).length;
		expect(count(CheckpointStopReason.Blocked)).toBe(3);
		expect(count(CheckpointStopReason.RearmTimer)).toBe(3);
		expect(count(CheckpointStopReason.WithinInterval)).toBe(54);
	});

	it("allows a progressed stop within the interval while a wait timer runs", () => {
		const { root, env } = fixture({ ...stopOn, interval: "PT20M" });
		progressStop(root, env, "p1", "2026-12-01T01:00:00.000Z", "f1");
		holdWaitLock(root);
		const result = progressStop(
			root,
			env,
			"p2",
			"2026-12-01T01:05:00.000Z",
			"f2",
		);
		expect(result.decision).toBe(CheckpointStopDecision.Allow);
		expect(result.reason).toBe(CheckpointStopReason.WithinInterval);
	});

	function wakeAt(
		root: string,
		env: NodeJS.ProcessEnv,
		at: string,
		fingerprint: string,
		forDuration: string | null = null,
	) {
		return waitCheckpoint({
			project_root: root,
			session_id: "session-1",
			for_duration: forDuration,
			env,
			sleep: async () => {},
			clock: () => Date.parse(at),
			progress: () => ({ fingerprint, partial: false }),
		});
	}

	it("runs the full check on a stop after a wait wake when no tool batch delivered the check text", async () => {
		const { root, env } = fixture({ ...stopOn, interval: "PT20M" });
		progressStop(root, env, "p1", "2026-12-01T01:00:00.000Z", "f1");
		const before = sessionState(root);
		const woke = await wakeAt(
			root,
			env,
			"2026-12-01T01:05:00.000Z",
			"f1",
			"PT5M",
		);
		expect(woke.status).toBe(CheckpointWaitStatus.Woke);
		expect(woke.output).not.toContain("Check the rules.");
		const after = progressStop(
			root,
			env,
			"p2",
			"2026-12-01T01:06:00.000Z",
			"f1",
		);
		expect(after.reason).toBe(CheckpointStopReason.Blocked);
		expect(after.block_reason).toContain("Check the rules.");
		const state = sessionState(root);
		expect(state?.unproductive_count).toBe(
			(before?.unproductive_count ?? 0) + 1,
		);
		expect(state?.wake_due_at).toBeNull();
		expect(state?.last_checkpoint_at).toBe("2026-12-01T01:06:00.000Z");
		expect(
			progressStop(root, env, "p3", "2026-12-01T01:07:00.000Z", "f2").reason,
		).not.toBe(CheckpointStopReason.Blocked);
	});

	it("does not count the stop after a wake with new progress toward max_unproductive", async () => {
		const { root, env } = fixture({ ...stopOn, interval: "PT20M" });
		progressStop(root, env, "p1", "2026-12-01T01:00:00.000Z", "f1");
		const before = sessionState(root)?.unproductive_count;
		await wakeAt(root, env, "2026-12-01T01:05:00.000Z", "f2", "PT5M");
		expect(
			progressStop(root, env, "p2", "2026-12-01T01:06:00.000Z", "f2").reason,
		).toBe(CheckpointStopReason.Blocked);
		expect(sessionState(root)?.unproductive_count).toBe(before);
	});

	it("delivers the check once after an idle-paused wake without a count toward max_unproductive", async () => {
		const { root, env } = fixture({
			...stopOn,
			interval: "PT20M",
			max_idle_wakes: 1,
		});
		progressStop(root, env, "p1", "2026-12-01T01:00:00.000Z", "f1");
		const before = sessionState(root)?.unproductive_count;
		const woke = await wakeAt(
			root,
			env,
			"2026-12-01T01:05:00.000Z",
			"f1",
			"PT5M",
		);
		expect(woke.status).toBe(CheckpointWaitStatus.WokeIdlePaused);
		const held = progressStop(
			root,
			env,
			"p2",
			"2026-12-01T01:06:00.000Z",
			"f1",
		);
		expect(held.reason).toBe(CheckpointStopReason.Blocked);
		expect(held.block_reason).toContain("Check the rules.");
		expect(sessionState(root)?.unproductive_count).toBe(before);
		expect(sessionState(root)?.wake_due_at).toBeNull();
	});

	it("injects on a batch that only re-runs the wait and holds the report without later evidence", async () => {
		const flagged = {
			[CHECKPOINT_TOOL_TRACKING_FIELD]: true,
			[CHECKPOINT_ONLY_BATCH_FIELD]: true,
		};
		const { root, env } = fixture({ ...stopOn, interval: "PT20M" });
		batch(root, env, "2026-12-01T00:00:00.000Z", "session-1", {
			[CHECKPOINT_TOOL_TRACKING_FIELD]: true,
		});
		await wakeAt(root, env, "2026-12-01T00:05:00.000Z", "f1", "PT5M");
		expect(
			batch(root, env, "2026-12-01T00:05:30.000Z", "session-1", flagged)
				.checkpoint,
		).toBe(CheckpointBatchStatus.Injected);
		expect(pendingToolMark(root)).toBe(false);
		batch(root, env, "2026-12-01T00:06:00.000Z", "session-1", flagged);
		expect(pendingToolMark(root)).toBe(false);
		expect(
			stop(root, env, { briefing_present: true }, "2026-12-01T00:07:00.000Z")
				.reason,
		).toBe(CheckpointStopReason.EvidenceMissing);
	});

	it("injects the check text on the next tool batch after a wait wake, then does not run a second full check on Stop", async () => {
		const { root, env } = fixture({ ...stopOn, interval: "PT20M" });
		progressStop(root, env, "p1", "2026-12-01T01:00:00.000Z", "f1");
		await wakeAt(root, env, "2026-12-01T01:05:00.000Z", "f2", "PT5M");
		const injected = batch(root, env, "2026-12-01T01:05:30.000Z");
		expect(injected.checkpoint).toBe(CheckpointBatchStatus.Injected);
		expect(injected.context).toContain("Check the rules.");
		expect(sessionState(root)?.wake_due_at).toBeNull();
		expect(batch(root, env, "2026-12-01T01:05:40.000Z").checkpoint).toBe(
			CheckpointBatchStatus.NotDue,
		);
		const after = progressStop(
			root,
			env,
			"p2",
			"2026-12-01T01:06:00.000Z",
			"f2",
		);
		expect(after.reason).not.toBe(CheckpointStopReason.Blocked);
		expect(after.block_reason ?? "").not.toContain("Check the rules.");
		expect(
			progressStop(root, env, "p3", "2026-12-01T01:26:00.000Z", "f3").reason,
		).toBe(CheckpointStopReason.Blocked);
	});

	it("does not count a checkpoint-only tool batch after a wake injection as evidence", async () => {
		const tracked = { [CHECKPOINT_TOOL_TRACKING_FIELD]: true };
		const { root, env } = fixture({ ...stopOn, interval: "PT20M" });
		batch(root, env, "2026-12-01T00:00:00.000Z", "session-1", tracked);
		await wakeAt(root, env, "2026-12-01T00:05:00.000Z", "f1", "PT5M");
		expect(
			batch(root, env, "2026-12-01T00:05:30.000Z", "session-1", tracked)
				.checkpoint,
		).toBe(CheckpointBatchStatus.Injected);
		batch(root, env, "2026-12-01T00:06:00.000Z", "session-1", {
			...tracked,
			[CHECKPOINT_ONLY_BATCH_FIELD]: true,
		});
		const held = stop(
			root,
			env,
			{ briefing_present: true },
			"2026-12-01T00:07:00.000Z",
		);
		expect(held.reason).toBe(CheckpointStopReason.EvidenceMissing);

		const other = fixture({ ...stopOn, interval: "PT20M" });
		batch(
			other.root,
			other.env,
			"2026-12-01T00:00:00.000Z",
			"session-1",
			tracked,
		);
		await wakeAt(
			other.root,
			other.env,
			"2026-12-01T00:05:00.000Z",
			"f1",
			"PT5M",
		);
		batch(
			other.root,
			other.env,
			"2026-12-01T00:05:30.000Z",
			"session-1",
			tracked,
		);
		batch(
			other.root,
			other.env,
			"2026-12-01T00:06:00.000Z",
			"session-1",
			tracked,
		);
		expect(
			stop(
				other.root,
				other.env,
				{ briefing_present: true },
				"2026-12-01T00:07:00.000Z",
			).reason,
		).not.toBe(CheckpointStopReason.EvidenceMissing);
	});

	it("omits the wake timer line when wake_timer is false", () => {
		const { root, env } = fixture({ ...stopOn, wake_timer: false });
		linkWork(root, "session-1");
		expect(stop(root, env).block_reason).not.toContain("checkpoint wait");
	});

	it("never blocks a continued stop or a question", () => {
		const { root, env } = fixture(stopOn);
		linkWork(root, "session-1");
		expect(stop(root, env, { stop_hook_active: true }).reason).toBe(
			CheckpointStopReason.StopHookActive,
		);
		expect(stop(root, env, { ends_with_question: true }).reason).toBe(
			CheckpointStopReason.EndsWithQuestion,
		);
	});

	it("does not block when the linked Work is closed", () => {
		const { root, env } = fixture(stopOn);
		const head = linkWork(root, "session-1");
		const verified = transitionWork(
			mutation(root, {
				expected_head: head,
				event_id: "evt_verify",
				occurred_at: "2026-12-01T00:30:00.000Z",
				draft: Buffer.from(
					YAML.stringify({
						requirement_id: "req_a",
						status: "verified",
						evidence_refs: ["test:checkpoint"],
					}),
				),
				source_stdin: undefined,
			}),
		);
		expect(stop(root, env).decision).toBe(CheckpointStopDecision.Block);
		closeWork({
			project_root: root,
			work_id: "wu_checkpoint",
			event_id: "evt_close",
			occurred_at: "2026-12-01T00:40:00.000Z",
			expected_head: verified.projection.ledger_head,
			expected_contract_revision: verified.projection.contract_revision,
			expected_contract_hash: verified.projection.contract_hash ?? "",
			draft: Buffer.from(
				YAML.stringify({
					lifecycle: "completed",
					authority: {
						kind: "delegated_objective_completion",
						source_event_id: "src_create",
						authority_ref: "user-request:complete-objective",
					},
					evidence_refs: ["test:checkpoint-close"],
				}),
			),
		});
		expect(stop(root, env, { prompt_id: "prompt-2" }).reason).toBe(
			CheckpointStopReason.WorkNotOpen,
		);
		return waitCheckpoint({
			project_root: root,
			session_id: "session-1",
			for_duration: null,
			env,
			sleep: async () => {},
		}).then((woke) => {
			expect(woke.status).toBe(CheckpointWaitStatus.WokeWorkWaiting);
			expect(woke.output).not.toContain("To wait again");
			expect(woke.output?.split("\n").at(-1)).toBe(
				"anamnesis checkpoint: the linked Work is closed or waits for the user; no next timer.",
			);
		});
	});

	function injectInTurn(root: string, env: NodeJS.ProcessEnv): void {
		batch(root, env, "2026-12-01T00:00:00.000Z");
		expect(batch(root, env, "2026-12-01T00:20:00.000Z").checkpoint).toBe(
			CheckpointBatchStatus.Injected,
		);
	}

	function sessionKey(): string {
		return checkpointSessionKey("claude", "session-1");
	}

	function pendingExists(root: string): boolean {
		return fs.existsSync(
			briefingPendingPath(resolveWorkStateRoot(root).state_root, sessionKey()),
		);
	}

	function sessionState(root: string) {
		return readCheckpointSessionState(
			resolveWorkStateRoot(root).state_root,
			sessionKey(),
		);
	}

	const afterInjection = "2026-12-01T00:25:00.000Z";

	it("holds the stop once when the final reply of the injected turn has no report", () => {
		const { root, env } = fixture(stopOn);
		injectInTurn(root, env);
		expect(pendingExists(root)).toBe(true);
		const held = stop(root, env, { briefing_present: false }, afterInjection);
		expect(held.decision).toBe(CheckpointStopDecision.Block);
		expect(held.reason).toBe(CheckpointStopReason.BriefingMissing);
		expect(held.block_reason).toContain(
			"Start it with a line that begins with [checkpoint].",
		);
		expect(held.block_reason).not.toContain("`[checkpoint]`");
		expect(held.block_reason).toContain("Check the rules.");
		expect(held.block_reason).toContain(CHECKPOINT_ITEMS_LINE);
		expect(held.block_reason).toContain(CHECKPOINT_SCOPE_LINE);
		expect(held.block_reason).toContain(CHECKPOINT_RECHECK_LINE);
		expect(held.block_reason).toContain(CHECKPOINT_EVIDENCE_LINE);
		expect(held.block_reason).toContain(CHECKPOINT_REPORT_TOOLS_LINE);
		expect(CHECKPOINT_REPORT_TOOLS_LINE).toBe(
			"Use tools only to re-check the items of this check. Do not start other new work for this report. If you need the user's answer, put the question at the end.",
		);
		expect(held.block_reason).not.toContain(
			"Do not start new tool work only for this report.",
		);
		expect(pendingExists(root)).toBe(false);
		expect(
			stop(root, env, { briefing_present: false }, afterInjection).reason,
		).toBe(CheckpointStopReason.AlreadyBlockedThisTurn);
		const state = sessionState(root);
		expect(state?.unproductive_count).toBe(0);
		expect(state?.last_checkpoint_at).toBe("2026-12-01T00:20:00.000Z");
		expect(state?.last_rearm_at).toBe(afterInjection);
		const next = stop(
			root,
			env,
			{ prompt_id: "prompt-2", briefing_present: false },
			"2026-12-01T00:26:00.000Z",
		);
		expect(next.decision).toBe(CheckpointStopDecision.Allow);
	});

	it("keeps last_rearm_at unchanged on a report hold when wake_timer is off", () => {
		const { root, env } = fixture({ ...stopOn, wake_timer: false });
		injectInTurn(root, env);
		const held = stop(root, env, { briefing_present: false }, afterInjection);
		expect(held.reason).toBe(CheckpointStopReason.BriefingMissing);
		expect(held.block_reason).not.toContain("checkpoint wait");
		expect(sessionState(root)?.last_rearm_at).toBeNull();
	});

	const tracked = { [CHECKPOINT_TOOL_TRACKING_FIELD]: true };

	function injectTracked(root: string, env: NodeJS.ProcessEnv): void {
		batch(root, env, "2026-12-01T00:00:00.000Z", "session-1", tracked);
		expect(
			batch(root, env, "2026-12-01T00:20:00.000Z", "session-1", tracked)
				.checkpoint,
		).toBe(CheckpointBatchStatus.Injected);
	}

	function laterBatch(
		root: string,
		env: NodeJS.ProcessEnv,
		promptId = "prompt-1",
	): void {
		expect(
			batch(root, env, "2026-12-01T00:21:00.000Z", "session-1", {
				...tracked,
				prompt_id: promptId,
			}).checkpoint,
		).toBe(CheckpointBatchStatus.NotDue);
	}

	function pendingToolMark(root: string): unknown {
		return JSON.parse(
			fs.readFileSync(
				briefingPendingPath(
					resolveWorkStateRoot(root).state_root,
					sessionKey(),
				),
				"utf8",
			),
		).tool_after_injection;
	}

	it("holds the stop once when the report has no tool call after the checkpoint text", () => {
		const { root, env } = fixture(stopOn);
		injectTracked(root, env);
		expect(pendingToolMark(root)).toBe(false);
		const held = stop(root, env, { briefing_present: true }, afterInjection);
		expect(held.decision).toBe(CheckpointStopDecision.Block);
		expect(held.reason).toBe(CheckpointStopReason.EvidenceMissing);
		expect(held.block_reason?.split("\n").slice(0, 4)).toEqual([
			"anamnesis checkpoint (Stop): you wrote the checkpoint report without any tool call after the checkpoint text.",
			"Re-check each item with tools in this check now, then write the report again as your final reply. Start it with a line that begins with [checkpoint]. Keep that tag as it is and write the rest in the user's language.",
			CHECKPOINT_RECHECK_LINE,
			CHECKPOINT_EVIDENCE_LINE,
		]);
		expect(held.block_reason).toContain("Check the rules.");
		expect(held.block_reason).toContain(CHECKPOINT_ITEMS_LINE);
		expect(held.block_reason).toContain(CHECKPOINT_SCOPE_LINE);
		expect(held.block_reason).toContain(CHECKPOINT_REPORT_TOOLS_LINE);
		expect(held.block_reason).toContain("anamnesis checkpoint wait");
		expect(pendingExists(root)).toBe(false);
		expect(
			stop(root, env, { briefing_present: true }, afterInjection).reason,
		).toBe(CheckpointStopReason.AlreadyBlockedThisTurn);
		const state = sessionState(root);
		expect(state?.unproductive_count).toBe(0);
		expect(state?.last_checkpoint_at).toBe("2026-12-01T00:20:00.000Z");
	});

	it("does not hold for evidence after a later tool batch of the same turn", () => {
		const { root, env } = fixture(stopOn);
		injectTracked(root, env);
		laterBatch(root, env);
		expect(pendingToolMark(root)).toBe(true);
		const result = stop(root, env, { briefing_present: true }, afterInjection);
		expect(result.reason).toBe(CheckpointStopReason.RearmTimer);
	});

	it("does not count a tool batch of another turn as evidence", () => {
		const { root, env } = fixture(stopOn);
		injectTracked(root, env);
		laterBatch(root, env, "prompt-2");
		expect(pendingToolMark(root)).toBe(false);
		expect(
			stop(root, env, { briefing_present: true }, afterInjection).reason,
		).toBe(CheckpointStopReason.EvidenceMissing);
	});

	it("checks the missing report before the missing evidence and holds only once per turn", () => {
		const { root, env } = fixture(stopOn);
		injectTracked(root, env);
		expect(
			stop(root, env, { briefing_present: false }, afterInjection).reason,
		).toBe(CheckpointStopReason.BriefingMissing);
		expect(
			stop(root, env, { briefing_present: true }, afterInjection).reason,
		).toBe(CheckpointStopReason.AlreadyBlockedThisTurn);
	});

	it("does not hold for evidence without tool tracking, on a question, on a continued stop, or while paused", () => {
		const untracked = fixture(stopOn);
		injectInTurn(untracked.root, untracked.env);
		expect(pendingToolMark(untracked.root)).toBeUndefined();
		expect(
			stop(
				untracked.root,
				untracked.env,
				{ briefing_present: true },
				afterInjection,
			).reason,
		).toBe(CheckpointStopReason.RearmTimer);
		for (const [payload, reason] of [
			[{ ends_with_question: true }, CheckpointStopReason.EndsWithQuestion],
			[{ stop_hook_active: true }, CheckpointStopReason.StopHookActive],
		] as const) {
			const { root, env } = fixture(stopOn);
			injectTracked(root, env);
			const result = stop(
				root,
				env,
				{ briefing_present: true, ...payload },
				afterInjection,
			);
			expect(result.decision).toBe(CheckpointStopDecision.Allow);
			expect(result.reason).toBe(reason);
		}
		const paused = fixture(stopOn);
		injectTracked(paused.root, paused.env);
		pauseCheckpoint({
			project_root: paused.root,
			env: paused.env,
			session_id: "session-1",
		});
		expect(
			stop(paused.root, paused.env, { briefing_present: true }, afterInjection)
				.reason,
		).toBe(CheckpointStopReason.Paused);
	});

	it("keeps the pending report out of the session state file", () => {
		const { root, env } = fixture(stopOn);
		injectInTurn(root, env);
		const file = path.join(
			resolveWorkStateRoot(root).state_root,
			"checkpoints",
			`session-${sessionKey()}.json`,
		);
		expect(
			Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))),
		).not.toContain("briefing_pending_turn");
	});

	it("does not hold for the report when the final reply has it", () => {
		const { root, env } = fixture(stopOn);
		injectInTurn(root, env);
		const result = stop(root, env, { briefing_present: true }, afterInjection);
		expect(result.decision).toBe(CheckpointStopDecision.Block);
		expect(result.reason).toBe(CheckpointStopReason.RearmTimer);
		expect(pendingExists(root)).toBe(false);
	});

	it("ignores a pending report from another turn, without a turn id, or without the field", () => {
		for (const payload of [
			{ prompt_id: "prompt-2", briefing_present: false },
			{ prompt_id: undefined, briefing_present: false },
			{},
		]) {
			const { root, env } = fixture(stopOn);
			injectInTurn(root, env);
			const result = stop(root, env, payload, afterInjection);
			expect(result.decision).toBe(CheckpointStopDecision.Block);
			expect(result.reason).toBe(CheckpointStopReason.RearmTimer);
			expect(pendingExists(root)).toBe(false);
		}
	});

	it("ignores a pending report older than the interval", () => {
		const { root, env } = fixture(stopOn);
		injectInTurn(root, env);
		const result = stop(
			root,
			env,
			{ briefing_present: false },
			"2026-12-01T00:41:00.000Z",
		);
		expect(result.decision).toBe(CheckpointStopDecision.Block);
		expect(result.reason).toBe(CheckpointStopReason.Blocked);
		expect(pendingExists(root)).toBe(false);
	});

	it("does not hold for the report while a linked Work waits for the user", () => {
		const { root, env } = fixture(stopOn);
		const head = linkWork(root, "session-1");
		transitionWork(
			mutation(root, {
				expected_head: head,
				event_id: "evt_blocked",
				occurred_at: "2026-12-01T00:10:00.000Z",
				draft: Buffer.from(
					YAML.stringify({
						requirement_id: "req_a",
						status: "blocked",
						evidence_refs: [],
					}),
				),
				source_stdin: undefined,
			}),
		);
		injectInTurn(root, env);
		const result = stop(root, env, { briefing_present: false }, afterInjection);
		expect(result.decision).toBe(CheckpointStopDecision.Allow);
		expect(result.reason).toBe(CheckpointStopReason.WaitingForUser);
		expect(pendingExists(root)).toBe(false);
	});

	it("does not hold for the report while the checkpoint is paused or stop_continue is off", () => {
		const paused = fixture(stopOn);
		injectInTurn(paused.root, paused.env);
		pauseCheckpoint({
			project_root: paused.root,
			env: paused.env,
			session_id: "session-1",
		});
		const stateFile = path.join(
			resolveWorkStateRoot(paused.root).state_root,
			"checkpoints",
			`session-${sessionKey()}.json`,
		);
		const before = fs.readFileSync(stateFile, "utf8");
		const pausedStop = stop(
			paused.root,
			paused.env,
			{ briefing_present: false },
			afterInjection,
		);
		expect(pausedStop.decision).toBe(CheckpointStopDecision.Allow);
		expect(pausedStop.reason).toBe(CheckpointStopReason.Paused);
		expect(pendingExists(paused.root)).toBe(false);
		expect(fs.readFileSync(stateFile, "utf8")).toBe(before);
		const off = fixture({ prompt: "Check the rules." });
		injectInTurn(off.root, off.env);
		expect(pendingExists(off.root)).toBe(false);
		const offStop = stop(
			off.root,
			off.env,
			{ briefing_present: false },
			afterInjection,
		);
		expect(offStop.decision).toBe(CheckpointStopDecision.Allow);
		expect(offStop.reason).toBe(CheckpointStopReason.StopContinueOff);
	});

	it("removes the pending report when stop_continue is turned off before Stop, but not when the checkpoint is off", () => {
		for (const [settings, reason, kept] of [
			[
				{ ...stopOn, stop_continue: false },
				CheckpointStopReason.StopContinueOff,
				false,
			],
			[{ ...stopOn, enabled: false }, CheckpointStopReason.Disabled, true],
		] as const) {
			const { root, env } = fixture(stopOn);
			injectInTurn(root, env);
			expect(pendingExists(root)).toBe(true);
			fs.writeFileSync(
				path.join(env.ANAMNESIS_HOME!, "settings.yaml"),
				YAML.stringify({ checkpoint: settings }),
			);
			const result = stop(
				root,
				env,
				{ briefing_present: false },
				afterInjection,
			);
			expect(result.decision).toBe(CheckpointStopDecision.Allow);
			expect(result.reason).toBe(reason);
			expect(pendingExists(root)).toBe(kept);
		}
	});

	it("prunes pending reports that no Stop consumed once they pass the age limit", () => {
		const { root, env } = fixture(stopOn);
		const dir = path.join(resolveWorkStateRoot(root).state_root, "checkpoints");
		const hour = 60 * 60_000;
		const now = Date.now();
		const iso = (ms: number): string => new Date(ms).toISOString();
		batch(root, env, iso(now - 48 * hour));
		const pending = (name: string, expiresAt: number | null): string => {
			const file = path.join(dir, `briefing-${name.repeat(64)}.json`);
			fs.writeFileSync(
				file,
				JSON.stringify({
					turn: "sha256:x",
					injected_at: iso(now - 25 * hour),
					...(expiresAt === null ? {} : { expires_at: iso(expiresAt) }),
				}),
			);
			return file;
		};
		const legacyStale = pending("a", null);
		const legacyFresh = pending("b", null);
		const longInterval = pending("c", now + 48 * hour);
		const expired = pending("d", now - 60_000);
		const renamedTake = path.join(
			dir,
			`briefing-${"e".repeat(64)}.json.1.take`,
		);
		const unrelated = path.join(dir, "other.json");
		fs.writeFileSync(renamedTake, "{}");
		fs.writeFileSync(unrelated, "{}");
		for (const [file, age] of [
			[legacyStale, 25 * hour],
			[legacyFresh, hour],
			[longInterval, 25 * hour],
			[expired, hour],
			[renamedTake, 48 * hour],
			[unrelated, 48 * hour],
		] as const) {
			fs.utimesSync(file, new Date(now - age), new Date(now - age));
		}
		expect(batch(root, env, iso(now)).checkpoint).toBe(
			CheckpointBatchStatus.Injected,
		);
		expect(fs.existsSync(legacyStale)).toBe(false);
		expect(fs.existsSync(expired)).toBe(false);
		expect(fs.existsSync(legacyFresh)).toBe(true);
		expect(fs.existsSync(longInterval)).toBe(true);
		expect(fs.existsSync(renamedTake)).toBe(true);
		expect(fs.existsSync(unrelated)).toBe(true);
		expect(JSON.parse(fs.readFileSync(pendingPath(root), "utf8"))).toEqual({
			turn: expect.any(String),
			injected_at: iso(now),
			expires_at: iso(now + 24 * hour),
		});
	});

	function pendingPath(root: string): string {
		return briefingPendingPath(
			resolveWorkStateRoot(root).state_root,
			sessionKey(),
		);
	}

	it("does not hold for the report when the pending file is broken or cannot be read", () => {
		for (const spoil of [
			(file: string) => fs.writeFileSync(file, "{not json"),
			(file: string) => {
				fs.rmSync(file, { force: true });
				fs.mkdirSync(file);
			},
		]) {
			const { root, env } = fixture(stopOn);
			injectInTurn(root, env);
			spoil(pendingPath(root));
			const result = stop(
				root,
				env,
				{ briefing_present: false },
				afterInjection,
			);
			expect(result.decision).toBe(CheckpointStopDecision.Block);
			expect(result.reason).toBe(CheckpointStopReason.RearmTimer);
			expect(fs.existsSync(pendingPath(root))).toBe(false);
			expect(
				fs
					.readdirSync(path.dirname(pendingPath(root)))
					.filter((name) => name.includes(".take")),
			).toEqual([]);
		}
	});

	it("still injects the checkpoint text when the pending file cannot be written", () => {
		const { root, env } = fixture(stopOn);
		batch(root, env, "2026-12-01T00:00:00.000Z");
		fs.mkdirSync(path.join(pendingPath(root), "blocker"), { recursive: true });
		const due = batch(root, env, "2026-12-01T00:20:00.000Z");
		expect(due.checkpoint).toBe(CheckpointBatchStatus.Injected);
		expect(due.context).toContain("Check the rules.");
		expect(sessionState(root)?.last_checkpoint_at).toBe(
			"2026-12-01T00:20:00.000Z",
		);
		expect(
			fs
				.readdirSync(path.dirname(pendingPath(root)))
				.filter((name) => name.endsWith(".tmp")),
		).toEqual([]);
	});

	it("counts only held stops toward max_unproductive and resets on progress", () => {
		const { root, env } = fixture({ ...stopOn, max_unproductive: 1 });
		const head = linkWork(root, "session-1");
		batch(root, env, "2026-12-01T00:00:00.000Z");
		batch(root, env, "2026-12-01T00:20:00.000Z");
		batch(root, env, "2026-12-01T00:40:00.000Z");
		expect(stop(root, env).decision).toBe(CheckpointStopDecision.Block);
		expect(stop(root, env, { prompt_id: "prompt-2" }).reason).toBe(
			CheckpointStopReason.Unproductive,
		);
		transitionWork(
			mutation(root, {
				expected_head: head,
				event_id: "evt_progress_after_pause",
				occurred_at: "2026-12-01T00:50:00.000Z",
				draft: Buffer.from(
					YAML.stringify({
						requirement_id: "req_a",
						status: "in_progress",
						evidence_refs: [],
					}),
				),
				source_stdin: undefined,
			}),
		);
		expect(stop(root, env, { prompt_id: "prompt-3" }).decision).toBe(
			CheckpointStopDecision.Block,
		);
	});
});

describe("checkpoint input budget", () => {
	it.each([
		[1, 200000],
		[100, 100000],
	])("suppresses automatic continuation after %i requests of %i cached tokens", (count, tokens) => {
		const { root, env } = fixture({
			interval: "PT20M",
			prompt: "KEEP POLLING",
			stop_continue: true,
			wake_timer: true,
		});
		const file = path.join(root, "session-1.jsonl");
		const rows = Array.from({ length: count }, (_, i) =>
			JSON.stringify({
				type: "assistant",
				timestamp: "2026-12-01T00:19:00Z",
				message: {
					id: "msg_" + i,
					role: "assistant",
					usage: { cache_read_input_tokens: tokens, input_tokens: 0 },
				},
			}),
		);
		fs.writeFileSync(file, rows.join("\n") + "\n");
		const fields = { [CHECKPOINT_TRANSCRIPT_PATH_FIELD]: file };
		batch(root, env, "2026-12-01T00:00:00Z");
		const due = batch(root, env, "2026-12-01T00:20:00Z", "session-1", fields);
		expect(due.context).toContain("Input budget reached");
		expect(due.context).not.toContain("KEEP POLLING");
		expect(stop(root, env, fields, "2026-12-01T00:21:00Z").reason).toBe(
			CheckpointStopReason.InputBudget,
		);
	});
});

describe("Codex night mode", () => {
	function autoFixture() {
		vi.stubEnv("HOME", tempDir("night-auto-"));
		const root = fs.realpathSync(fixture(null).root);
		const session = "auto-session";
		const event = {
			session_id: session,
			cwd: root,
			hook_event_name: "PostToolUse",
			tool_input: { command: "anamnesis work switch --work wu_checkpoint" },
		};
		return { root, session, event, file: nightPath(session) };
	}
	it("arms only linked main Work on Work activity and preserves expiry", async () => {
		const { root, session, event, file } = autoFixture();
		await runNightHook(event);
		expect(readNight(file)).toBeUndefined();
		linkWork(root, session, "codex");
		await runNightHook({ ...event, agent_id: "child" });
		for (const cmd of [
			"git status",
			"false && anamnesis work status",
			"cat <<EOF\nanamnesis work status\nEOF",
		])
			await runNightHook({ ...event, tool_input: { cmd } });
		await runNightHook({
			...event,
			tool_input: { cmd: "echo anamnesis work switch" },
		});
		await runNightHook({
			...event,
			hook_event_name: "Stop",
			turn_id: "turn",
			last_assistant_message: "progress",
		});
		expect(readNight(file)).toBeUndefined();
		await runNightHook(event);
		const state = readNight(file)!;
		expect(state).toMatchObject({
			work: "wu_checkpoint",
			root,
			holds: 0,
			wakes: 0,
		});
		expect(state.terminal).toBeUndefined();
		fs.writeFileSync(file, JSON.stringify({ ...state, until: 1 }));
		await runNightHook(event);
		expect(readNight(file)).toMatchObject({ id: state.id, until: 1 });
	});
	it.each([
		"off",
		"Interrupt",
	])("respects %s before the first automatic arm", async (action) => {
		const { root, session, event, file } = autoFixture();
		linkWork(root, session, "codex");
		vi.spyOn(console, "log").mockImplementation(() => {});
		if (action === "off")
			expect(
				await runAutopilot({
					positional: ["off"],
					flags: { session, "project-root": root },
				}),
			).toBe(0);
		else await runNightHook({ ...event, hook_event_name: action });
		await runNightHook(event);
		expect(readNight(file)).toBeUndefined();
		armNight(root, session, "wu_checkpoint", "PT1H");
		expect(readNight(file)?.reason).toBeUndefined();
	});
	it("controls the linked Work with Autopilot and shares cancellation with legacy hooks", async () => {
		vi.stubEnv("HOME", tempDir("autopilot-"));
		const root = fs.realpathSync(fixture(null).root);
		const id = "auto-session";
		vi.stubEnv("CODEX_THREAD_ID", id);
		linkWork(root, id, "codex");
		const output = vi.spyOn(console, "log").mockImplementation(() => {});
		const run = (cmd: string) =>
			runAutopilot({ positional: [cmd], flags: { "project-root": root } });
		expect(await run("on")).toBe(0);
		expect(projectAutopilot([root])).toMatchObject([
			{ work: "wu_checkpoint", resume: false },
		]);
		expect(projectAutopilot(["/"])).toEqual([]);
		fs.writeFileSync(
			nightPath("bad-expiry"),
			JSON.stringify({ ...readNight(nightPath(id)), until: 1e20 }),
		);
		expect(projectAutopilot([root])).toHaveLength(1);
		expect(await run("status")).toBe(0);
		expect(JSON.parse(output.mock.calls.at(-1)![0]).active).toBe(true);
		expect(await run("off")).toBe(0);
		expect(readNight(nightPath(id))?.reason).toBe("cancelled");
		expect(projectAutopilot([root])).toEqual([]);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});
	function start() {
		vi.stubEnv("HOME", tempDir("night-home-"));
		vi.stubEnv("CODEX_HOME", tempDir("night-account-"));
		const root = fs.realpathSync(fixture(null).root);
		const session = "session-1";
		linkWork(root, session, "codex");
		const ev = {
			session_id: session,
			turn_id: "t1",
			cwd: root,
			hook_event_name: "Stop",
			last_assistant_message: "일부 진행",
		};
		expect(handleNight(ev)).toBeUndefined();
		expect(() => armNight(root, session, "other", "PT1H")).toThrow(/Link/);
		const state = armNight(root, session, "wu_checkpoint", "PT8H", "term_1");
		return { ev, state, file: nightPath(session) };
	}
	it("recovers once on a fresh, uninterrupted transition and verified progress", () => {
		const { state } = start(),
			now = Date.now(),
			observe = recoveryObserver();
		const done = {
				working: false as const,
				message: "다음 검사를 진행하겠습니다.",
			},
			busy = { working: true as const };
		expect(observe(state, done, now)).toBeUndefined();
		observe(state, busy, now);
		observe(state, undefined, now);
		expect(observe(state, done, now)).toBeUndefined();
		observe(state, busy, now);
		state.hookGeneration = 1;
		expect(observe(state, done, now)).toBeUndefined();
		observe(state, busy, now);
		expect(observe(state, done, now + 30000)).toEqual(done.message);
		expect(observe(state, done, now + 30001)).toBeUndefined();
		const stale = { ...state };
		queueRecovery(stale, done.message, now, "notes", 0);
		expect(stale.reason).toBe("no_verified_progress");
		queueRecovery(state, done.message, now, "new", 1);
		expect(state.pending?.after).toBe(now + 900000);
		for (const msg of [
			"[night:stop]",
			"계속 진행할게?",
			"승인해 주세요. 계속 진행할게",
			"waiting for CI",
			"중단 요청. 다음 작업 할게",
			"결과만 보고합니다.",
			"사용자가 답하면 다음 작업을 진행하겠습니다.",
			"다음 단계는 동의해 주신 뒤 진행하겠습니다.",
		])
			expect(recoveryIntent(msg)).toBe(false);
	});
	it("resumes bounded unfinished reports on evidence changes and preserves approval gates", () => {
		const { state, ev, file } = start(),
			now = Date.now();
		const report = "Work에 반영했습니다. 연동 검증은 아직 남아 있습니다.";
		for (const message of [report, "계속 진행할까요?"]) {
			const next = { ...state };
			queueRecovery(next, message, now, "new evidence", 0);
			expect(next.pending?.after).toBe(now + 60000);
			const stale = { ...state };
			queueRecovery(stale, message, now, state.progress, 0);
			expect(stale.reason).toBe("no_verified_progress");
		}
		for (const message of [
			"운영에 배포할까요?",
			"배포 여부를 정해 주세요. 계속 진행할까요?",
			"승인 필요. 계속 진행할까요?",
			"중지 요청. " + report,
			"[night:stop]\n" + report,
			"입력이 필요합니다. " + report,
		]) {
			const next = { ...state };
			queueRecovery(next, message, now, "changed", 1);
			expect(next.pending).toBeUndefined();
		}
		handleNight(
			{ ...ev, hook_event_name: "UserPromptSubmit", prompt: "왜또멈춤?" },
			"term_1",
		);
		expect(readNight(file)?.reason).toBeUndefined();
		expect(
			decideStop(
				state,
				{ ...ev, last_assistant_message: "계속 진행할까요?" },
				state.progress,
				now,
				0,
			)?.decision,
		).toBe("block");
		decideStop(
			state,
			{ ...ev, stop_hook_active: true, last_assistant_message: report },
			"changed",
			now,
			0,
		);
		expect(state.pending?.after).toBe(now + 60000);
	});
	it("suppresses Stop before a quota request during a local burst", async () => {
		const { ev, file } = start();
		vi.stubEnv("ORCA_TERMINAL_HANDLE", "term_1");
		const dir = path.join(process.env.CODEX_HOME!, "sessions");
		fs.mkdirSync(dir);
		fs.writeFileSync(
			path.join(dir, "rollout-local.jsonl"),
			JSON.stringify({
				type: "event_msg",
				timestamp: new Date(),
				payload: {
					type: "token_count",
					info: { total_token_usage: { total_tokens: 15000000 } },
				},
			}) + "\n",
		);
		const query = vi.spyOn(
			CodexStdioAppServerTransport.prototype,
			"readRateLimits",
		);
		expect(await runNightHook(ev)).toBeUndefined();
		expect(query).not.toHaveBeenCalled();
		expect(readNight(file)?.reason).toBe("token_rate");
	});
	it("answers progress checks without duplicating an Orca wake or resetting the budget", async () => {
		const { ev, file, state } = start();
		vi.stubEnv("ORCA_TERMINAL_HANDLE", "term_1");
		vi.spyOn(
			CodexStdioAppServerTransport.prototype,
			"readRateLimits",
		).mockResolvedValue({
			rateLimits: { primary: { windowDurationMins: 10080, usedPercent: 10 } },
		});
		handleNight(ev, "term_1");
		handleNight(
			{
				...ev,
				stop_hook_active: true,
				last_assistant_message: "[night:continue]",
			},
			"term_1",
		);
		expect(readNight(file)?.pending).toBeDefined();
		const result = await runNightHook({
			...ev,
			turn_id: "t2",
			hook_event_name: "UserPromptSubmit",
			prompt: "지금 어디까지 했어?",
		});
		expect(result).toMatchObject({
			hookSpecificOutput: {
				hookEventName: "UserPromptSubmit",
				additionalContext: expect.stringContaining("중간 메시지"),
			},
		});
		const active = readNight(file)!;
		expect(active.pending).toBeUndefined();
		expect(active).toMatchObject({
			id: state.id,
			until: state.until,
			holds: 1,
			wakes: 0,
			stalled: 1,
		});
		expect(
			handleNight(
				{
					...ev,
					turn_id: "t2",
					last_assistant_message:
						"진행 중 https://example.org/?preview&issue=42",
				},
				"term_1",
			)?.decision,
		).toBe("block");
	});
	it("continues on verified progress only, bounded even when progress keeps increasing", () => {
		const { ev, state } = start();
		const next = { ...ev, stop_hook_active: true };
		const hold = (n: number) =>
			decideStop(state, n ? next : ev, String(n), Date.now(), n);
		expect(hold(0)?.decision).toBe("block");
		expect(hold(1)?.decision).toBe("block");
		const idle = { ...state };
		expect(
			decideStop(idle, next, "new evidence", Date.now(), 1),
		).toBeUndefined();
		expect(idle.reason).toBe("stop");
		for (let i = 2; i < 5; i++) expect(hold(i)?.decision).toBe("block");
		expect(hold(5)).toBeUndefined();
		expect(state.reason).toBe("hold_limit");
	});
	it("holds once and only queues a deliberate handoff, bounded by progress", () => {
		const { ev, file } = start();
		expect(handleNight(ev, "term_1")?.decision).toBe("block");
		const done = {
			...ev,
			stop_hook_active: true,
			last_assistant_message: "계속 가능\n[night:continue]",
		};
		handleNight({ ...done, stop_hook_active: false }, "term_1");
		expect(readNight(file)?.pending).toBeUndefined();
		handleNight(done, "term_1");
		const s = readNight(file)!;
		expect(s.pending?.after).toBeGreaterThan(Date.now());
		expect(s.holds).toBe(1);
		s.pending = undefined;
		decideStop(s, { ...ev, turn_id: "t2" }, s.progress, Date.now());
		decideStop(s, { ...done, turn_id: "t2" }, s.progress, Date.now());
		expect(s.reason).toBe("retry_limit");
	});
	it.each([
		[{ hook_event_name: "Interrupt" }, "interrupted"],
		[
			{
				hook_event_name: "UserPromptSubmit",
				prompt: "지금 어디까지 했어? 중단해",
			},
			"new_input",
		],
		[
			{ hook_event_name: "UserPromptSubmit", prompt: "다른 작업으로 바꿔" },
			"new_input",
		],
		[
			{ hook_event_name: "UserPromptSubmit", prompt: "진행 상황", cwd: "/" },
			"scope_changed",
		],
		[
			{ last_assistant_message: "https://example.org/?id=2 병합해도 될까요?" },
			"stop_or_question",
		],
		[{ hook_event_name: "UserPromptSubmit", prompt: "취소" }, "new_input"],
		[{ last_assistant_message: "승인 필요" }, "stop_or_question"],
		[{ cwd: "/" }, "scope_changed"],
	])("stops safely on %j", (change, reason) => {
		const { ev, file } = start();
		expect(handleNight({ ...ev, ...change }, "term_1")).toBeUndefined();
		expect(readNight(file)?.reason).toBe(reason);
		expect(handleNight(ev, "term_1")).toBeUndefined();
	});
	it("records cancellation even while reservation holds the lock", () => {
		const { ev, file } = start();
		fs.mkdirSync(file + ".lock");
		expect(() =>
			handleNight({ ...ev, hook_event_name: "Interrupt" }),
		).toThrow();
		expect(readNight(file)?.reason).toBe("cancelled");
	});
	it.each([
		29, 30, 31,
	])("respects the night quota floor at %i percent remaining", async (left) => {
		const { ev, file } = start();
		vi.stubEnv("ORCA_TERMINAL_HANDLE", "term_1");
		vi.spyOn(
			CodexStdioAppServerTransport.prototype,
			"readRateLimits",
		).mockResolvedValue({
			rateLimits: {
				primary: { windowDurationMins: 10080, usedPercent: 100 - left },
			},
		});
		if (left > 30) {
			expect((await runNightHook(ev))?.decision).toBe("block");
			return;
		}
		expect(await runNightHook(ev)).toBeUndefined();
		expect(readNight(file)?.reason).toBe("cancelled");
	});
});
