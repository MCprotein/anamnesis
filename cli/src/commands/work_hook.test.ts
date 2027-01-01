import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import * as workCursorModule from "../core/work_cursor.js";
import {
	newWorkCursor,
	readWorkCursor,
	updateWorkCursorAtomic,
	writeWorkCursorAtomic,
} from "../core/work_cursor.js";
import { appendWorkLedger } from "../core/work_ledger.js";
import { calculateWorkProgress } from "../core/work_projection.js";
import * as workProjectionModule from "../core/work_projection.js";
import { buildWorkBriefingSnapshot } from "../core/work_reconciliation.js";
import {
	readStagedWorkPrompt,
	discardStagedWorkPrompt,
} from "../core/work_prompt_stage.js";
import { resolveWorkStateRoot } from "../core/work_storage.js";
import { sha256 } from "../util/hash.js";
import {
	amendWork,
	closeWork,
	createWork,
	statusWork,
	transitionWork,
	type WorkMutationInput,
} from "./work.js";
import {
	deriveWorkHookCursorId,
	handleWorkPostToolBoundary,
	handleWorkUserPromptSubmit,
	renderWorkExecutionPacket,
	renderWorkBriefingContext,
	type WorkHookClient,
} from "./work_hook.js";

const WORK_HOOK_RETRY_TEST_TIMEOUT_MS = 60_000;

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function projectRoot(
	preset: "off" | "frequent" = "frequent",
	reviewPreset: "off" | "strict" = "off",
	capture = false,
): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-work-hook-"));
	roots.push(root);
	fs.writeFileSync(
		path.join(root, "Agentfile"),
		YAML.stringify({
			version: 2,
			project: { name: "work-hook-test" },
			tools: ["codex"],
			fragments: [],
			settings: {
				...(capture
					? { work_prompt_capture: { preset: "bounded" } }
					: {}),
				work_policy: {
					reconciliation: { preset },
					review: { preset: reviewPreset },
				},
			},
		}),
	);
	return root;
}

function draft(
	sourceEventId: string,
	classification: "new_unit" | "same_unit" = "new_unit",
	includeSecond = false,
): Buffer {
	return Buffer.from(
		YAML.stringify({
			work: { title: "Hook Work", completion_contract: "Verify it" },
			boundary: {
				state: "accepted",
				classification,
				reason_codes: ["same_deliverable"],
				confidence: "high",
			},
			requirements: [
				{
					id: "req_a",
					summary: "Keep hook delivery safe",
					source_event_ids: ["src_create"],
				},
				...(includeSecond
					? [
							{
								id: "req_b",
								summary: "Observe changed Work",
								source_event_ids: [sourceEventId],
							},
						]
					: []),
			],
			open_conflicts: [],
		}),
	);
}

function mutation(root: string, overrides: Partial<WorkMutationInput> = {}) {
	return {
		project_root: root,
		work_id: "wu_hook",
		event_id: "evt_create",
		occurred_at: "2026-08-13T00:00:00.000Z",
		draft: draft("src_create"),
		source_stdin: {
			event_id: "src_create",
			captured_at: "2026-08-13T00:00:00.000Z",
			client: "codex",
			content_type: "text/plain; charset=utf-8",
			fidelity: "native_exact" as const,
			allocation_status: "allocated",
			body: Buffer.from("fixture source"),
		},
		...overrides,
	};
}

function seed(root: string, client: WorkHookClient, sessionId: string): string {
	const created = createWork(mutation(root));
	const state = resolveWorkStateRoot(root);
	const cursorId = deriveWorkHookCursorId(client, sessionId);
	writeWorkCursorAtomic(
		state.state_root,
		newWorkCursor({
			cursor_id: cursorId,
			client_session_ref: sessionId,
			worktree_fingerprint: state.worktree_fingerprint,
			updated_at: "2026-08-13T00:00:00.000Z",
			truth: {
				work_id: created.projection.work_id,
				revision: created.projection.contract_revision,
				last_event_id: created.projection.last_event_id,
				projection_hash: created.projection.projection_hash,
			},
		}),
		{ expectedCursorRevision: null },
	);
	return cursorId;
}

function codexPayload(sessionId: string, turnId: string, prompt = "continue") {
	return { session_id: sessionId, turn_id: turnId, prompt };
}

function claudePayload(sessionId: string, promptId: string, prompt: string) {
	return { session_id: sessionId, prompt_id: promptId, prompt };
}

function captureToken(context: string | null): string {
	const token = context?.match(/cap_[a-f0-9]{64}/)?.[0];
	expect(token).toBeDefined();
	return token as string;
}

function postToolPayload(
	sessionId: string,
	turnId: string,
	toolUseId: string,
	toolName = "apply_patch",
) {
	return {
		session_id: sessionId,
		turn_id: turnId,
		events: [{ tool_name: toolName, tool_use_id: toolUseId }],
	};
}

