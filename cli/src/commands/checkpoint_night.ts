import path from "node:path";
import { claimDelivery } from "../core/night_delivery.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { optionalWorkFlag } from "../cli/args.js";
import {
	sampleSpeed,
	seniorReminder,
	speedLimited,
} from "../core/checkpoint_speed.js";
import { readCheckpointSessionState } from "../core/checkpoint_state.js";
import { CodexStdioAppServerTransport } from "../core/codex_hook_trust.js";
import {
	bindNightTerminal,
	handledHandoff,
	observeNightTerminal,
	OrcaReadError,
	recoverNightTerminal,
	wakeNightTerminal,
} from "../core/night_orca.js";
import {
	executionPlan,
	externalWaits,
	planPrompt,
	planReminder,
	waitLabels,
} from "../core/night_plan.js";
import {
	accountHome,
	cancelNight,
	changeNight,
	disableNight,
	heartbeat,
	isWorkCommand,
	type Night,
	nightPath,
	readNight,
} from "../core/night_state.js";
import { readWorkCursor } from "../core/work_cursor.js";
import { readWorkLedger } from "../core/work_ledger.js";
import {
	foldWorkProjection,
	type ProjectedRequirement,
} from "../core/work_projection.js";
import { parseIsoDurationMilliseconds } from "../core/work_reconciliation.js";
import { resolveWorkStateRoot } from "../core/work_storage.js";
import { sha256 } from "../util/hash.js";
import { sessionStateFor, stopWorkReason } from "./checkpoint_hook.js";
import { assertSafeId, workLocations } from "./work_command_input.js";
import { deriveWorkHookCursorId } from "./work_hook.js";

const MAX_HOLDS = 5,
	MAX_WAKES = 4;

const GAP = 15 * 60_000;
export function linkedWork(root: string, session: string, work?: string) {
	const state = resolveWorkStateRoot(root);
	const key = deriveWorkHookCursorId("codex", session);
	const link = readWorkCursor(
		state.state_root,
		key,
		undefined,
		state.worktree_fingerprint,
	);
	if (
		link.status !== "current" ||
		!link.cursor ||
		(work !== undefined && link.cursor.work_id !== work) ||
		link.cursor.client_session_ref !== session
	)
		throw new Error(
			"Link the session first: anamnesis work switch --work " +
				(work ?? "WORK_ID") +
				" --session " +
				key +
				" --client-session-ref " +
				session,
		);
	return link.cursor.work_id;
}
export function nightWork(root: string, session: string, work: string) {
	return actionableWork(root, session, work).progress;
}
function actionableWork(root: string, session: string, work: string) {
	linkedWork(root, session, work);
	const state = resolveWorkStateRoot(root);
	if (
		readCheckpointSessionState(
			state.state_root,
			sessionStateFor(root, session).key,
		)?.paused
	)
		throw new Error("checkpoint paused");
	const locations = workLocations({ project_root: root, work_id: work });
	const p = foldWorkProjection(readWorkLedger(locations.ledgerPath).records);
	if (p.work_id !== work || !p.ledger_head || p.diagnostics.length)
		throw new Error("invalid Work");
	// Only an already active sibling is a candidate when another item is blocked.
	const partial =
		p.progress.blocked > 0 &&
		(p.progress.in_progress > 0 || p.progress.implemented_unverified > 0);
	const reason = stopWorkReason(
		partial ? { ...p, progress: { ...p.progress, blocked: 0 } } : p,
	);
	if (reason) throw new Error(reason);
	if (
		!(
			p.progress.pending +
			p.progress.in_progress +
			p.progress.implemented_unverified
		)
	)
		throw new Error("no actionable requirements");
	// Ignore unrelated repo changes, cursor refreshes and repeated progress notes.
	const progress = sha256(
		JSON.stringify(
			p.requirements.map((r) => [r.id, r.status, r.evidence_refs]),
		),
	);
	return {
		progress,
		head: p.ledger_head,
		requirements: p.requirements,
		verified: p.progress.verified,
		...extensionEvidence(p.requirements),
	};
}

// Evidence refs are opaque strings. Only explicit positive signals count.
export function extensionEvidence(
	requirements: Pick<ProjectedRequirement, "id" | "status" | "evidence_refs">[],
) {
	const refs = new Set<string>(),
		blocked: string[] = [],
		active = new Set<string>();
	for (const r of requirements) {
		if (r.status === "blocked") blocked.push(sha256(r.id));
		if (r.status === "in_progress" || r.status === "implemented_unverified")
			active.add(sha256(r.id));
		for (const ref of r.evidence_refs) {
			if (
				/^(?:artifact:[a-z0-9_./:@-]+|test:(?:[a-z0-9_./:@-]+[-:])?pass(?:ed)?(?::[a-z0-9_./:@-]+)?)$/i.test(
					ref,
				) &&
				!/(?:^|[^a-z])(?:fail(?:ed|ure|ures)?|error|skip(?:ped)?|timeout|pending|cancelled|canceled|aborted|running|not)(?:[^a-z]|$)/i.test(
					ref,
				)
			)
				refs.add(sha256(ref));
		}
	}
	return { evidence: { refs: [...refs], blocked }, active };
}

type Snapshot = ReturnType<typeof actionableWork>;
export function extensionProgress(
	s: Night,
	live: Pick<Snapshot, "verified" | "evidence" | "active">,
) {
	if (s.verifiedHigh === undefined || live.verified < s.verifiedHigh)
		return false;
	if (live.verified > s.verifiedHigh) return true;
	// Legacy sessions establish their baseline on the next successful hold or wake.
	if (!s.evidence || s.extensionAtHigh === s.verifiedHigh) return false;
	const seen = new Set(s.evidence.refs);
	return (
		live.evidence.refs.some((ref) => !seen.has(ref)) ||
		s.evidence.blocked.some((id) => live.active.has(id))
	);
}

