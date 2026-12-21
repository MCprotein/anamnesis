import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import YAML from "yaml";
import { newWorkCursor, writeWorkCursorAtomic } from "../core/work_cursor.js";
import { resolveWorkStateRoot } from "../core/work_storage.js";
import { createWork, type WorkMutationInput } from "./work.js";
import { deriveWorkHookCursorId } from "./work_hook.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

export function tempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

export function fixture(checkpoint: Record<string, unknown> | null): {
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

export function mutation(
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

export function linkWork(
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
