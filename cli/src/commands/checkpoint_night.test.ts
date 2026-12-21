import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import * as speed from "../core/checkpoint_speed.js";
import { CodexStdioAppServerTransport } from "../core/codex_hook_trust.js";
import { nightPath, projectAutopilot, readNight } from "../core/night_state.js";
import { runAutopilot } from "../dispatch/autopilot.js";
import {
	fixture,
	linkWork,
	mutation,
	tempDir,
} from "./checkpoint_fixtures.test-support.js";
import {
	armNight,
	attachNightTerminal,
	decideStop,
	extensionEvidence,
	extensionProgress,
	handleNight,
	queueRecovery,
	recoveryIntent,
	recoveryObserver,
	runNightHook,
	setNightPlan,
} from "./checkpoint_night.js";
import { createWork, transitionWork } from "./work.js";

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
		const head = linkWork(root, session, "codex");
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
		return { ev, state, file: nightPath(session), head };
	}
	function preparePlan() {
		const { ev, state, file, head } = start();
		vi.stubEnv("CODEX_THREAD_ID", ev.session_id);
		vi.stubEnv("ORCA_TERMINAL_HANDLE", "term_1");
		const flags = { "project-root": ev.cwd, ready: "req_a" };
		expect(() => setNightPlan(flags)).toThrow(/new verified/);
		const p = transitionWork(
			mutation(ev.cwd, {
				expected_head: head,
				event_id: "evt_plan",
				occurred_at: "2026-12-01T00:01:00.000Z",
				draft: Buffer.from(
					YAML.stringify({
						requirement_id: "req_a",
						status: "in_progress",
						evidence_refs: ["test:pass:build"],
					}),
				),
				source_stdin: undefined,
			}),
		).projection;
		expect(() => setNightPlan({ ...flags, approval: "req_a" })).toThrow(
			/duplicate/,
		);
		expect(() => setNightPlan({ ...flags, ready: "missing" })).toThrow(
			/ineligible/,
		);
		setNightPlan(flags);
		const planned = readNight(file)!;
		const live = {
			head: p.ledger_head!,
			requirements: p.requirements,
			progress: planned.plan!.progress,
			verified: 0,
			...extensionEvidence(p.requirements),
		};
		return { ev, state, file, flags, planned, live };
	}
	it("binds external wait labels to the exact Work revision and keeps free text blocking", () => {
		const { flags, live, file, ev } = preparePlan();
		const work_id = "fonts";
		const created = createWork(mutation(ev.cwd, { work_id }));
		for (const invalid of [
			"wu_checkpoint:req_a",
			"fonts:unknown",
			"fonts:req_a,fonts:req_a",
			"../fonts:req_a",
		])
			expect(() =>
				setNightPlan({ ...flags, "external-approval": invalid }),
			).toThrow();
		const labels = setNightPlan({
			...flags,
			"external-approval": "fonts:req_a",
		});
		expect(labels).toEqual(["[Work fonts:req_a] 승인 대기"]);
		const check = (message: string) => {
			const state = readNight(file)!;
			queueRecovery(state, message, Date.now(), live.progress, 0, live);
			return state.pending?.planned;
		};
		const message = "테스트 진행 중입니다.\n" + labels[0];
		expect(check(message)).toBe(true);
		for (const extra of [
			" 중입니다.",
			"\n전체 승인 대기",
			"\n의존 대기",
			"\n보류",
			"\n사용자 결정 필요",
		])
			expect(check(message + extra)).toBeUndefined();
		expect(check("req_a 승인 대기")).toBeUndefined();
		transitionWork(
			mutation(ev.cwd, {
				work_id,
				expected_head: created.projection.ledger_head,
				event_id: "evt_external",
				occurred_at: "2026-12-01T00:02:00.000Z",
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
		expect(check(message)).toBeUndefined();
	});
	it("derives a single guarded recheck from new evidence without a lead plan", () => {
		const { state, live, ev } = preparePlan(),
			now = Date.now();
		const report = "검증 대기 1건, 진행 중 2건입니다.\n[night:stop]";
		const extra = (id: string) => ({ ...live.requirements[0], id });
		const partial = {
			...live,
			requirements: [
				...live.requirements,
				extra("req_b"),
				extra("req_c"),
				{ ...extra("req_d"), status: "pending" as const },
			],
		};
		const message = "req_b 승인 대기\nreq_c 의존 대기\n" + report;
		queueRecovery(state, message, now, live.progress, 0, partial);
		expect(state.plan).toMatchObject({
			inferred: true,
			ready: ["req_a"],
			approval: ["req_b"],
			waiting: ["req_c"],
		});
		expect(state.pending).toMatchObject({ planned: true, after: now + 60000 });
		const stop = { ...ev, last_assistant_message: message };
		expect(
			decideStop(state, stop, live.progress, now, 0, partial)?.reason,
		).toContain("재확인 후보: req_a.");
		expect(state.pending).toBeUndefined();
		expect(
			decideStop(state, stop, live.progress, now, 0, partial),
		).toBeUndefined();
		expect(state.reason).toBe("no_verified_progress");
	});
	it("allows only the first promised next step at an unchanged baseline", () => {
		const { state, live, ev } = preparePlan(),
			now = Date.now();
		const snapshot = {
			...live,
			progress: state.progress,
			evidence: state.evidence!,
		};
		const msg = "지금 화면 차이를 확인하겠습니다.";
		for (const text of [
			"선행 작업이 끝나면 확인하겠습니다.",
			"요청 범위를 축소했습니다. 다음에 확인하겠습니다.",
			"지금은 보류하고 나중에 확인하겠습니다.",
		]) {
			const blocked = { ...state };
			queueRecovery(blocked, text, now, state.progress, 0, snapshot);
			expect(blocked.pending).toBeUndefined();
			expect(
				decideStop(
					{ ...state },
					{ ...ev, last_assistant_message: text },
					state.progress,
					now,
					0,
					snapshot,
				),
			).toBeUndefined();
		}
		const next = { ...state };
		queueRecovery(next, msg, now, state.progress, 0, snapshot);
		expect(next.plan?.initial).toBe(true);
		expect(next.pending?.planned).toBe(true);
		expect(
			decideStop(
				next,
				{ ...ev, last_assistant_message: msg },
				state.progress,
				now,
				0,
				snapshot,
			)?.decision,
		).toBe("block");
		for (const test of [
			{ ...state, wakes: 1 },
			{ ...state, holds: 1 },
			{ ...state, checkedProgress: state.progress },
		]) {
			queueRecovery(test, msg, now, state.progress, 0, snapshot);
			expect(test.pending).toBeUndefined();
		}
	});
	it("does not infer permission from a stop, approval, stale evidence or an empty candidate set", () => {
		const { state, live, ev } = preparePlan(),
			now = Date.now();
		for (const msg of [
			"요청대로 멈췄습니다. 검증이 남아 있습니다.",
			"전체 승인 대기",
			"배포할까요?",
			"작업 범위 변경",
			"작업 범위를 변경했습니다.",
			"요청대로 여기서 마치겠습니다.",
			"- req_a 의존 대기\n[night:stop]",
			"한도 초과",
			"req_a 승인 대기\n[night:stop]",
		]) {
			const next = { ...state };
			queueRecovery(next, msg, now, live.progress, 0, live);
			expect(next.pending).toBeUndefined();
			expect(
				decideStop(
					{ ...state },
					{ ...ev, last_assistant_message: msg },
					live.progress,
					now,
					0,
					live,
				),
			).toBeUndefined();
		}
		for (const snapshot of [
			{ ...live, requirements: [] },
			{ ...live, evidence: state.evidence! },
		]) {
			const next = { ...state };
			queueRecovery(next, "진척 보고", now, live.progress, 0, snapshot);
			expect(next.pending).toBeUndefined();
		}
	});
	it("rechecks only explicitly independent active work once after a model stop", async () => {
		const { ev, file, flags } = preparePlan();
		vi.spyOn(speed, "speedLimited").mockResolvedValue(false);
		vi.spyOn(
			CodexStdioAppServerTransport.prototype,
			"readRateLimits",
		).mockResolvedValue({
			rateLimits: { primary: { windowDurationMins: 10080, usedPercent: 10 } },
		});
		const event = {
			...ev,
			last_assistant_message: "다른 항목의 배포는 미완료입니다.\n[night:stop]",
		};
		const result = await runNightHook(event);
		expect(result).toMatchObject({
			decision: "block",
			reason: expect.stringContaining("req_a"),
		});
		expect(readNight(file)?.plan).toBeUndefined();
		expect(() => setNightPlan(flags)).toThrow();
		expect(
			await runNightHook({ ...event, stop_hook_active: true }),
		).toBeUndefined();
		expect(readNight(file)?.reason).toBe("no_verified_progress");
	});
	it("uses the same plan for a fresh Watch transition and rejects stale heads and hard stops", () => {
		const { planned, live, ev, file } = preparePlan();
		const now = Date.now();
		for (const message of [
			"팀 판별은 아직 남아 있습니다.",
			"배포 이미지 대기.\n[night:stop]",
			"[night:stop]",
		]) {
			const next = { ...planned };
			queueRecovery(next, message, now, live.progress, 0, live);
			expect(next.pending).toMatchObject({ planned: true, after: now + 60000 });
		}
		for (const message of [
			"전체 승인 대기",
			"사용자 중단 요청",
			"배포할까요?",
			"한도 초과",
			"stop now",
			"요청대로 여기서 멈추겠습니다.\n[night:stop]",
			"사용자 확인이 있어야 진행할 수 있습니다.",
			"진행하지 않겠습니다.",
			"중단 요청\n[night:stop]",
		]) {
			const next = { ...planned };
			queueRecovery(next, message, now, live.progress, 0, live);
			expect(next.pending).toBeUndefined();
			expect(
				decideStop(
					{ ...planned },
					{ ...ev, last_assistant_message: message },
					live.progress,
					now,
					0,
					live,
				),
			).toBeUndefined();
		}
		const next = { ...planned };
		queueRecovery(next, "[night:stop]", now, live.progress, 0, {
			...live,
			head: "other",
		});
		expect(next.pending).toBeUndefined();
		handleNight({ ...ev, hook_event_name: "Interrupt" });
		expect(readNight(file)?.reason).toBe("interrupted");
	});
	it("hands a pending Watch recheck to the matching Stop hook without double delivery", () => {
		const { planned, live, ev } = preparePlan();
		const now = Date.now(),
			message = "[night:stop]";
		queueRecovery(planned, message, now, live.progress, 0, live);
		expect(planned.pending?.planned).toBe(true);
		expect(
			decideStop(
				planned,
				{ ...ev, last_assistant_message: message },
				live.progress,
				now,
				0,
				live,
			)?.decision,
		).toBe("block");
		expect(planned.pending).toBeUndefined();
		expect(planned.plan).toBeUndefined();
	});
	it("attaches a verified coordinator once without rearming or extending the guard", () => {
		const { root, session } = autoFixture();
		linkWork(root, session, "codex");
		const s = armNight(root, session, "wu_checkpoint", "PT1H");
		const target = {
			root,
			handle: "term",
			sender: "other",
			senderIncarnationId: "s",
			senderPaneKey: "p",
			incarnationId: "i",
			tabId: "t",
			leafId: "l",
			paneKey: "k",
			orcaSessionId: "session",
		};
		expect(() => attachNightTerminal(session, "wrong", target)).toThrow();
		expect(attachNightTerminal(session, s.id, target)).toMatchObject({
			...s,
			terminal: "term",
			binding: expect.any(String),
		});
		expect(() => attachNightTerminal(session, s.id, target)).toThrow();
	});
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
	it("permits only fresh substantive evidence or a resolved blocker at the same verified high", () => {
		const { state } = start();
		const snapshot = (
			refs: string[],
			status:
				| "pending"
				| "blocked"
				| "in_progress"
				| "implemented_unverified" = "in_progress",
		) => ({
			verified: 0,
			...extensionEvidence([{ id: "a", status, evidence_refs: refs }]),
		});
		for (const ref of [
			"test:pass",
			"test:cli-pass",
			"test:pass:integration",
			"artifact:build-1",
		])
			expect(extensionProgress(state, snapshot([ref]))).toBe(true);
		for (const ref of [
			"test:failed",
			"test:failed-pass",
			"artifact:failure:2",
			"artifact:build-cancelled",
			"test:cancelled-pass",
			"new report",
			"test:running",
			"test:one",
		])
			expect(extensionProgress(state, snapshot([ref]))).toBe(false);
		expect(
			extensionProgress(state, snapshot([], "implemented_unverified")),
		).toBe(false);
		state.evidence = snapshot(["test:pass"], "blocked").evidence;
		expect(extensionProgress(state, snapshot(["test:pass"], "pending"))).toBe(
			false,
		);
		expect(extensionProgress(state, snapshot(["test:pass"]))).toBe(true);
		state.extensionAtHigh = 0;
		expect(extensionProgress(state, snapshot(["artifact:new"]))).toBe(false);
		expect(extensionProgress(state, { ...snapshot([]), verified: 1 })).toBe(
			true,
		);
		state.verifiedHigh = 1;
		expect(extensionProgress(state, snapshot(["artifact:new"]))).toBe(false);
		expect(
			extensionProgress(state, { ...snapshot(["artifact:new"]), verified: 1 }),
		).toBe(true);
	});
	it("shares the pressure exception across Stop turns without resetting for a second artifact", async () => {
		const { ev, file, head } = start();
		vi.stubEnv("ORCA_TERMINAL_HANDLE", "term_1");
		vi.spyOn(speed, "speedLimited").mockImplementation(
			async (progressed, root, consume) => {
				expect(root).toBe(ev.cwd);
				if (progressed) consume?.();
				return !progressed;
			},
		);
		vi.spyOn(
			CodexStdioAppServerTransport.prototype,
			"readRateLimits",
		).mockResolvedValue({
			rateLimits: { primary: { windowDurationMins: 10080, usedPercent: 10 } },
		});
		const advance = (n: number, expected_head: string | null) =>
			transitionWork(
				mutation(ev.cwd, {
					expected_head,
					event_id: "evt_progress_" + n,
					occurred_at: "2026-12-01T00:0" + n + ":00.000Z",
					draft: Buffer.from(
						YAML.stringify({
							requirement_id: "req_a",
							status: n === 1 ? "in_progress" : "implemented_unverified",
							evidence_refs: ["artifact:build-" + n],
						}),
					),
					source_stdin: undefined,
				}),
			).projection.ledger_head;
		const next = advance(1, head);
		expect((await runNightHook(ev))?.decision).toBe("block");
		expect(readNight(file)?.extensionAtHigh).toBe(0);
		advance(2, next);
		expect(await runNightHook({ ...ev, turn_id: "t2" })).toBeUndefined();
		expect(readNight(file)?.reason).toBe("token_rate");
	});
	it("does not let a superseded rate check terminate a newer turn", async () => {
		const { ev, file } = start();
		vi.stubEnv("ORCA_TERMINAL_HANDLE", "term_1");
		vi.spyOn(speed, "speedLimited").mockImplementationOnce(async () => {
			handleNight(
				{
					...ev,
					hook_event_name: "UserPromptSubmit",
					prompt: "지금 어디까지 했어?",
				},
				"term_1",
			);
			return true;
		});
		expect(await runNightHook(ev)).toBeUndefined();
		expect(readNight(file)?.reason).toBeUndefined();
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
		vi.spyOn(speed, "speedLimited").mockImplementation(
			async (progressed, _, consume) => {
				if (progressed) consume?.();
				return !progressed;
			},
		);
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
		expect(active.extensionAtHigh).toBeUndefined();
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
		expect(readNight(file)?.reason).toBe("quota_unavailable_or_low");
	});
});