function recordExtension(
	s: Night,
	live: Snapshot,
	pressure: boolean,
	previousHigh = s.verifiedHigh,
) {
	if (pressure && live.verified === previousHigh)
		s.extensionAtHigh = live.verified;
	s.evidence = live.evidence;
	s.verifiedHigh = Math.max(s.verifiedHigh ?? 0, live.verified);
}

export function armNight(
	root: string,
	session: string,
	work: string,
	duration: string,
	terminal?: string,
	automatic = false,
	binding?: string,
	recoveredId?: string,
) {
	assertSafeId(work, "work");
	assertSafeId(session, "session");
	const ms = parseIsoDurationMilliseconds(duration);
	if (ms < 60_000 || ms > 12 * 3600_000)
		throw new Error("Autopilot duration must be PT1M to PT12H");
	const { progress, verified, evidence } = actionableWork(root, session, work);
	const state: Night = {
		accountHome: accountHome(),
		root,
		work,
		id: randomUUID(),
		binding,
		until: Date.now() + ms,
		terminal,
		verifiedHigh: verified,
		evidence,
		holds: 0,
		wakes: 0,
		progress,
		stalled: 0,
	};
	const file = nightPath(session);
	return changeNight(file, (old) => {
		if (recoveredId && old?.id !== recoveredId)
			throw new Error("Autopilot changed during terminal verification");
		if (automatic && (old || fs.existsSync(file + ".off")))
			throw new Error("Autopilot already configured");
		if (old && (old.root !== root || old.accountHome !== accountHome()))
			throw new Error("Autopilot scope changed");
		if (old && !old.reason && old.until > Date.now())
			throw new Error(
				"Autopilot already active; use anamnesis autopilot off first",
			);
		if (!automatic) fs.rmSync(file + ".off", { force: true });
		return [state, state];
	});
}

