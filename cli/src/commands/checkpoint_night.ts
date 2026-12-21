import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { speedLimited } from "../core/checkpoint_speed.js";
import { readCheckpointSessionState } from "../core/checkpoint_state.js";
import { CodexStdioAppServerTransport } from "../core/codex_hook_trust.js";
import { bindNightTerminal, wakeNightTerminal } from "../core/night_orca.js";
import {
	accountHome,
	cancelNight,
	changeNight,
	disableNight,
	isWorkCommand,
	type Night,
	nightPath,
	readNight,
} from "../core/night_state.js";
import { readWorkCursor } from "../core/work_cursor.js";
import { readWorkLedger } from "../core/work_ledger.js";
import { foldWorkProjection } from "../core/work_projection.js";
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
	const reason = stopWorkReason(p);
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
	return { progress, verified: p.progress.verified };
}

export function armNight(
	root: string,
	session: string,
	work: string,
	duration: string,
	terminal?: string,
	automatic = false,
) {
	assertSafeId(work, "work");
	assertSafeId(session, "session");
	const ms = parseIsoDurationMilliseconds(duration);
	if (ms < 60_000 || ms > 12 * 3600_000)
		throw new Error("Autopilot duration must be PT1M to PT12H");
	const progress = nightWork(root, session, work);
	const state: Night = {
		accountHome: accountHome(),
		root,
		work,
		id: randomUUID(),
		until: Date.now() + ms,
		terminal,
		holds: 0,
		wakes: 0,
		progress,
		stalled: 0,
	};
	const file = nightPath(session);
	return changeNight(file, (old) => {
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
		`Autopilot Work ${s.work}만 확인해. 진행 질문에는 중간 메시지로 답해. 하위 작업마다 검증 근거를 Work에 남기고, 같은 Work에서 지금 권한으로 가능한 다음 항목을 다시 확인해 끝까지 이어가. 자체 수정 가능한 오류는 원인을 고치고 다시 시험해. 별도 점검 타이머·반복 조회·승인 우회 금지. 사용자 결정, 외부 차단, 중단 요청, 한도 경고가 있으면 멈춰. 완료하거나 멈춰야 하면 마지막 줄에 [night:stop]을 써.` +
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
const waiting =
	/\[night:stop\]|(?:승인|허가|사용자 (?:결정|입력|확인)|권한|답변|응답)(?:이|가|을|를)?\s*(?:대기|필요|요청|기다)|(?:한도|예산)\s*(?:도달|소진|초과)|(?:need|awaiting|waiting for|requires?)\b.{0,35}\b(?:approval|permission|confirmation|input)|usage limit/iu;
export function decideStop(
	s: Night,
	ev: NightEvent,
	progress: string,
	now: number,
	verified?: number,
) {
	const message = ev.last_assistant_message?.trim();
	if (
		!message ||
		!ev.turn_id ||
		asksQuestion(message) ||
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
						const { progress, verified } = actionableWork(
							s.root,
							ev.session_id,
							s.work,
						);
						if (ev.hook_event_name === "Stop")
							return [s, decideStop(s, ev, progress, now, verified)];
						// A progress question supersedes any queued delivery, never its budget.
						s.pending = undefined;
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
	const result = handleNight(ev);
	const status =
		ev.hook_event_name === "UserPromptSubmit" && isProgressCheck(ev.prompt);
	if (!result && !status) return;
	if (status) {
		const active = readNight(file);
		if (!active || active.id !== before.id || active.reason) return;
	}
	if (await speedLimited()) {
		changeNight(file, (current) => {
			if (!current) throw new Error("night missing");
			if (current.id === before.id && !current.reason)
				current.reason = "token_rate";
			return [current, undefined];
		});
		return;
	}
	if (!(await quotaSafe(status ? 1200 : 3000))) {
		cancelNight(file, before.id);
		return;
	}
	const current = readNight(file);
	if (
		current?.id === before.id &&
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

export async function runNight(
	root: string,
	session: string,
	work: string,
	duration: string,
	terminal?: string,
) {
	const target = terminal ? bindNightTerminal(root, terminal) : undefined;
	const file = nightPath(session);
	const initial = armNight(root, session, work, duration, terminal);
	console.log(JSON.stringify(initial));
	if (!target) return;
	while (true) {
		const s = readNight(file);
		if (!s || s.id !== initial.id || s.reason || Date.now() >= s.until) {
			console.log(s?.reason ?? "expired or replaced");
			return;
		}
		if (s.expecting && Date.now() > s.expecting) {
			cancelNight(file, s.id);
			console.log("handoff timed out");
			return;
		}
		if (!s.pending || s.pending.after > Date.now()) {
			await delay(Math.min(30000, s.until - Date.now()));
			continue;
		}
		const rapid = await speedLimited();
		const safe = !rapid && (await quotaSafe());
		const reservation = changeNight<{ digest: string; message: string } | null>(
			file,
			(current) => {
				if (!current || current.id !== initial.id)
					throw new Error("night replaced");
				if (
					current.reason ||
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
						nightWork(root, session, work);
						const digest = current.pending.digest;
						current.pending = undefined;
						current.wakes++;
						current.expecting = Date.now() + 120000;
						return [current, { digest, message: nightPrompt(current) }];
					} catch {
						current.reason = "work_or_delivery_unavailable";
					}
				}
				return [current, null];
			},
		);
		if (reservation) {
			const latest = readNight(file);
			if (
				!latest ||
				latest.id !== initial.id ||
				latest.reason ||
				Date.now() >= latest.until
			)
				return;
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
							current.expecting > Date.now()
						);
					},
				)
			) {
				changeNight(file, (current) => {
					if (!current) throw new Error("night missing");
					if (current.id === initial.id && !current.reason)
						current.reason = "delivery_unconfirmed";
					return [current, null];
				});
			}
		}
	}
}