describe("foreground Work UserPromptSubmit hook", () => {
	it("stages exact decoded prompt bytes and returns only an opaque classification token", () => {
		const root = projectRoot("off", "off", true);
		const prompt = " 앞\r\n한글\0emoji 😀 e\u0301  ";
		const result = handleWorkUserPromptSubmit({
			project_root: root,
			client: "codex",
			payload: codexPayload("capture-session", "capture-turn", prompt),
			now: "2026-08-14T00:00:00.000Z",
		});
		const captureId = captureToken(result.context);
		expect(result).toMatchObject({
			status: "capture_staged",
			reason: "capture_staged",
			context: expect.stringContaining(captureId),
		});
		expect(result.context).not.toContain(prompt);
		expect(result.context).not.toContain(sha256(prompt));
		expect(result.context).toContain("the current cursor does not determine the Work");
		const staged = readStagedWorkPrompt(
			resolveWorkStateRoot(root).state_root,
			captureId,
		);
		expect(staged?.body).toEqual(Buffer.from(prompt, "utf8"));
		expect(staged?.record.fidelity).toBe("client_exact");
	});

	it.each(["codex", "claude-code"] as const)(
		"does not stage the empty prompt that a %s hook sends without capture authority",
		(client) => {
			const root = projectRoot("frequent", "off", true);
			const payload = client === "codex" ? codexPayload : claudePayload;
			const result = handleWorkUserPromptSubmit({
				project_root: root,
				client,
				payload: payload("empty-session", "empty-turn", ""),
				now: "2026-08-14T00:00:00.000Z",
			});
			expect(result.context ?? "").not.toContain("Stage token");
			expect(
				fs.existsSync(path.join(root, ".anamnesis/work-prompt-stage")),
			).toBe(false);
		},
	);

	it("does not report a failed capture when Claude reuses a classified prompt_id", () => {
		const root = projectRoot("off", "off", true);
		const state = resolveWorkStateRoot(root);
		const first = handleWorkUserPromptSubmit({
			project_root: root,
			client: "claude-code",
			payload: claudePayload("claude-session", "prompt-1", "fix the README"),
			now: "2026-08-14T00:00:00.000Z",
		});
		const token = captureToken(first.context);
		discardStagedWorkPrompt({
			stateRoot: state.state_root,
			captureId: token,
			resolvedAt: "2026-08-14T00:00:01.000Z",
			reason: "non_requirement",
		});

		// More user text arrives on the same prompt_id. It is staged under its
		// own token, so it is still classified, not blocked.
		const notification = () =>
			handleWorkUserPromptSubmit({
				project_root: root,
				client: "claude-code",
				payload: claudePayload(
					"claude-session",
					"prompt-1",
					"also fix the changelog",
				),
				now: "2026-08-14T00:00:02.000Z",
			});
		const first_notification = notification();
		expect(first_notification.context).not.toContain("could not safely stage");
		expect(captureToken(first_notification.context)).not.toBe(token);
		// A replay of the same notification bytes is already staged.
		const replay = notification();
		expect(replay.context ?? "").not.toContain("could not safely stage");
		expect(replay.context ?? "").not.toContain("cap_");
	});

	it("does not ask to classify a Claude background task notification", () => {
		const root = projectRoot("frequent", "off", true);
		const note = [
			"<task-notification>",
			"<task-id>a1</task-id>",
			"<status>completed</status>",
			"</task-notification>",
		].join("\n");
		const submit = (
			client: "claude-code" | "codex",
			prompt: string,
			id: string,
		) =>
			handleWorkUserPromptSubmit({
				project_root: root,
				client,
				payload:
					client === "codex"
						? codexPayload("notice", id, prompt)
						: claudePayload("notice", id, prompt),
				now: "2026-08-14T00:00:00.000Z",
			});
		// No cursor: neither classification nor onboarding.
		expect(submit("claude-code", note, "p1")).toMatchObject({
			status: "not_due",
			context: null,
		});
		// User text, a second envelope, or an incomplete one stays classified.
		const classified = [
			`${note}\nfix the README`,
			`${note}\nfix the README\n${note}`,
			"<task-notification>fix the README</task-notification>",
			"<task-notification>\n<task-id>a1</task-id>\nfix the README\n</task-notification>",
			"<task-notification>\nfix <task-id> and <status> parsing\n</task-notification>",
		];
		for (const [index, prompt] of classified.entries()) {
			expect(
				captureToken(submit("claude-code", prompt, `q${index}`).context),
			).toMatch(/^cap_/);
		}
		expect(captureToken(submit("codex", note, "t1").context)).toMatch(/^cap_/);
		// A linked session still learns about changed Work, without a stage.
		seed(root, "claude-code", "notice");
		const linked = submit("claude-code", note, "p2");
		expect(linked.status).toBe("briefing_due");
		expect(linked.context).not.toContain("cap_");
		expect(submit("claude-code", note, "p3")).toMatchObject({
			status: "not_due",
			context: null,
		});
		// A notification never triggers the hourly refresh of unchanged Work.
		expect(
			handleWorkUserPromptSubmit({
				project_root: root,
				client: "claude-code",
				payload: claudePayload("notice", "p4", note),
				now: "2026-08-14T05:00:00.000Z",
			}),
		).toMatchObject({ status: "not_due", context: null });
	});

	it("preserves every same-turn Codex delivery without treating capture identity as Work authority", () => {
		const root = projectRoot("frequent", "off", true);
		const cursorId = seed(root, "codex", "steering-session");
		const state = resolveWorkStateRoot(root);
		const head = statusWork({ project_root: root, work_id: "wu_hook" }).projection.ledger_head;
		const tokens: string[] = [];
		const boundaries: (string | null)[] = [];
		for (const prompt of ["A", "B", "A", "A", "Cancel the pending action"]) {
			const result = handleWorkUserPromptSubmit({
				project_root: root,
				client: "codex",
				payload: codexPayload("steering-session", "one-turn", prompt),
				now: "2026-08-14T00:02:00.000Z",
			});
			const token = captureToken(result.context);
			tokens.push(token);
			boundaries.push(result.boundary_id);
			expect(result.cursor_id).toBe(cursorId);
			expect(readStagedWorkPrompt(state.state_root, token)?.body).toEqual(Buffer.from(prompt));
			discardStagedWorkPrompt({ stateRoot: state.state_root, captureId: token,
				resolvedAt: "2026-08-14T00:03:00.000Z", reason: "non_requirement" });
		}
		expect(new Set(tokens).size).toBe(5);
		expect(new Set(boundaries).size).toBe(1);
		expect(statusWork({ project_root: root, work_id: "wu_hook" }).projection.ledger_head).toBe(head);
	});

	it("preserves the staged classification obligation when the linked Work is missing", () => {
		const root = projectRoot("frequent", "off", true);
		const sessionId = "missing-work-session";
		seed(root, "codex", sessionId);
		const state = resolveWorkStateRoot(root);
		fs.rmSync(path.join(state.state_root, "work-units", "wu_hook"), {
			recursive: true,
			force: true,
		});

		const result = handleWorkUserPromptSubmit({
			project_root: root,
			client: "codex",
			payload: codexPayload(
				sessionId,
				"missing-work-turn",
				"private missing Work requirement",
			),
			now: "2026-08-14T00:02:00.000Z",
		});
		const captureId = captureToken(result.context);

		expect(result).toMatchObject({
			status: "capture_staged",
			reason: "capture_staged",
			context: expect.stringContaining(captureId),
		});
		expect(result.context).toContain("Record one outcome before repository writes");
		expect(readStagedWorkPrompt(state.state_root, captureId)).toBeDefined();
	});

	it("preserves the staged classification obligation after cursor CAS exhaustion", () => {
		const root = projectRoot("frequent", "off", true);
		const sessionId = "stale-cursor-session";
		seed(root, "codex", sessionId);
		const update = vi
			.spyOn(workCursorModule, "updateWorkCursorAtomic")
			.mockImplementation(() => {
				throw new Error("stale Work cursor write");
			});

		const result = handleWorkUserPromptSubmit({
			project_root: root,
			client: "codex",
			payload: codexPayload(
				sessionId,
				"stale-cursor-turn",
				"private stale cursor requirement",
			),
			now: "2026-08-14T00:03:00.000Z",
		});
		const captureId = captureToken(result.context);

		expect(update).toHaveBeenCalledTimes(65);
		expect(result).toMatchObject({
			status: "capture_staged",
			reason: "capture_staged",
			context: expect.stringContaining(captureId),
		});
	}, WORK_HOOK_RETRY_TEST_TIMEOUT_MS);

	it("stages a different body on a reused Claude prompt boundary under its own token", () => {
		const root = projectRoot("off", "off", true);
		const firstPrompt = "first private requirement";
		const conflictingPrompt = "different private requirement";
		const first = handleWorkUserPromptSubmit({
			project_root: root,
			client: "claude-code",
			payload: claudePayload(
				"collision-session",
				"collision-turn",
				firstPrompt,
			),
			now: "2026-08-14T00:00:00.000Z",
		});
		expect(first).toMatchObject({ status: "capture_staged" });

		const collision = handleWorkUserPromptSubmit({
			project_root: root,
			client: "claude-code",
			payload: claudePayload(
				"collision-session",
				"collision-turn",
				conflictingPrompt,
			),
			now: "2026-08-14T00:01:00.000Z",
		});
		expect(collision).toMatchObject({ status: "capture_staged" });
		expect(captureToken(collision.context)).not.toBe(captureToken(first.context));
		expect(
			readStagedWorkPrompt(
				resolveWorkStateRoot(root).state_root,
				captureToken(collision.context),
			)?.body,
		).toEqual(Buffer.from(conflictingPrompt, "utf8"));
		expect(collision.context).not.toContain(firstPrompt);
		expect(collision.context).not.toContain(conflictingPrompt);
		expect(collision.context).not.toContain(sha256(firstPrompt));
		expect(collision.context).not.toContain(sha256(conflictingPrompt));
	});

	it("fails open without storing a prompt containing an unpaired UTF-16 surrogate", () => {
		const root = projectRoot("off", "off", true);
		const result = handleWorkUserPromptSubmit({
			project_root: root,
			client: "codex",
			payload: codexPayload("capture-session", "bad-turn", "bad\ud800prompt"),
		});
		expect(result).toMatchObject({
			status: "unavailable",
			reason: "invalid_payload",
			context: null,
		});
		expect(
			fs.existsSync(path.join(root, ".anamnesis/work-prompt-stage")),
		).toBe(false);
	});

	it("uses the reviewed repository capture policy without an environment gate", () => {
		const root = projectRoot("off", "off", true);
		vi.unstubAllEnvs();
		const result = handleWorkUserPromptSubmit({
			project_root: root,
			client: "codex",
			payload: codexPayload("no-consent", "turn-1", "private requirement"),
		});
		expect(result).toMatchObject({
			status: "capture_staged",
			reason: "capture_staged",
			context: expect.stringContaining("Stage token: cap_"),
		});
		expect(
			fs.existsSync(path.join(root, ".anamnesis/work-prompt-stage")),
		).toBe(true);
	});

	it("keeps capture, exact rebind guidance and the briefing within the limit for quoted native IDs", () => {
		const root = projectRoot("frequent", "off", true);
		const sessionId = "'".repeat(512);
		const cursorId = seed(root, "codex", sessionId);
		const state = resolveWorkStateRoot(root);
		const cursor = readWorkCursor(state.state_root, cursorId).cursor!;
		writeWorkCursorAtomic(state.state_root, { ...cursor, client_session_ref: null });
		const result = handleWorkUserPromptSubmit({
			project_root: root, client: "codex",
			payload: codexPayload(sessionId, "turn-1", "private staged prompt"),
		});
		expect(result.status).toBe("briefing_due");
		expect(result.context).toContain("until explicit rebind");
		expect(result.context).toContain(`--client-session-ref '${sessionId.replaceAll("'", `'"'"'`)}'`);
		expect(result.context!.length).toBeLessThanOrEqual(8_000);
		expect(result.context).not.toContain("private staged prompt");
		expect(readStagedWorkPrompt(state.state_root, captureToken(result.context))?.body).toEqual(Buffer.from("private staged prompt"));
		expect(readWorkCursor(state.state_root, cursorId).cursor?.client_session_ref).toBeNull();
	});

	it("preserves Claude onboarding without a native compact binding flag", () => {
		const root = projectRoot();
		const result = handleWorkUserPromptSubmit({
			project_root: root, client: "claude",
			payload: claudePayload("claude-unlinked", "prompt-1", "continue"),
		});
		expect(result.context).toContain(`anamnesis work switch --work <id> --session ${deriveWorkHookCursorId("claude", "claude-unlinked")}`);
		expect(result.context).not.toContain("--client-session-ref");
	});

	it("returns bounded onboarding with no cursor and no briefing under an off policy", () => {
		const noCursorRoot = projectRoot();
		expect(
			handleWorkUserPromptSubmit({
				project_root: noCursorRoot,
				client: "codex",
				payload: codexPayload("missing", "turn-1"),
			}),
		).toMatchObject({
			status: "unavailable",
			context: expect.stringContaining(
				deriveWorkHookCursorId("codex", "missing"),
			),
		});

		const offRoot = projectRoot("off");
		expect(
			handleWorkUserPromptSubmit({
				project_root: offRoot,
				client: "codex",
				payload: codexPayload("off-unlinked", "turn-1"),
			}),
		).toMatchObject({ status: "not_due", reason: "policy_off", context: null });
		seed(offRoot, "codex", "off-session");
		expect(
			handleWorkUserPromptSubmit({
				project_root: offRoot,
				client: "codex",
				payload: codexPayload("off-session", "turn-1"),
			}),
		).toMatchObject({ status: "not_due", reason: "policy_off", context: null });
	});

	it("briefs first resume, dedupes retries, and refreshes unchanged content only hourly", () => {
		const root = projectRoot();
		const cursorId = seed(root, "codex", "session-a");
		const first = handleWorkUserPromptSubmit({
			project_root: root,
			client: "codex",
			payload: codexPayload("session-a", "turn-1"),
			now: "2026-08-13T00:00:00.000Z",
		});
		expect(first).toMatchObject({ status: "briefing_due" });
		expect(first.context).toContain("injected_unconfirmed");
		expect(first.context).toContain("short user-visible brief (requirements, done, remaining, blockers, progress)");
		expect(
			handleWorkUserPromptSubmit({
				project_root: root,
				client: "codex",
				payload: codexPayload("session-a", "turn-1"),
				now: "2026-08-13T00:00:01.000Z",
			}),
		).toMatchObject({ reason: "duplicate_boundary", context: null });
		expect(
			handleWorkUserPromptSubmit({
				project_root: root,
				client: "codex",
				payload: codexPayload("session-a", "turn-2"),
				now: "2026-08-13T00:04:59.999Z",
			}),
		).toMatchObject({ status: "not_due", context: null });
		expect(
			handleWorkUserPromptSubmit({
				project_root: root,
				client: "codex",
				payload: codexPayload("session-a", "turn-3"),
				now: "2026-08-13T00:05:00.000Z",
			}),
		).toMatchObject({ status: "not_due", context: null });
		const later = (id: string, now: string) =>
			handleWorkUserPromptSubmit({
				project_root: root,
				client: "codex",
				payload: codexPayload("session-a", id),
				now,
			}).status;
		// A failed compaction recovery is repaired by one refresh per hour.
		expect(later("turn-4", "2026-08-13T00:59:59.999Z")).toBe("not_due");
		expect(later("turn-5", "2026-08-13T01:00:00.000Z")).toBe("briefing_due");
		expect(later("turn-6", "2026-08-13T01:30:00.000Z")).toBe("not_due");
		const cursor = readWorkCursor(
			resolveWorkStateRoot(root).state_root,
			cursorId,
		).cursor;
		expect(cursor?.reconciliation).toMatchObject({
			last_reconciled_head: null,
			last_reconciled_revision: null,
			last_reconciled_at: null,
			confirmed_delivery_fingerprint: null,
			pending_delivery: { fingerprint: expect.any(String) },
			injected_unconfirmed: { boundary_id: expect.any(String) },
		});
	});

	it("never tells the foreground agent to continue a terminal Work", () => {
		const root = projectRoot();
		seed(root, "codex", "terminal-render");
		const status = handleWorkUserPromptSubmit({
			project_root: root,
			client: "codex",
			payload: codexPayload("terminal-render", "turn-1"),
			now: "2026-08-13T00:00:00.000Z",
		});
		expect(status.status).toBe("briefing_due");
		const openContext = status.context ?? "";
		const briefing = buildWorkBriefingSnapshot({
			projection: statusWork({
				project_root: root,
				work_id: "wu_hook",
			}).projection,
		});
		const terminalContext = renderWorkBriefingContext(
			briefing,
			"compact",
			false,
		);
		expect(openContext).toContain("the same task continues");
		expect(openContext).toContain("Newly verified requirements with existing evidence are recorded with work transition");
		expect(openContext).toContain("a read-only request means no writes");
		expect(openContext).toContain("A pause, cancel, or redirection in the latest request takes precedence");
		expect(terminalContext).not.toContain("recorded with work transition");
		expect(terminalContext).toContain("This Work is terminal");
		expect(terminalContext).not.toContain("the same task continues");
	});

	it("keeps default compact briefings sufficient to retrieve and report complete Work truth", () => {
		const root = projectRoot("frequent", "strict");
		seed(root, "codex", "compact-session");
		amendWork(
			mutation(root, {
				event_id: "evt_compact_amend",
				occurred_at: "2026-08-13T00:01:00.000Z",
				expected_head: statusWork({
					project_root: root,
					work_id: "wu_hook",
				}).projection.ledger_head,
				draft: draft("src_compact_amend", "same_unit", true),
				source_stdin: {
					...mutation(root).source_stdin!,
					event_id: "src_compact_amend",
					body: Buffer.from("second compact requirement"),
				},
			}),
		);

		const output = handleWorkUserPromptSubmit({
			project_root: root,
			client: "codex",
			payload: codexPayload("compact-session", "turn-1"),
			now: "2026-08-13T00:01:01.000Z",
		});
		expect(output.status).toBe("briefing_due");
		expect(output.context).toContain(
			"`anamnesis work status --work 'wu_hook' --json`",
		);
		expect(output.context).toContain("Completion contract: Verify it");
		expect(output.context).toContain(
			"Configured required review gates (not proof of satisfaction): completion, planning",
		);
		expect(output.context).toContain("req_b [pending]: Observe changed Work");
		expect(output.context).toContain("Next action: req_a [pending]");
	});

	it("preserves compact invariants and never partially emits oversized full requirements", () => {
		const root = projectRoot();
		seed(root, "codex", "budget-session");
		const status = statusWork({ project_root: root, work_id: "wu_hook" });
		const requirements = Array.from({ length: 100 }, (_, index) => ({
			...status.projection.requirements[0]!,
			id: `req_${index.toString().padStart(3, "0")}`,
			summary: `requirement-${index}-${"가".repeat(500)}`,
			status:
				index % 2 === 0
					? ("implemented_unverified" as const)
					: ("pending" as const),
		}));
		const briefing = buildWorkBriefingSnapshot({
			projection: {
				...status.projection,
				requirements,
				progress: {
					applicable: 100,
					pending: 50,
					in_progress: 0,
					verified: 0,
					implemented_unverified: 50,
					blocked: 0,
					waived: 0,
					percent: 0,
					weighted: false,
					denominator_empty: false,
				},
			},
		});
		const hostileBriefing = {
			...briefing,
			work: {
				...briefing.work,
				completion_contract: "완료-계약-".repeat(2_000),
			},
			blockers: {
				requirement_ids: Array.from(
					{ length: 100 },
					(_, index) => `req_blocker_${index.toString().padStart(3, "0")}`,
				),
				conflict_ids: Array.from(
					{ length: 100 },
					(_, index) => `conflict_${index.toString().padStart(3, "0")}`,
				),
			},
			delta: {
				added_requirement_ids: requirements.map((item) => item.id),
				status_changed: requirements.map((item) => ({
					requirement_id: item.id,
					from: "pending" as const,
					to: "implemented_unverified" as const,
				})),
				superseded: requirements.map((item, index) => ({
					requirement_id: item.id,
					superseded_by: `req_replacement_${index.toString().padStart(3, "0")}`,
				})),
				conflicts_added: Array.from(
					{ length: 100 },
					(_, index) => `conflict_added_${index}`,
				),
				conflicts_resolved: Array.from(
					{ length: 100 },
					(_, index) => `conflict_resolved_${index}`,
				),
			},
		};
		for (const detail of ["compact", "full"] as const) {
			const context = renderWorkBriefingContext(
				hostileBriefing,
				detail,
				true,
			);
			expect(context.length).toBeLessThanOrEqual(8_000);
			expect(context).toContain("Required retrieval:");
			expect(context).toContain("Completion contract:");
			expect(context).toContain("Configured required review gates");
			expect(context).toContain("Next requirement IDs:");
			expect(context).toContain("Next action:");
			expect(context).toContain("Blocker IDs:");
			expect(context).toContain("Complete authoritative pointer:");
			if (detail === "full") {
				expect(context).toContain(
					"Full requirement enumeration unavailable in one hook context",
				);
				expect(context).not.toContain("Current requirements:");
			}
		}
		for (const detail of ["compact", "full"] as const) {
			const context = renderWorkBriefingContext(
				hostileBriefing,
				detail,
				true,
				8_000,
			);
			expect(context.length).toBeLessThanOrEqual(8_000);
			expect(context).toContain("Required retrieval:");
			if (detail === "full") {
				expect(context).not.toContain("Current requirements:");
			}
		}
	});

	it("does not repeat authoritative status retrieval when a full briefing fits", () => {
		const root = projectRoot();
		seed(root, "codex", "full-inline-session");
		const briefing = buildWorkBriefingSnapshot({
			projection: statusWork({
				project_root: root,
				work_id: "wu_hook",
			}).projection,
		});
		const context = renderWorkBriefingContext(briefing, "full", true);

		expect(context).toContain("Authoritative completeness:");
		expect(context).toContain("Current requirements:");
		expect(context).not.toContain("Required retrieval:");
	});

	it("renders a bounded executor packet with source-ordered, JSON-quoted rows", () => {
		const root = projectRoot("frequent", "strict");
		seed(root, "codex", "execution-packet-session");
		const briefing = buildWorkBriefingSnapshot({
			projection: statusWork({ project_root: root, work_id: "wu_hook" })
				.projection,
		});
		const packet = renderWorkExecutionPacket(briefing);
		const parsed = JSON.parse(packet) as {
			schema_version: string;
			requirements: string[];
			authoritative_completeness: boolean;
		};
		expect(parsed.schema_version).toBe("anamnesis.work-execution-packet.v1");
		expect(parsed.requirements).toEqual([
			`req_a|pending|${JSON.stringify("Keep hook delivery safe")}`,
		]);
		expect(parsed.authoritative_completeness).toBe(true);
		expect(packet).not.toContain("Delivery:");
		expect(packet).not.toContain("reconciliation");

		const twoRequirements = {
			...briefing,
			requirements: [
				briefing.requirements[0]!,
				{ ...briefing.requirements[0]!, id: "req_b", summary: "second" },
			],
		};
		const subset = JSON.parse(
			renderWorkExecutionPacket(twoRequirements, ["req_b", "req_a"]),
		) as { requirements: string[]; authoritative_completeness: boolean };
		expect(subset.requirements).toEqual([
			`req_a|pending|${JSON.stringify("Keep hook delivery safe")}`,
			`req_b|pending|${JSON.stringify("second")}`,
		]);
		expect(subset.authoritative_completeness).toBe(true);
	});

	it("fails closed for unknown, duplicate, and ambiguous requirement IDs", () => {
		const root = projectRoot();
		seed(root, "codex", "execution-packet-validation");
		const briefing = buildWorkBriefingSnapshot({
			projection: statusWork({ project_root: root, work_id: "wu_hook" })
				.projection,
		});
		expect(() =>
			renderWorkExecutionPacket(briefing, {
				requirement_ids: ["missing"],
			}),
		).toThrow("unknown");
		expect(() =>
			renderWorkExecutionPacket(briefing, {
				requirement_ids: ["req_a", "req_a"],
			}),
		).toThrow("duplicate");
		expect(() =>
			renderWorkExecutionPacket({
				...briefing,
				requirements: [briefing.requirements[0]!, briefing.requirements[0]!],
			}),
		).toThrow("ambiguous");
	});

	it("preserves hostile Unicode/delimiters and rejects structural budget overflow", () => {
		const root = projectRoot();
		seed(root, "codex", "execution-packet-security");
		const briefing = buildWorkBriefingSnapshot({
			projection: statusWork({ project_root: root, work_id: "wu_hook" })
				.projection,
		});
		const hostile = {
			...briefing,
			requirements: [
				{ ...briefing.requirements[0]!, summary: '한글|"line\\break\n😀' },
			],
		};
		const packet = renderWorkExecutionPacket(hostile);
		const parsed = JSON.parse(packet) as { requirements: string[] };
		expect(parsed.requirements[0]).toBe(
			`req_a|pending|${JSON.stringify('한글|"line\\break\n😀')}`,
		);
		expect(() =>
			renderWorkExecutionPacket(hostile, { max_bytes: 256 }),
		).toThrow("structural budget");
	});

	it("uses fewer UTF-8 bytes than a full user briefing for 24 requirements", () => {
		const root = projectRoot();
		seed(root, "codex", "execution-packet-metrics");
		const status = statusWork({ project_root: root, work_id: "wu_hook" });
		const requirements = Array.from({ length: 24 }, (_, index) => ({
			...status.projection.requirements[0]!,
			id: `req_${index.toString().padStart(2, "0")}`,
			summary: `requirement ${index}: ${"설명 ".repeat(18)}`,
		}));
		const briefing = buildWorkBriefingSnapshot({
			projection: {
				...status.projection,
				requirements,
				progress: calculateWorkProgress(requirements),
			},
		});
		const full = renderWorkBriefingContext(briefing, "full", true, 100_000);
		const packet = renderWorkExecutionPacket(briefing);
		const fullBytes = Buffer.byteLength(full, "utf8");
		const packetBytes = Buffer.byteLength(packet, "utf8");
		expect(packetBytes).toBeLessThan(fullBytes);
		expect(packetBytes).toBeLessThanOrEqual(16_384);
	});

	it("keeps long and multiline requirement summaries lossless or requires retrieval", () => {
		const root = projectRoot();
		seed(root, "codex", "full-lossless-session");
		const briefing = buildWorkBriefingSnapshot({
			projection: statusWork({
				project_root: root,
				work_id: "wu_hook",
			}).projection,
		});
		const prefix = `${"shared context ".repeat(40)}\n`;
		const requirements = [
			{
				...briefing.requirements[0]!,
				id: "req_long_a",
				summary: `${prefix}alpha  tail`,
			},
			{
				...briefing.requirements[0]!,
				id: "req_long_b",
				summary: `${prefix}beta\t tail`,
			},
		];
		const context = renderWorkBriefingContext(
			{
				...briefing,
				requirements,
				next_requirement_ids: [],
				configured_required_gates: ["completion"],
			},
			"full",
			true,
		);

		expect(context).toContain("Authoritative completeness:");
		expect(context).not.toContain("Required retrieval:");
		expect(context).not.toContain("[omitted");
		expect(context).not.toContain("Shared summary prefix:");
		expect(context).toContain(
			`req_long_a|pending|${JSON.stringify(`${prefix}alpha  tail`)}`,
		);
		expect(context).toContain(
			`req_long_b|pending|${JSON.stringify(`${prefix}beta\t tail`)}`,
		);
	});

	it("does not repeat the same fingerprint after the meaningful-action cadence", () => {
		const root = projectRoot();
		const cursorId = seed(root, "codex", "action-session");
		expect(
			handleWorkUserPromptSubmit({
				project_root: root,
				client: "codex",
				payload: codexPayload("action-session", "turn-1"),
				now: "2026-08-13T00:00:00.000Z",
			}).status,
		).toBe("briefing_due");
		const state = resolveWorkStateRoot(root);
		const cursor = readWorkCursor(state.state_root, cursorId).cursor;
		if (!cursor?.reconciliation) throw new Error("expected cursor state");
		updateWorkCursorAtomic(
			state.state_root,
			{
				...cursor,
				reconciliation: {
					...cursor.reconciliation,
					meaningful_actions_since_confirmed: 5,
				},
			},
			{
				work_id: cursor.work_id,
				revision: cursor.observed_revision,
				last_event_id: cursor.last_event_id,
				projection_hash: cursor.projection_hash,
			},
			"2026-08-13T00:00:01.000Z",
		);
		expect(
			handleWorkUserPromptSubmit({
				project_root: root,
				client: "codex",
				payload: codexPayload("action-session", "turn-2"),
				now: "2026-08-13T00:00:02.000Z",
			}).status,
		).toBe("not_due");
	});

	it("briefs changed Work before the interval and isolates two sessions", () => {
		const root = projectRoot();
		const cursorA = seed(root, "codex", "session-a");
		const created = createWork(mutation(root));
		const state = resolveWorkStateRoot(root);
		const cursorB = deriveWorkHookCursorId("claude-code", "session-b");
		writeWorkCursorAtomic(
			state.state_root,
			newWorkCursor({
				cursor_id: cursorB,
				client_session_ref: "session-b",
				worktree_fingerprint: state.worktree_fingerprint,
				updated_at: "2026-08-13T00:00:00.000Z",
				truth: {
					work_id: created.projection.work_id,
					revision: created.projection.contract_revision,
					last_event_id: created.projection.last_event_id,
					projection_hash: created.projection.projection_hash,
				},
			}),
			{ expectedCursorRevision: null },
		);
		const firstA = handleWorkUserPromptSubmit({
			project_root: root,
			client: "codex",
			payload: codexPayload("session-a", "turn-1"),
			now: "2026-08-13T00:00:00.000Z",
		});
		const firstB = handleWorkUserPromptSubmit({
			project_root: root,
			client: "claude-code",
			payload: {
				session_id: "session-b",
				prompt_id: "prompt-1",
				prompt: "continue",
			},
			now: "2026-08-13T00:00:00.000Z",
		});
		expect(firstA.status).toBe("briefing_due");
		expect(firstB.status).toBe("briefing_due");
		expect(cursorA).not.toBe(cursorB);

		amendWork(
			mutation(root, {
				event_id: "evt_amend",
				occurred_at: "2026-08-13T00:01:00.000Z",
				expected_head: created.projection.ledger_head,
				draft: draft("src_amend", "same_unit", true),
				source_stdin: {
					...mutation(root).source_stdin!,
					event_id: "src_amend",
					body: Buffer.from("changed source"),
				},
			}),
		);
		expect(
			handleWorkUserPromptSubmit({
				project_root: root,
				client: "codex",
				payload: codexPayload("session-a", "turn-2"),
				now: "2026-08-13T00:01:01.000Z",
			}).status,
		).toBe("briefing_due");
		expect(
			readWorkCursor(state.state_root, cursorB).cursor?.observed_revision,
		).toBe(1);
	});

	it("revalidates Work truth before the prompt cursor CAS", () => {
		const root = projectRoot();
		const sessionId = "prompt-freshness-session";
		const cursorId = seed(root, "codex", sessionId);
		const originalUpdate = workCursorModule.updateWorkCursorAtomic;
		let ledgerAdvanced = false;
		vi.spyOn(workCursorModule, "updateWorkCursorAtomic").mockImplementation(
			(stateRoot, cursor, truth, updatedAt, options) => {
				const updated = originalUpdate(
					stateRoot,
					cursor,
					truth,
					updatedAt,
					options,
				);
				if (!ledgerAdvanced) {
					ledgerAdvanced = true;
					const status = statusWork({ project_root: root, work_id: "wu_hook" });
					appendWorkLedger({
						ledgerPath: status.ledger_path,
						expectedHead: status.projection.ledger_head,
						event: {
							event_id: "evt_prompt_freshness_checkpoint",
							occurred_at: "2026-08-13T00:00:01.000Z",
							kind: "checkpoint_recorded",
							payload: { work_id: "wu_hook" },
						},
					});
				}
				return updated;
			},
		);

		const output = handleWorkUserPromptSubmit({
			project_root: root,
			client: "codex",
			payload: codexPayload(sessionId, "turn-1"),
			now: "2026-08-13T00:00:02.000Z",
		});

		expect(output).toMatchObject({ status: "briefing_due" });
		expect(output.context).toContain("req_a [pending]: Keep hook delivery safe");
		expect(workCursorModule.updateWorkCursorAtomic).toHaveBeenCalledTimes(2);
		expect(
			readWorkCursor(resolveWorkStateRoot(root).state_root, cursorId).cursor,
		).toMatchObject({
			observed_revision: 1,
			last_event_id: "evt_prompt_freshness_checkpoint",
		});
	});

	it("fails open on malformed IDs and never exposes or persists prompt text", () => {
		const root = projectRoot();
		seed(root, "codex", "safe-session");
		const secret = "PROMPT_SECRET_MUST_NOT_SURVIVE_7f9c";
		const secretHash = sha256(secret);
		const log = vi.spyOn(console, "log");
		const error = vi.spyOn(console, "error");
		for (const [client, payload] of [
			["codex", { session_id: "safe-session", prompt: secret }],
			["claude-code", { session_id: "safe-session", prompt: secret }],
			["codex", { session_id: "bad\n", turn_id: "x", prompt: secret }],
		] as const) {
			const output = handleWorkUserPromptSubmit({
				project_root: root,
				client,
				payload,
			});
			expect(output).toMatchObject({
				status: "unavailable",
				context: null,
				cursor_id: null,
				boundary_id: null,
			});
			expect(JSON.stringify(output)).not.toContain(secret);
			expect(JSON.stringify(output)).not.toContain(secretHash);
		}
		const valid = handleWorkUserPromptSubmit({
			project_root: root,
			client: "codex",
			payload: codexPayload("safe-session", "turn-valid", secret),
			now: "2026-08-13T00:00:00.000Z",
		});
		expect(JSON.stringify(valid)).not.toContain(secret);
		expect(JSON.stringify(valid)).not.toContain(secretHash);
		expect(log).not.toHaveBeenCalled();
		expect(error).not.toHaveBeenCalled();
		for (const file of filesUnder(root)) {
			expect(fs.readFileSync(file)).not.toContain(secret);
			expect(fs.readFileSync(file, "utf8")).not.toContain(secretHash);
		}
	});
});

describe("same-turn Work post-tool hook", () => {
	it("rejects a boundary when the cursor switches Work before lock acquisition", () => {
		const root = projectRoot();
		const sessionId = "post-switch-session";
		const cursorId = seed(root, "codex", sessionId);
		const switchedWork = createWork(
			mutation(root, {
				work_id: "wu_switched",
				event_id: "evt_switched_create",
			}),
		);
		const originalMutate = workCursorModule.mutateWorkCursorAtomic;
		let switched = false;
		vi.spyOn(workCursorModule, "mutateWorkCursorAtomic").mockImplementation(
			(stateRoot, targetCursorId, mutator, options) => {
				if (!switched) {
					switched = true;
					const cursor = readWorkCursor(stateRoot, targetCursorId).cursor;
					if (!cursor) throw new Error("expected cursor before switch");
					updateWorkCursorAtomic(
						stateRoot,
						cursor,
						{
							work_id: switchedWork.projection.work_id,
							revision: switchedWork.projection.contract_revision,
							last_event_id: switchedWork.projection.last_event_id,
							projection_hash: switchedWork.projection.projection_hash,
						},
						"2026-08-13T00:00:01.000Z",
						{ expectedCursorRevision: cursor.cursor_revision ?? 0 },
					);
				}
				return originalMutate(stateRoot, targetCursorId, mutator, options);
			},
		);

		const output = handleWorkPostToolBoundary({
			project_root: root,
			client: "codex",
			payload: postToolPayload(sessionId, "turn-1", "tool-1"),
			now: "2026-08-13T00:00:02.000Z",
		});

		expect(output).toMatchObject({
			status: "unavailable",
			reason: "cursor_unavailable",
			context: null,
		});
		expect(
			readWorkCursor(resolveWorkStateRoot(root).state_root, cursorId).cursor,
		).toMatchObject({
			work_id: "wu_switched",
			reconciliation: { meaningful_actions_since_confirmed: 0 },
		});
	});

	it("re-reads Work truth after acquiring the cursor lock", () => {
		const root = projectRoot();
		const sessionId = "post-freshness-session";
		const cursorId = seed(root, "codex", sessionId);
		const originalMutate = workCursorModule.mutateWorkCursorAtomic;
		let amended = false;
		vi.spyOn(workCursorModule, "mutateWorkCursorAtomic").mockImplementation(
			(stateRoot, targetCursorId, mutator, options) => {
				if (!amended) {
					amended = true;
					const current = statusWork({
						project_root: root,
						work_id: "wu_hook",
					});
					amendWork(
						mutation(root, {
							event_id: "evt_post_freshness_amend",
							occurred_at: "2026-08-13T00:00:01.000Z",
							expected_head: current.projection.ledger_head,
							draft: draft("src_post_freshness_amend", "same_unit", true),
							source_stdin: {
								...mutation(root).source_stdin!,
								event_id: "src_post_freshness_amend",
								body: Buffer.from("fresh post-tool requirement"),
							},
						}),
					);
				}
				return originalMutate(stateRoot, targetCursorId, mutator, options);
			},
		);

		const output = handleWorkPostToolBoundary({
			project_root: root,
			client: "codex",
			payload: {
				...postToolPayload(sessionId, "turn-1", "tool-1"),
				events: Array.from({ length: 5 }, (_, index) => ({
					tool_name: "apply_patch",
					tool_use_id: `tool-${index + 1}`,
				})),
			},
			now: "2026-08-13T00:00:02.000Z",
		});

		expect(output).toMatchObject({ status: "briefing_due" });
		expect(output.context).toContain("req_b [pending]: Observe changed Work");
		expect(
			readWorkCursor(resolveWorkStateRoot(root).state_root, cursorId).cursor,
		).toMatchObject({
			observed_revision: 2,
			last_event_id: "evt_post_freshness_amend",
		});
	});

	it("retries a post-tool snapshot when Work advances after projection fold", () => {
		const root = projectRoot();
		const sessionId = "post-fold-freshness-session";
		const cursorId = seed(root, "codex", sessionId);
		const originalFold = workProjectionModule.foldWorkProjection;
		let foldCount = 0;
		let amended = false;
		vi.spyOn(workProjectionModule, "foldWorkProjection").mockImplementation(
			(records, limits) => {
				const projection = originalFold(records, limits);
				foldCount += 1;
				if (!amended && foldCount === 2) {
					amended = true;
					amendWork(
						mutation(root, {
							event_id: "evt_post_fold_amend",
							occurred_at: "2026-08-13T00:00:01.000Z",
							expected_head: projection.ledger_head,
							draft: draft("src_post_fold_amend", "same_unit", true),
							source_stdin: {
								...mutation(root).source_stdin!,
								event_id: "src_post_fold_amend",
								body: Buffer.from("fresh post-fold requirement"),
							},
						}),
					);
				}
				return projection;
			},
		);

		const output = handleWorkPostToolBoundary({
			project_root: root,
			client: "codex",
			payload: {
				...postToolPayload(sessionId, "turn-1", "tool-1"),
				events: Array.from({ length: 5 }, (_, index) => ({
					tool_name: "apply_patch",
					tool_use_id: `tool-${index + 1}`,
				})),
			},
			now: "2026-08-13T00:00:02.000Z",
		});

		expect(output).toMatchObject({ status: "briefing_due" });
		expect(output.context).toContain("req_b [pending]: Observe changed Work");
		expect(
			readWorkCursor(resolveWorkStateRoot(root).state_root, cursorId).cursor,
		).toMatchObject({
			observed_revision: 2,
			last_event_id: "evt_post_fold_amend",
			reconciliation: { meaningful_actions_since_confirmed: 5 },
		});
	});

	it("retries a post-tool snapshot when Work closes after projection fold", () => {
		const root = projectRoot();
		const sessionId = "post-fold-close-session";
		const cursorId = seed(root, "codex", sessionId);
		const created = statusWork({ project_root: root, work_id: "wu_hook" });
		const verified = transitionWork(
			mutation(root, {
				event_id: "evt_verify_before_post_close",
				occurred_at: "2026-08-13T00:00:01.000Z",
				expected_head: created.projection.ledger_head,
				draft: Buffer.from(
					YAML.stringify({
						requirement_id: "req_a",
						status: "verified",
						evidence_refs: ["test:post-close-ready"],
					}),
				),
				source_stdin: undefined,
			}),
		);
		const originalFold = workProjectionModule.foldWorkProjection;
		let foldCount = 0;
		let closed = false;
		vi.spyOn(workProjectionModule, "foldWorkProjection").mockImplementation(
			(records, limits) => {
				const projection = originalFold(records, limits);
				foldCount += 1;
				if (!closed && foldCount === 2) {
					closed = true;
					closeWork({
						project_root: root,
						work_id: "wu_hook",
						event_id: "evt_post_fold_close",
						occurred_at: "2026-08-13T00:00:02.000Z",
						expected_head: verified.projection.ledger_head,
						expected_contract_revision:
							verified.projection.contract_revision,
						expected_contract_hash: verified.projection.contract_hash!,
						draft: Buffer.from(
							YAML.stringify({
								lifecycle: "completed",
								authority: {
									kind: "delegated_objective_completion",
									source_event_id: "src_create",
									authority_ref: "user-request:complete-objective",
								},
								evidence_refs: ["test:post-close-complete"],
							}),
						),
					});
				}
				return projection;
			},
		);

		const output = handleWorkPostToolBoundary({
			project_root: root,
			client: "codex",
			payload: {
				...postToolPayload(sessionId, "turn-1", "tool-1"),
				events: Array.from({ length: 5 }, (_, index) => ({
					tool_name: "apply_patch",
					tool_use_id: `tool-${index + 1}`,
				})),
			},
			now: "2026-08-13T00:00:03.000Z",
		});

		const finalStatus = statusWork({
			project_root: root,
			work_id: "wu_hook",
		});
		const finalCursor = readWorkCursor(
			resolveWorkStateRoot(root).state_root,
			cursorId,
		).cursor;
		expect(output).toMatchObject({ status: "briefing_due" });
		expect(output.context).toContain("This Work is terminal");
		expect(output.context).not.toContain("the same task continues");
		expect(finalStatus.projection.lifecycle).toBe("completed");
		expect(finalCursor).toMatchObject({
			observed_revision: finalStatus.projection.contract_revision,
			last_event_id: "evt_post_fold_close",
			projection_hash: finalStatus.projection.projection_hash,
			reconciliation: { meaningful_actions_since_confirmed: 5 },
		});
		expect(
			finalCursor?.reconciliation?.recent_meaningful_action_boundary_ids,
		).toHaveLength(5);
	});

	it("rolls back and retries when Work advances after the cursor write", () => {
		const root = projectRoot();
		const sessionId = "post-write-freshness-session";
		const cursorId = seed(root, "codex", sessionId);
		const originalMutate = workCursorModule.mutateWorkCursorAtomic;
		let amended = false;
		vi.spyOn(workCursorModule, "mutateWorkCursorAtomic").mockImplementation(
			(stateRoot, targetCursorId, mutator, options) => {
				const mutationResult = originalMutate(
					stateRoot,
					targetCursorId,
					mutator,
					options,
				);
				if (!amended) {
					amended = true;
					const current = statusWork({
						project_root: root,
						work_id: "wu_hook",
					});
					amendWork(
						mutation(root, {
							event_id: "evt_post_write_amend",
							occurred_at: "2026-08-13T00:00:01.000Z",
							expected_head: current.projection.ledger_head,
							draft: draft("src_post_write_amend", "same_unit", true),
							source_stdin: {
								...mutation(root).source_stdin!,
								event_id: "src_post_write_amend",
								body: Buffer.from("fresh post-write requirement"),
							},
						}),
					);
				}
				return mutationResult;
			},
		);

		const output = handleWorkPostToolBoundary({
			project_root: root,
			client: "codex",
			payload: {
				...postToolPayload(sessionId, "turn-1", "tool-1"),
				events: Array.from({ length: 5 }, (_, index) => ({
					tool_name: "apply_patch",
					tool_use_id: `tool-${index + 1}`,
				})),
			},
			now: "2026-08-13T00:00:02.000Z",
		});

		expect(output).toMatchObject({ status: "briefing_due" });
		expect(output.context).toContain("req_b [pending]: Observe changed Work");
		expect(
			readWorkCursor(resolveWorkStateRoot(root).state_root, cursorId).cursor,
		).toMatchObject({
			observed_revision: 2,
			last_event_id: "evt_post_write_amend",
			reconciliation: {
				meaningful_actions_since_confirmed: 5,
				recent_meaningful_action_boundary_ids: expect.any(Array),
			},
		});
		expect(
			readWorkCursor(resolveWorkStateRoot(root).state_root, cursorId).cursor
				?.reconciliation?.recent_meaningful_action_boundary_ids,
		).toHaveLength(5);
	});

	it.each(["apply_patch", "Agent"])("counts each stable %s boundary once and briefs on the fifth action", (toolName) => {
		const root = projectRoot();
		const cursorId = seed(root, "codex", "post-session");
		for (let index = 1; index <= 4; index += 1) {
			expect(
				handleWorkPostToolBoundary({
					project_root: root,
					client: "codex",
					payload: postToolPayload("post-session", "turn-1", `tool-${index}`, toolName),
					now: `2026-08-13T00:00:0${index}.000Z`,
				}),
			).toMatchObject({ status: "not_due", context: null });
		}
		const fifth = handleWorkPostToolBoundary({
			project_root: root,
			client: "codex",
			payload: postToolPayload("post-session", "turn-1", "tool-5", toolName),
			now: "2026-08-13T00:00:05.000Z",
		});
		expect(fifth).toMatchObject({ status: "briefing_due" });
		expect(fifth.context?.length).toBeLessThanOrEqual(8_000);
		expect(fifth.context).toContain("Required retrieval:");

		const duplicate = handleWorkPostToolBoundary({
			project_root: root,
			client: "codex",
			payload: postToolPayload("post-session", "turn-1", "tool-5", toolName),
			now: "2026-08-13T00:00:06.000Z",
		});
		expect(duplicate).toMatchObject({
			status: "not_due",
			reason: "duplicate_boundary",
		});
		const state = readWorkCursor(
			resolveWorkStateRoot(root).state_root,
			cursorId,
		).cursor?.reconciliation;
		expect(state?.meaningful_actions_since_confirmed).toBe(5);
		expect(state?.recent_meaningful_action_boundary_ids).toHaveLength(5);
		expect(state?.injected_unconfirmed).not.toBeNull();
	});

	it("counts distinct batch events, ignores forbidden tools, and has no first-tool resume trigger", () => {
		const root = projectRoot();
		const cursorId = seed(root, "claude-code", "claude-post");
		const first = handleWorkPostToolBoundary({
			project_root: root,
			client: "claude-code",
			payload: {
				session_id: "claude-post",
				prompt_id: "prompt-1",
				events: [
					{ tool_name: "Edit", tool_use_id: "edit-1" },
					{ tool_name: "Write", tool_use_id: "write-1" },
					{ tool_name: "Read", tool_use_id: "read-1" },
				],
			},
			now: "2026-08-13T00:00:01.000Z",
		});
		expect(first).toMatchObject({ status: "not_due", reason: "not_due" });
		expect(
			readWorkCursor(resolveWorkStateRoot(root).state_root, cursorId).cursor
				?.reconciliation,
		).toMatchObject({ meaningful_actions_since_confirmed: 2 });
	});

	it("counts silence from the last injection, only for changed Work, and never retains secrets", () => {
		const root = projectRoot();
		seed(root, "codex", "silence-session");
		expect(
			handleWorkUserPromptSubmit({
				project_root: root,
				client: "codex",
				payload: codexPayload("silence-session", "turn-1"),
				now: "2026-08-13T00:00:00.000Z",
			}).status,
		).toBe("briefing_due");
		const secret = "POST_TOOL_SECRET_91f1";
		const post = (tool: string, now: string) =>
			handleWorkPostToolBoundary({
				project_root: root,
				client: "codex",
				payload: postToolPayload("silence-session", "turn-1", tool),
				now,
			}).status;
		expect(post("tool-same", "2026-08-13T00:30:00.000Z")).toBe("not_due");
		amendWork(
			mutation(root, {
				event_id: "evt_silence_amend",
				occurred_at: "2026-08-13T00:01:00.000Z",
				expected_head: statusWork({ project_root: root, work_id: "wu_hook" })
					.projection.ledger_head,
				draft: draft("src_amend", "same_unit", true),
				source_stdin: {
					...mutation(root).source_stdin!,
					event_id: "src_amend",
					body: Buffer.from("amend"),
				},
			}),
		);
		expect(post("tool-early", "2026-08-13T00:04:59.999Z")).toBe("not_due");
		const due = handleWorkPostToolBoundary({
			project_root: root,
			client: "codex",
			payload: {
				...postToolPayload("silence-session", "turn-1", "tool-secret"),
				tool_input: secret,
				tool_response: secret,
				transcript_path: secret,
			},
			now: "2026-08-13T00:05:00.000Z",
		});
		expect(due.status).toBe("briefing_due");
		expect(JSON.stringify(due)).not.toContain(secret);
		expect(
			fs.readFileSync(
				path.join(
					resolveWorkStateRoot(root).state_root,
					"work-cursors",
					`${deriveWorkHookCursorId("codex", "silence-session")}.yaml`,
				),
				"utf8",
			),
		).not.toContain(secret);
	});

	it("fails open for missing stable IDs and does not onboard an unlinked session", () => {
		const root = projectRoot();
		expect(
			handleWorkPostToolBoundary({
				project_root: root,
				client: "codex",
				payload: { session_id: "x", events: [] },
			}),
		).toMatchObject({ status: "unavailable", context: null });
		expect(
			handleWorkPostToolBoundary({
				project_root: root,
				client: "codex",
				payload: postToolPayload("unlinked", "turn-1", "tool-1"),
			}),
		).toMatchObject({
			status: "unavailable",
			reason: "cursor_unavailable",
			context: null,
		});
	});
});

function filesUnder(root: string): string[] {
	return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
		const target = path.join(root, entry.name);
		return entry.isDirectory() ? filesUnder(target) : [target];
	});
}