export function nightPrompt(s: Night) {
	return (
		`Autopilot Work ${s.work}만 확인해. 진행 질문에는 중간 메시지로 답해. 하위 작업마다 검증 근거를 Work에 남기고, 같은 Work에서 지금 권한으로 가능한 다음 항목을 다시 확인해 끝까지 이어가. 자체 수정 가능한 오류는 원인을 고치고 다시 시험해. 별도 점검 타이머·반복 조회·승인 우회 금지. 막힌 항목과 그 의존 작업은 건드리지 마. 독립적으로 계속할 수 있는 항목이 없거나 전체 승인 대기·중단 요청·한도 경고가 있으면 멈춰. [checkpoint] ${seniorReminder} ${planReminder} 완료하거나 멈춰야 하면 마지막 줄에 [night:stop]을 써.` +
		(s.terminal
			? " 계속할 수 있는 미완료 작업이 남았는데 이번 응답을 끝내야 할 때만 마지막 줄에 [night:continue]를 써."
			: "")
	);
}
export interface NightEvent {
	hook_event_name: string;
	session_id: string;
	turn_id?: string;
	cwd?: string;
	stop_hook_active?: boolean;
	last_assistant_message?: string;
	agent_id?: string;
	agent_type?: string;
	tool_input?: { command?: unknown; cmd?: unknown };
	prompt?: string;
}
// Match the entire input. Unknown requests may change or revoke the scope.
function isProgressCheck(input?: string) {
	if (!input || input.length > 120) return false;
	const query = input
		.trim()
		.replace(/[?？.！!]+$/u, "")
		.trim();
	if (/^왜\s*(?:또\s*)?멈(?:춤|췄어|췄나요|췄냐)$/u.test(query)) return true;
	if (
		/^(?:(?:what[’']s the |what is the )?(?:current )?(?:status|progress)(?: update)?|how[’']s it going)$/iu.test(
			query,
		)
	)
		return true;
	const ko = query
		.replace(/\s+/gu, "")
		.replace(/^(지금|현재)/u, "")
		.replace(/^작업/u, "");
	return (
		/^(?:어디까지(?:했어|했냐|됐어|했나요|진행됐어|왔어)|잘되고있(?:어|냐)|어떻게(?:됐어|되고있어|진행되고있어)|뭐(?:해|하고있어|하는중이야)|얼마나남았어)$/u.test(
			ko,
		) ||
		/^(?:진행(?:상황|상태|률|율)|현황|상태)(?:좀)?(?:알려줘(?:요)?|어때|보고해|보여줘|어떻게돼)?$/u.test(
			ko,
		)
	);
}
// Keep punctuation outside links, including a trailing question mark.
function asksQuestion(message: string) {
	return /[?？]/u.test(
		message.replace(/https?:\/\/[^\s<>()\x60]+(?<![?？])/giu, ""),
	);
}
// Only a question about continuing the already linked task is optional.
const continueQuestion =
	/^(?:계속|이어서|다음 (?:작업|단계|검사|검증)(?:을|를)?) (?:진행할까요|이어갈까요|할까요)[?？]$/u;
function needsAnswer(message: string) {
	return asksQuestion(message.replace(continueQuestion, ""));
}
const waiting =
	/여기서 중단|중지 요청|승인해 주|중단 요청|waiting for CI|\[night:stop\]|(?:승인|허가|사용자 (?:결정|입력|확인)|권한|답변|응답)(?:이|가|을|를)?\s*(?:대기|필요|요청|기다)|(?:한도|예산)\s*(?:도달|소진|초과)|(?:need|awaiting|waiting for|requires?)\b.{0,35}\b(?:approval|permission|confirmation|input)|usage limit/iu;
function waitSource(root: string, work: string) {
	const locations = workLocations({ project_root: root, work_id: work });
	const p = foldWorkProjection(readWorkLedger(locations.ledgerPath).records);
	if (
		p.work_id !== work ||
		!p.ledger_head ||
		p.lifecycle !== "open" ||
		p.conflicts.length ||
		p.diagnostics.length
	)
		throw new Error("Invalid external Work");
	return {
		repository: sha256(fs.realpathSync(locations.stateRoot)),
		revision: p.ledger_head,
		requirements: p.requirements,
	};
}

export function currentWaits(s: Night) {
	const waits = s.plan?.external;
	if (!waits?.length) return true;
	const revisions = new Map<string, ReturnType<typeof waitSource>>();
	try {
		for (const w of waits) {
			const source = revisions.get(w.work) ?? waitSource(s.root, w.work);
			revisions.set(w.work, source);
			if (
				w.work === s.work ||
				source.repository !== w.repository ||
				source.revision !== w.revision
			)
				return false;
		}
		return true;
	} catch {
		return false;
	}
}

export function setNightPlan(flags: Record<string, string | boolean>) {
	const session =
		optionalWorkFlag(flags, "session") ?? process.env.CODEX_THREAD_ID;
	if (
		!session ||
		(process.env.CODEX_THREAD_ID && session !== process.env.CODEX_THREAD_ID)
	)
		throw new Error("Use the current Codex thread");
	const root = fs.realpathSync(
		optionalWorkFlag(flags, "project-root") ?? process.cwd(),
	);
	return changeNight(nightPath(session), (s) => {
		if (
			!s ||
			s.reason ||
			s.pending ||
			s.expecting ||
			s.until <= Date.now() ||
			s.root !== root ||
			s.accountHome !== accountHome() ||
			(s.terminal &&
				process.env.ORCA_TERMINAL_HANDLE &&
				s.terminal !== process.env.ORCA_TERMINAL_HANDLE)
		)
			throw new Error("No available guard for this session");
		const live = actionableWork(root, session, s.work);
		if (s.checkedProgress === live.progress || !extensionProgress(s, live))
			throw new Error(
				"A new verified result, artifact, passing test or resolved blocker is required",
			);
		s.plan = executionPlan(flags, live.requirements, live.head, live.progress);
		const waits = externalWaits(flags, s.work, (work) =>
			waitSource(root, work),
		);
		if (waits.length) s.plan.external = waits;
		return [s, waitLabels(s.plan)];
	});
}

// A report can precede the first artifact. Spend at most the first attempt
// on an explicit next step at the unchanged baseline, never on a stop marker.
function initialCheck(s: Night, live: Snapshot) {
	return (
		s.holds === 0 &&
		s.wakes === 0 &&
		s.stalled === 0 &&
		!s.checkedProgress &&
		s.progress === live.progress &&
		s.verifiedHigh === live.verified
	);
}
function eligiblePlan(s: Night, live: Snapshot) {
	if (!currentWaits(s)) return false;
	return (
		extensionProgress(s, live) || (s.plan?.initial && initialCheck(s, live))
	);
}

// The ledger supplies candidates, never authorization. Keep explicit plans
// authoritative, including stale ones, and share the same delivery checks.
function inferPlan(s: Night, message: string, live?: Snapshot) {
	if (
		s.plan ||
		/(?:^|\n)\[night:continue\]$/u.test(message) ||
		s.pending ||
		s.expecting ||
		!live ||
		s.checkedProgress === live.progress
	)
		return;
	const initial = !extensionProgress(s, live);
	if (
		initial &&
		!(
			initialCheck(s, live) &&
			/(?:^|[.\n]\s*)(?:지금|바로|즉시|이어서) [^\n.!?]{0,100}(?:확인|검증|진행|이어가|점검|계속|재개|수정)(?:하|해 보|해보)?겠습니다[.!]?$/u.test(
				message,
			) &&
			!message.includes("[night:stop]")
		)
	)
		return;
	const ready: string[] = [],
		approval: string[] = [],
		waitingIds: string[] = [];
	const labels = new Set(message.split("\n").map((line) => line.trim()));
	for (const r of live.requirements) {
		if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(r.id)) return;
		if (labels.has(r.id + " 승인 대기")) approval.push(r.id);
		else if (labels.has(r.id + " 의존 대기")) waitingIds.push(r.id);
		else if (
			r.status === "in_progress" ||
			r.status === "implemented_unverified"
		)
			ready.push(r.id);
	}
	if (!ready.length || approval.length > 64 || waitingIds.length > 64) return;
	const plan = {
		inferred: true,
		initial,
		head: live.head,
		progress: live.progress,
		ready: ready.slice(0, 64),
		approval,
		waiting: waitingIds,
	};
	s.plan = plan;
}

function halted(message: string) {
	const body = message.replace(/(?:^|\n)\[night:stop\]$/u, "");
	return /중단|중지|멈|그만|보류|취소|정지|하지\s*(?:마|말)|진행하지|여기까지|종료 요청|한도 초과|(?:전체|모두|모든 작업|전부)\s*(?:완료|대기|종료)|작업을 종료|작업 종료|범위(?:를|가)?\s*(?:변경|바꿔|바꾸|바뀌|축소|조정|확대)|(?:되면|나면|하면|받으면|경우에|다음에|나중에|이후에|끝난 뒤|완료 후|통과 후|필요 시|보류)|(?:승인|허락|동의|권한|응답)\s*(?:후|필요|요청)|여기서\s*(?:마치|마무리|끝)|요청대로\s*(?:종료|마치)|진행 금지|\b(stop|cancel|pause|interrupt|halt|abort|quit|suspend|do not|don.t|completed all)\w*\b/iu.test(
		body,
	);
}

// A final model marker is not a user cancellation. Only a fresh, scoped
// declaration can supersede it. Unknown authority or a new question wins.
function plannedRecheck(s: Night, message: string, live?: Snapshot) {
	const plan = s.plan;
	if (
		!plan ||
		!live ||
		plan.head !== live.head ||
		plan.progress !== live.progress ||
		s.checkedProgress === live.progress ||
		!eligiblePlan(s, live)
	)
		return false;
	// Only exact per-item labels can qualify an approval or dependency wait.
	const labels = new Set(waitLabels(plan));
	const body = message
		.replace(/(?:^|\n)\[night:stop\]$/u, "")
		.split("\n")
		.filter((line) => !labels.has(line.trim()))
		.join("\n")
		.trim();
	return (
		!!message &&
		!halted(message) &&
		!waiting.test(body) &&
		!/의존\s*대기/u.test(body) &&
		!needsAnswer(body) &&
		!/중단|중지|멈|정지|종료 요청|사용자|결정|확인 필요|진행하지|하지 않|불가|없습니다|해주세요|주세요|주십시오|그만|취소|보류|한도|허락|승인|동의|권한|답변 필요|전체 대기|응답 대기|입력 대기|기다|차단|진행 불가|하지 마|요청하신 대로 종료|\b(stop|cancel|pause|blocked|waiting|interrupt|approval|permission|limit|halt|hold|abort|quit|cease|suspend|refuse|cannot|denied|confirmation|input)\w*\b/iu.test(
			body,
		)
	);
}

function reserve(file: string, s: Night, live: Snapshot, plan?: Night["plan"]) {
	const ledger = workLocations({
		project_root: s.root,
		work_id: s.work,
	}).ledgerPath;
	return claimDelivery(
		path.dirname(file),
		ledger,
		s.work,
		live.requirements,
		plan?.ready,
	);
}

export function decideStop(
	s: Night,
	ev: NightEvent,
	progress: string,
	now: number,
	verified?: number,
	live?: Snapshot,
	onPlan?: (plan: Night["plan"]) => void,
) {
	const message = ev.last_assistant_message?.trim();
	if (message && ev.turn_id) inferPlan(s, message, live);
	if (s.plan) {
		if (!message || !ev.turn_id || !plannedRecheck(s, message, live)) {
			s.reason = "plan_stale_or_stopped";
			return;
		}
		if (s.holds >= MAX_HOLDS) {
			s.reason = "hold_limit";
			return;
		}
		if (
			s.pending &&
			(!s.pending.planned || s.pending.digest !== sha256(message))
		) {
			s.reason = "plan_stale_or_stopped";
			return;
		}
		// A late Stop hook takes over the same pending Watch observation.
		s.pending = undefined;
		onPlan?.(s.plan);
		const reason = planPrompt(s.plan);
		s.checkedProgress = progress;
		s.plan = undefined;
		s.progress = progress;
		s.turn = sha256(ev.turn_id);
		s.verifiedAtHold = verified;
		s.holds++;
		return { decision: "block", reason };
	}
	if (s.checkedProgress === progress) {
		s.reason = "no_verified_progress";
		return;
	}
	if (
		!message ||
		!ev.turn_id ||
		halted(message) ||
		/의존\s*대기/u.test(message) ||
		needsAnswer(message) ||
		(continueQuestion.test(message) && !recoveryIntent(message)) ||
		waiting.test(message)
	) {
		s.reason = "stop_or_question";
		return;
	}
	const turn = sha256(ev.turn_id);
	if (s.turn === turn && (s.pending || ev.stop_hook_active !== true)) return;
	const handoff = /(?:^|\n)\[night:continue\]$/.test(message);
	const advanced =
		s.turn === turn &&
		ev.stop_hook_active &&
		!handoff &&
		verified !== undefined &&
		s.verifiedAtHold !== undefined &&
		verified > s.verifiedAtHold;
	if ((s.turn !== turn && !ev.stop_hook_active) || advanced) {
		s.verifiedAtHold = verified;
		s.turn = turn;
		s.expecting = undefined;
		if (s.holds >= MAX_HOLDS) {
			s.reason = "hold_limit";
			return;
		}
		s.holds++;
		return { decision: "block", reason: nightPrompt(s) };
	}
	if (
		s.terminal &&
		s.turn === turn &&
		!handoff &&
		verified !== undefined &&
		recoveryIntent(message)
	) {
		queueRecovery(s, message, now, progress, verified, live);
		return;
	}
	if (!s.terminal || s.turn !== turn || !handoff) {
		s.reason = "stop";
		return;
	}
	s.stalled = progress === s.progress ? s.stalled + 1 : 0;
	s.progress = progress;
	if (s.stalled >= 2 || s.wakes >= MAX_WAKES) {
		s.reason = "retry_limit";
		return;
	}
	if (now + GAP >= s.until) {
		s.reason = "window_ending";
		return;
	}
	s.pending = { digest: sha256(message), after: now + GAP };
}

export function handleNight(
	ev: NightEvent,
	terminal = process.env.ORCA_TERMINAL_HANDLE,
	onHold?: (state: Night, live: Snapshot, plan?: Night["plan"]) => void,
) {
	if (!ev.session_id || ev.agent_id || ev.agent_type) return;
	const file = nightPath(ev.session_id);
	if (!fs.existsSync(file)) return;
	const before = readNight(file);
	if (!before || before.reason) return;
	try {
		return changeNight<ReturnType<typeof decideStop>>(file, (old) => {
			if (!old) throw new Error("night missing");
			if (old.id !== before.id || old.reason) return [old, undefined];
			old.hookGeneration = (old.hookGeneration ?? 0) + 1;
			heartbeat(file, old, "hook");
			const s = old,
				now = Date.now();
			if (now >= s.until) s.reason = "expired";
			else if (ev.hook_event_name === "Interrupt") s.reason = "interrupted";
			else if (
				ev.hook_event_name === "UserPromptSubmit" &&
				(!isProgressCheck(ev.prompt) || s.expecting)
			) {
				if (
					s.expecting &&
					s.expecting >= now &&
					terminal === s.terminal &&
					ev.prompt?.trim() ===
						`You have 1 orchestration message. Run orca orchestration check --terminal ${terminal}.`
				)
					s.expecting = undefined;
				else s.reason = "new_input";
			} else if (
				ev.hook_event_name === "Stop" ||
				ev.hook_event_name === "UserPromptSubmit"
			) {
				try {
					if (
						s.accountHome !== accountHome() ||
						!ev.cwd ||
						fs.realpathSync(ev.cwd) !== s.root ||
						(s.terminal && terminal !== s.terminal)
					)
						s.reason = "scope_changed";
					else {
						const live = actionableWork(s.root, ev.session_id, s.work);
						if (ev.hook_event_name === "Stop") {
							const { progress, verified } = live;
							let plan: Night["plan"];
							const result = decideStop(
								s,
								ev,
								progress,
								now,
								verified,
								live,
								(selected) => {
									plan = selected;
								},
							);
							if (result) onHold?.({ ...s }, live, plan);
							if (result)
								s.verifiedHigh = Math.max(s.verifiedHigh ?? 0, verified);
							return [s, result];
						}
						// A progress question supersedes any queued delivery, never its budget.
						if (s.pending)
							s.discarded = { at: now, reason: "progress_question" };
						s.pending = undefined;
						s.plan = undefined;
					}
				} catch {
					s.reason = "work_unavailable";
				}
			}
			return [s, undefined];
		});
	} catch (e) {
		cancelNight(file, before.id);
		throw e;
	}
}
export async function runNightHook(ev: NightEvent) {
	if (!ev.session_id || ev.agent_id || ev.agent_type) return;
	const file = nightPath(ev.session_id);
	const before = readNight(file);
	if (!before) {
		if (fs.existsSync(file + ".off")) return;
		if (ev.hook_event_name === "Interrupt") {
			disableNight(file);
			return;
		}
		if (
			ev.hook_event_name !== "PostToolUse" ||
			!ev.cwd ||
			!isWorkCommand(ev.tool_input)
		)
			return;
		try {
			const root = fs.realpathSync(ev.cwd);
			armNight(
				root,
				ev.session_id,
				linkedWork(root, ev.session_id),
				"PT8H",
				undefined,
				true,
			);
		} catch {
			/* Unlinked, paused, blocked or concurrently armed Work. */
		}
		return;
	}
	if (ev.hook_event_name === "PostToolUse") return;
	if (before.reason) return;
	let hold: { state: Night; live: Snapshot; plan?: Night["plan"] } | undefined;
	const result = handleNight(ev, undefined, (state, live, plan) => {
		hold = { state, live, plan };
	});
	const status =
		ev.hook_event_name === "UserPromptSubmit" && isProgressCheck(ev.prompt);
	if (!result && !status) return;
	if (status) {
		const active = readNight(file);
		if (!active || active.id !== before.id || active.reason) return;
	}
	const generation =
		hold?.state.hookGeneration ?? (before.hookGeneration ?? 0) + 1;
	function stopCurrent(reason: string) {
		changeNight(file, (current) => {
			if (!current) throw new Error("night missing");
			if (
				current.id === before?.id &&
				current.hookGeneration === generation &&
				!current.reason
			)
				current.reason = reason;
			return [current, undefined];
		});
	}
	let pressure = false;
	// A status reply consumes no extension. Absolute caps and quota still apply.
	const advanced =
		status || (!!hold && extensionProgress(hold.state, hold.live));
	if (
		await speedLimited(advanced, before.root, () => {
			pressure = true;
		})
	) {
		stopCurrent("token_rate");
		return;
	}
	if (!(await quotaSafe(status ? 1200 : 3000))) {
		stopCurrent("quota_unavailable_or_low");
		return;
	}
	const reservation = hold;
	if (reservation) {
		return changeNight(file, (current) => {
			if (!current) throw new Error("night missing");
			if (
				current.id !== before.id ||
				current.reason ||
				Date.now() >= current.until ||
				current.plan ||
				current.hookGeneration !== reservation.state.hookGeneration
			)
				return [current, undefined];
			try {
				const live = actionableWork(current.root, ev.session_id, current.work);
				if (
					live.head !== reservation.live.head ||
					!currentWaits({ ...current, plan: reservation.plan })
				) {
					current.reason = "plan_stale_or_stopped";
					return [current, undefined];
				}
				if (!reserve(file, current, live, reservation.plan)) {
					current.reason = "duplicate_progress";
					return [current, undefined];
				}
			} catch {
				current.reason = "work_unavailable";
				return [current, undefined];
			}
			recordExtension(
				current,
				reservation.live,
				pressure,
				reservation.state.verifiedHigh,
			);
			return [current, result];
		});
	}
	const current = readNight(file);
	if (
		current?.id === before.id &&
		current.hookGeneration === generation &&
		!current.reason &&
		Date.now() < current.until
	)
		return status
			? {
					decision: undefined,
					hookSpecificOutput: {
						hookEventName: "UserPromptSubmit",
						additionalContext:
							"진행 상황을 중간 메시지로 짧게 답하고, 중단·승인·한도 조건을 지키며 연결된 Work에서 가능한 다음 항목을 계속 진행해.",
					},
				}
			: result;
}

export async function quotaSafe(timeoutMs = 3000) {
	const client = new CodexStdioAppServerTransport({
		cwd: os.homedir(),
		timeoutMs,
	});
	try {
		const { rateLimits } = (await client.readRateLimits()) as {
			rateLimits: Record<
				string,
				{ windowDurationMins: number; usedPercent: number; resetsAt?: number }
			>;
		};
		const windows = [rateLimits.primary, rateLimits.secondary].filter(Boolean);
		return (
			windows.some((w) => w.windowDurationMins === 10080) &&
			windows.every(
				(w) =>
					typeof w.usedPercent === "number" &&
					w.usedPercent >= 0 &&
					w.usedPercent < 70 &&
					(!w.resetsAt || w.resetsAt * 1000 > Date.now()),
			)
		);
	} catch {
		return false;
	} finally {
		await client.close();
	}
}

// Missing-hook recovery requires positive continuation intent and a fresh
// observed transition. Unknown messages never constitute consent.
export function recoveryIntent(message: string) {
	if (
		!message ||
		needsAnswer(message) ||
		waiting.test(message) ||
		/주세요|주십시오|정해|선택해|중단|중지|멈|불가|필요합니다|없습니다|금지|실패했습니다|하지 않|안 됩니다|정지|그만|보류|대기|기다|승인|허가|한도|차단|막혔|취소|하지 마|종료|사용자|답변|동의|허락|결정|회신|하면|되면|받으면|주시면|경우|확인해 주|입력 필요|\b(stop|cancel|pause|blocked|waiting|interrupt|approval|permission|limit|halt|hold)\w*\b/iu.test(
			message,
		)
	)
		return false;
	return (
		continueQuestion.test(message) ||
		remainingReport(message) ||
		/(?:^|\n)\[night:continue\]$|(?:^|[.\n]\s*)(?:(?:계속|이어서)|(?:다음|남은) (?:작업을|단계를|검사를|검증을|항목을|테스트를)) (?:바로 |계속 )?(?:진행할게요?|진행하겠습니다|진행합니다|이어갈게요?|이어가겠습니다)[.!]?$/u.test(
			message,
		)
	);
}
// A concrete remaining-work report can accompany new evidence before verification.
function remainingReport(message: string) {
	return /(?:작업|검증|테스트|확인|항목|검사)(?:은|는|이|가)?\s*(?:아직\s*)?남아\s*있습니다[.!]?$/u.test(
		message,
	);
}
type Observation = ReturnType<typeof observeNightTerminal>;
export function recoveryObserver() {
	let prior: { generation: number; digest?: string; at: number } | undefined;
	return (s: Night, obs: Observation | undefined, now: number) => {
		const prev = prior;
		prior = undefined;
		if (
			!obs ||
			s.pending ||
			s.expecting ||
			s.reason ||
			!s.terminal ||
			now >= s.until
		)
			return;
		const generation = s.hookGeneration ?? 0;
		if (obs.working) {
			prior = { generation, digest: obs.digest, at: now };
			return;
		}
		if (
			!prev ||
			prev.generation !== generation ||
			now - prev.at > 60000 ||
			now < prev.at ||
			prev.digest === sha256(obs.message)
		)
			return;
		return obs.message;
	};
}
export function queueRecovery(
	s: Night,
	message: string,
	now: number,
	progress: string,
	verified: number,
	live?: Snapshot,
) {
	inferPlan(s, message, live);
	const planned = plannedRecheck(s, message, live);
	if (s.plan && !planned) {
		s.reason = "plan_stale_or_stopped";
		return;
	}
	if (s.checkedProgress === progress) {
		s.reason = "no_verified_progress";
		return;
	}
	if (
		!planned &&
		(halted(message) ||
			/의존\s*대기/u.test(message) ||
			!recoveryIntent(message))
	) {
		s.reason = "stop_or_question";
		return;
	}
	const quick =
		planned || remainingReport(message) || continueQuestion.test(message);
	const explicit = /(?:^|\n)\[night:continue\]$/.test(message);
	if (
		!planned &&
		!explicit &&
		!(
			quick &&
			progress !== s.progress &&
			s.verifiedHigh !== undefined &&
			verified >= s.verifiedHigh
		) &&
		(s.verifiedHigh === undefined || verified <= s.verifiedHigh)
	) {
		s.reason = "no_verified_progress";
		return;
	}
	if (!s.plan?.initial) s.stalled = progress === s.progress ? s.stalled + 1 : 0;
	if (s.stalled >= 2 || s.wakes >= MAX_WAKES) {
		s.reason = "retry_limit";
		return;
	}
	const delayMs = quick ? 60_000 : GAP;
	if (now + delayMs >= s.until) {
		s.reason = "window_ending";
		return;
	}
	s.progress = progress;
	s.pending = {
		digest: sha256(message),
		after: now + delayMs,
		...(planned ? { planned: true } : {}),
	};
}
export async function runNight(
	root: string,
	session: string,
	work: string,
	duration: string,
	terminal?: string,
) {
	const recovered = terminal
		? undefined
		: recoverNightTerminal(root, session, work);
	const target = terminal
		? bindNightTerminal(root, terminal)
		: recovered?.target;
	const initial = armNight(
		root,
		session,
		work,
		duration,
		target?.handle,
		false,
		target ? sha256(JSON.stringify(target)) : undefined,
		recovered?.id,
	);
	console.log(JSON.stringify(initial));
	if (target) await watchNight(session, initial, target);
}
// Explicit coordinator attachment never resets the guard's budget or deadline.
export function attachNightTerminal(
	session: string,
	id: string,
	target: ReturnType<typeof bindNightTerminal>,
) {
	return changeNight(nightPath(session), (s) => {
		if (
			!s ||
			s.id !== id ||
			s.accountHome !== accountHome() ||
			s.root !== target.root ||
			s.reason ||
			s.terminal ||
			s.binding ||
			s.until <= Date.now() ||
			s.pending ||
			s.expecting !== undefined
		)
			throw new Error("Guard not available for attachment");
		actionableWork(s.root, session, s.work);
		s.terminal = target.handle;
		s.binding = sha256(JSON.stringify(target));
		return [s, s];
	});
}
export async function watchNight(
	session: string,
	initial: Night,
	target: ReturnType<typeof bindNightTerminal>,
) {
	if (import.meta.url.endsWith(".ts"))
		return watchLoop(session, initial, target);
	const { supervise } = await import("../core/night_supervisor.js");
	return supervise({ session, initial, target });
}
function samePending(s: Night, current: Night) {
	return (
		current.id === s.id &&
		!current.reason &&
		!current.expecting &&
		current.hookGeneration === s.hookGeneration &&
		!!current.pending &&
		current.pending.digest === s.pending?.digest &&
		current.pending.after === s.pending.after
	);
}
function discardPending(
	current: Night,
	status: Observation | undefined,
	observe: ReturnType<typeof recoveryObserver>,
	failure?: string,
) {
	const now = Date.now();
	current.pending = undefined;
	current.plan = undefined;
	current.discarded = {
		at: now,
		reason: !status
			? "read_error"
			: status.working
				? "working"
				: "reply_changed",
	};
	if (failure) current.reason = failure;
	else if (
		status &&
		!status.working &&
		(halted(status.message) ||
			waiting.test(status.message) ||
			needsAnswer(status.message))
	)
		current.reason = "stop_or_question";
	observe(current, status?.working ? status : undefined, now);
}
export async function checkPending(
	file: string,
	s: Night,
	target: ReturnType<typeof bindNightTerminal>,
	observe: ReturnType<typeof recoveryObserver>,
	pause: (ms: number) => Promise<void> = delay,
) {
	let status: Observation | undefined;
	let failure: string | undefined;
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			status = observeNightTerminal(target);
			heartbeat(file, s, "watch");
			break;
		} catch (error) {
			observe(s, undefined, Date.now());
			if (!(error instanceof OrcaReadError)) {
				failure = "terminal_changed_or_failed";
				break;
			}
			if (attempt === 2) {
				failure = "watch_read_failed";
				break;
			}
			await pause(2000 * (attempt + 1));
			const latest = readNight(file);
			if (!latest || !samePending(s, latest) || Date.now() >= latest.until)
				return false;
		}
	}
	if (status && !status.working && sha256(status.message) === s.pending?.digest)
		return true;
	changeNight(file, (current) => {
		if (!current) throw new Error("night missing");
		if (samePending(s, current)) {
			discardPending(current, status, observe, failure);
		}
		return [current, null];
	});
	return false;
}
export async function watchLoop(
	session: string,
	initial: Night,
	target: ReturnType<typeof bindNightTerminal>,
) {
	const file = nightPath(session);
	const { root, work } = initial;
	if (
		!initial.terminal ||
		initial.binding !== sha256(JSON.stringify(target)) ||
		target.handle !== initial.terminal ||
		target.root !== root ||
		initial.accountHome !== accountHome()
	)
		throw new Error("Watcher scope mismatch");
	actionableWork(root, session, work);
	const observe = recoveryObserver();

	let nextSample = 0;
	while (true) {
		const s = readNight(file);
		if (!s || s.id !== initial.id || s.reason || Date.now() >= s.until) {
			console.log(s?.reason ?? "expired or replaced");
			return;
		}
		if (Date.now() >= nextSample) {
			nextSample = Date.now() + 60_000;
			await sampleSpeed().catch(() => undefined);
		}
		if (s.pending && Date.now() >= s.pending.after - GAP + 60000) {
			if (!(await checkPending(file, s, target, observe))) continue;
		}
		if (!s.pending && !s.expecting) {
			let observation: Observation | undefined;
			try {
				observation = observeNightTerminal(target);
				heartbeat(file, s, "watch");
			} catch {
				/* unknown breaks the observation chain */
			}
			const message = observe(s, observation, Date.now());
			if (message) {
				changeNight(file, (current) => {
					if (!current || current.id !== initial.id)
						throw new Error("night replaced");
					if (
						!current.reason &&
						!current.pending &&
						!current.expecting &&
						current.hookGeneration === s.hookGeneration &&
						current.accountHome === accountHome()
					) {
						try {
							const live = actionableWork(root, session, work);
							queueRecovery(
								current,
								message,
								Date.now(),
								live.progress,
								live.verified,
								live,
							);
						} catch {
							current.reason = "work_unavailable";
						}
					}
					return [current, null];
				});
				continue;
			}
		} else observe(s, undefined, Date.now());
		// An already open client may have no prompt hook. After a confirmed
		// delivery, observe the same bound terminal working before tracking its next stop.
		if (
			s.receipt &&
			s.expecting &&
			!s.hookGeneration &&
			Date.now() <= s.expecting
		) {
			try {
				const active = observeNightTerminal(target);
				if (active.working && handledHandoff(target, s.receipt)) {
					changeNight(file, (current) => {
						if (!current) throw new Error("night missing");
						if (
							current.id === s.id &&
							!current.reason &&
							!current.hookGeneration &&
							current.expecting === s.expecting &&
							current.expecting !== undefined &&
							Date.now() <= current.expecting
						) {
							current.expecting = undefined;
							current.receipt = undefined;
							observe(current, active, Date.now());
						}
						return [current, null];
					});
				}
			} catch {
				/* keep the original acknowledgement deadline */
			}
		}
		if (s.expecting && Date.now() > s.expecting) {
			changeNight(file, (current) => {
				if (!current) throw new Error("night missing");
				if (
					current.id === s.id &&
					!current.reason &&
					current.expecting === s.expecting
				)
					current.reason = "delivery_unconfirmed";
				return [current, null];
			});
			console.log("handoff timed out");
			return;
		}
		if (!s.pending || s.pending.after > Date.now()) {
			await delay(Math.min(30000, s.until - Date.now()));
			continue;
		}
		let snapshot: Snapshot;
		try {
			snapshot = actionableWork(root, session, work);
		} catch {
			changeNight(file, (current) => {
				if (!current) throw new Error("night missing");
				if (samePending(s, current)) current.reason = "work_unavailable";
				return [current, null];
			});
			continue;
		}
		const advanced = extensionProgress(s, snapshot);
		let pressure = false;
		const rapid = await speedLimited(advanced, s.root, () => {
			pressure = true;
		});
		const safe = !rapid && (await quotaSafe());
		if (safe && !(await checkPending(file, s, target, observe))) continue;
		const reservation = changeNight<{
			digest: string;
			message: string;
			head: string;
			plan?: Night["plan"];
			generation?: number;
		} | null>(file, (current) => {
			if (!current || current.id !== initial.id)
				throw new Error("night replaced");
			if (
				!samePending(s, current) ||
				!current.pending ||
				current.pending.after > Date.now()
			)
				return [current, null];
			if (
				!safe ||
				Date.now() >= current.until ||
				Date.now() - current.pending.after > 120000
			)
				current.reason = rapid ? "token_rate" : "budget_or_expired";
			else {
				try {
					const live = actionableWork(root, session, work);
					if (
						current.accountHome !== accountHome() ||
						live.progress !== snapshot.progress ||
						(pressure && !extensionProgress(current, live)) ||
						live.progress !== current.progress ||
						current.wakes >= MAX_WAKES
					)
						throw new Error("changed Work");
					const planned = current.pending.planned;
					if (
						planned &&
						(!current.plan ||
							current.plan.head !== live.head ||
							current.plan.progress !== live.progress ||
							!eligiblePlan(current, live) ||
							current.checkedProgress === live.progress)
					)
						throw new Error("Stale execution plan");
					const message =
						planned && current.plan
							? planPrompt(current.plan)
							: nightPrompt(current);
					const head = live.head;
					const plan = planned ? current.plan : undefined;
					if (!reserve(file, current, live, plan)) {
						current.reason = "duplicate_progress";
						return [current, null];
					}
					current.receipt = undefined;
					if (planned) {
						if (current.plan?.initial) current.stalled++;
						current.checkedProgress = live.progress;
						current.plan = undefined;
					}
					recordExtension(current, live, pressure);
					const digest = current.pending.digest;
					current.pending = undefined;
					current.wakes++;
					current.expecting = Date.now() + 120000;
					return [
						current,
						{ digest, message, head, plan, generation: current.hookGeneration },
					];
				} catch {
					current.reason = "work_or_delivery_unavailable";
				}
			}
			return [current, null];
		});
		if (reservation) {
			const latest = readNight(file);
			if (
				!latest ||
				latest.id !== initial.id ||
				latest.reason ||
				Date.now() >= latest.until
			)
				return;
			let superseded: Observation | undefined;
			if (
				!wakeNightTerminal(
					target,
					reservation.digest,
					reservation.message,
					() => {
						const current = readNight(file);
						return (
							current?.id === initial.id &&
							!current.reason &&
							Date.now() < current.until &&
							!!current.expecting &&
							current.expecting > Date.now() &&
							current.hookGeneration === reservation.generation &&
							currentWaits({ ...current, plan: reservation.plan }) &&
							actionableWork(root, session, work).head === reservation.head
						);
					},
					(id) => {
						changeNight(file, (current) => {
							if (!current) throw new Error("night missing");
							if (
								current.id === initial.id &&
								!current.reason &&
								current.expecting
							)
								current.receipt = id;
							return [current, null];
						});
					},
					(status) => {
						superseded = status;
					},
				)
			) {
				changeNight(file, (current) => {
					if (!current) throw new Error("night missing");
					if (
						current.id === initial.id &&
						!current.reason &&
						current.expecting === latest.expecting &&
						current.hookGeneration === reservation.generation
					) {
						// The terminal changed before send. Keep the consumed attempt and claims.
						if (superseded) {
							current.expecting = undefined;
							discardPending(current, superseded, observe);
						} else current.reason = "delivery_unconfirmed";
					}
					return [current, null];
				});
			}
		}
	}
}
