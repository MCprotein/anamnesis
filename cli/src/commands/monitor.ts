import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { lastSpeedCheck } from "../core/checkpoint_speed.js";
import type { ClaudeActivity, ClaudeUsage } from "../core/claude_usage.js";
import {
	type CodexActivity,
	codexActivity,
	codexRecords,
} from "../core/monitor_codex.js";
import {
	activityTime,
	hadError,
	observations,
} from "../core/monitor_events.js";
import { projectAutopilot } from "../core/night_state.js";
import type { ProjectedRequirement } from "../core/work_projection.js";
import { resolveStateRootFor } from "../core/work_state_root_resolver.js";
import { statusWork } from "./work_status.js";

type Item = { id: string; status: string; summary: string };
const weights = new Map([
	["verified", 1],
	["implemented_unverified", 0.7],
	["in_progress", 0.3],
	["pending", 0],
]);
export function metrics(items: Item[], ids: string[]) {
	const tasks = items.filter(
		(i) => !ids.includes(i.id) && i.status !== "waived",
	);
	const active = tasks.filter((i) => i.status !== "blocked");
	const verified = active.filter((i) => i.status === "verified").length;
	const pct = (n: number) =>
		active.length
			? Math.min(
					verified === active.length ? 100 : 99,
					Math.round((n * 100) / active.length),
				)
			: 100;
	return {
		verified: pct(verified),
		estimate: active.length
			? pct(active.reduce((n, i) => n + (weights.get(i.status) ?? 0), 0))
			: 0,
		blocked: tasks.length - active.length,
		remaining: tasks.length - verified,
		total: tasks.length,
	};
}
export function clean(value: unknown) {
	return String(value).replace(/[\p{Cc}\p{Cf}]/gu, " ");
}
const bar = (v: number) =>
	"█".repeat(Math.floor(v / 10)) +
	"░".repeat(10 - Math.floor(v / 10)) +
	" " +
	v +
	"%";
export type Unit = {
	id: string;
	stamp: string;
	head?: string | null;
	items: ProjectedRequirement[];
	title: string;
	lifecycle: string;
	contract: string | null;
	ids: string[];
	created?: number;
	error?: string;
};
// The projection has no creation time. The first ledger line does.
function createdAt(file: string) {
	const buf = Buffer.allocUnsafe(256 * 1024);
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	try {
		const n = fs.readSync(fd, buf, 0, buf.length, 0);
		const line = buf.toString("utf8", 0, n).split("\n", 1)[0]!;
		const at = Date.parse(JSON.parse(line).occurred_at);
		return Number.isFinite(at) ? at : undefined;
	} catch {
		return undefined;
	} finally {
		fs.closeSync(fd);
	}
}
function works(root: string, cache: Map<string, Unit>) {
	const dir = path.join(
		resolveStateRootFor({ project_root: root }).state_root,
		"work-units",
	);
	if (!fs.existsSync(dir)) return [];
	const unitsData: Unit[] = [];
	const units = fs
		.readdirSync(dir, { withFileTypes: true })
		.filter((e) => e.isDirectory())
		.map((e) => {
			const file = path.join(dir, e.name, "ledger.jsonl");
			const stat = fs.lstatSync(file, { throwIfNoEntry: false });
			return {
				id: e.name,
				time: stat?.isFile() ? stat.mtimeMs : 0,
				size: stat?.size,
			};
		})
		.filter((e) => e.time);
	for (const { id, time, size } of units) {
		const file = path.join(dir, id, "ledger.jsonl");
		try {
			const stamp = time + ":" + size;
			let unit = cache.get(id);
			if (unit?.stamp !== stamp) {
				const p = statusWork({ project_root: root, work_id: id }).projection;
				unit = {
					stamp,
					head: p.ledger_head,
					items: p.requirements,
					id,
					title: p.title || id,
					lifecycle: p.lifecycle,
					contract: p.completion_contract,
					ids: [],
					created: createdAt(file),
				};
				cache.set(id, unit);
			}
			let ids: string[] = [];
			try {
				const data = JSON.parse(
					fs.readFileSync(path.join(dir, id, "monitor.json"), "utf8"),
				);
				if (Array.isArray(data.goal_ids))
					ids = data.goal_ids.filter((v: unknown) => typeof v === "string");
			} catch {}
			unitsData.push({ ...unit, ids });
		} catch (error) {
			let created: number | undefined;
			try {
				created = createdAt(file);
			} catch {}
			unitsData.push({
				created,
				error: clean(error instanceof Error ? error.message : error).slice(
					0,
					300,
				),
				id,
				stamp: "",
				title: id,
				lifecycle: "error",
				contract: null,
				ids: [],
				items: [],
			});
		}
	}
	// The newest Work comes first and stays in place while others change.
	return unitsData.sort(
		(a, b) =>
			(b.created ?? -Infinity) - (a.created ?? -Infinity) ||
			a.id.localeCompare(b.id),
	);
}
const exec = promisify(execFile);
export async function orcaRows(roots: string[], args: string[], field: string) {
	try {
		const { stdout } = await exec(
			process.env.ORCA_CLI_COMMAND || "orca",
			[...args, "--json"],
			{ timeout: 4000, maxBuffer: 8 * 1024 * 1024 },
		);
		const result = JSON.parse(stdout).result;
		const lines: string[] = [];
		for (const r of result[field]) {
			if (r.host && r.host !== "local") continue;
			const p =
				r.worktreePath ??
				(r.worktreeId ?? r.workspace ?? "").split("::").at(-1);
			if (!roots.includes(p)) continue;
			const time = activityTime(
				typeof r.startedAt === "number" ? r.startedAt : undefined,
				typeof r.endedAt === "number" ? r.endedAt : undefined,
				r.state === "working" || r.verdict === "live" ? "진행 중" : "미확인",
			);
			if (field === "workers")
				lines.push(
					[time, r.dispatchId, r.state, r.terminalState, r.liveness].join(
						" · ",
					),
				);
			else if (field === "agents")
				lines.push(
					[time, r.agent, r.kind, r.state, r.orcaSessionId?.slice(-6)].join(
						" · ",
					),
				);
			else
				lines.push(
					[
						time,
						r.handle?.slice(-7),
						r.agentIdentity || "shell",
						r.verdict,
						r.connected ? "연결" : "분리",
					].join(" · "),
				);
		}
		if (result.nextCursor || result.truncated)
			lines.push("… 최근 조회 범위만 표시");
		return lines;
	} catch {
		return ["Orca 조회 불가"];
	}
}
// The overview has room for a few rows. So the rows that work come first, and
// the two tools take turns, or one tool could hide the other.
function agentRows(
	claude: ClaudeUsage | undefined,
	codex: CodexActivity,
	hooks: string[],
) {
	// You already see the main session, so its subagents come first.
	const parts = claude ? [claude.agents, claude.sessions] : [];
	const sum = (key: "waiting" | "unknown" | "total") =>
		parts.reduce((n, p) => n + p[key], 0);
	const rank = (line: string) =>
		line.startsWith("[작업중]")
			? 0
			: line.startsWith("[작업중 추정]")
				? 1
				: line.startsWith("[대기]")
					? 2
					: 3;
	const own = parts
		.flatMap((p) => p.live)
		.map((line) => [line.replace("] ", "] Claude · ")]);
	const others = codex.groups.filter((g) => g.end === undefined);
	const live = [0, 1, 2, 3].flatMap((n) => {
		const of = (groups: string[][]) =>
			groups.filter(
				(lines) =>
					Math.min(...lines.map((l) => rank(l.replace("└ ", "")))) === n,
			);
		const [a, b] = [of(own), of(others.map((g) => g.lines))];
		return Array.from({ length: Math.max(a.length, b.length) }, (_, i) => [
			...(a[i] ?? []),
			...(b[i] ?? []),
		]).flat();
	});
	const ended = codex.groups
		.filter((g) => g.end !== undefined)
		.flatMap((g) => g.lines);
	const total = sum("total") + codex.total;
	const unknown = sum("unknown") + codex.unknown;
	const active =
		parts.reduce((n, p) => n + p.live.length, 0) +
		codex.live -
		sum("waiting") -
		unknown;
	return [
		...(total
			? [
					`에이전트  작업중 ${active} / 대기 ${sum("waiting")}` +
						(unknown ? " / 미확인 " + unknown : "") +
						" / 전체 " +
						total,
				]
			: []),
		...(codex.available ? [] : ["Codex 기록 조회 불가"]),
		...live,
		...parts
			.flatMap((p) => p.ended)
			.map((line) => line.replace("] ", "] Claude · ")),
		...ended,
		...hooks,
	];
}
export async function snapshot(
	root: string,
	cache: Map<string, Unit>,
	usageReader?: (
		roots: string[],
	) => Promise<import("../core/codex_usage.js").Usage>,
	onRoots?: (paths: string[]) => void,
	claudeReader?: (roots: string[]) => Promise<ClaudeUsage>,
	claudeHome?: string,
) {
	let roots = [root];
	try {
		const { stdout } = await exec(
			"git",
			["-C", root, "worktree", "list", "--porcelain", "-z"],
			{ timeout: 2000 },
		);
		const paths = stdout
			.split("\0")
			.filter((v) => v.startsWith("worktree "))
			.map((v) => v.slice(9));
		if (paths.includes(root)) roots = paths.filter((v) => fs.existsSync(v));
	} catch {}
	onRoots?.(roots);
	const [usage, claude, records, agents, workers, terms] = await Promise.all([
		usageReader?.(roots),
		claudeReader?.(roots),
		codexRecords(claudeHome),
		orcaRows(roots, ["agent", "list"], "agents"),
		orcaRows(roots, ["orchestration", "worker-list"], "workers"),
		orcaRows(roots, ["terminal", "list"], "terminals"),
	]);
	const codex = codexActivity(
		records,
		roots,
		claude?.sessionIds,
		Date.now(),
		// With a part of the records missing, a call can look like the only one.
		claude?.partial ? [] : claude?.codexCalls,
	);
	const events = roots
		.flatMap((p) => observations(p))
		.filter(
			(r) =>
				!codex.observed.has(r.id) &&
				// The hook missed the end. A later start is a new run.
				(r.ended !== undefined || !(codex.ended.get(r.id)! >= r.started)),
		);
	function activity(kind: string, extra?: ClaudeActivity) {
		let done = 0;
		const rows = events
			.filter((r) => r.kind === kind && (!r.ended || done++ < 5))
			.map((r) => {
				const age = Math.max(
					0,
					Math.floor(((r.ended ?? Date.now()) - r.started) / 1000),
				);
				const completed = r.ended !== undefined;
				const start =
					(r.missingStart ?? r.started === r.ended) ? undefined : r.started;
				return [
					activityTime(start, r.ended, age >= 90 ? "미확인" : "진행 추정"),
					r.label,
					completed
						? kind === "agent"
							? "응답 완료"
							: "호출 종료"
						: age >= 90
							? "종료 미확인"
							: "시작 관측",
					r.id.slice(-6),
				].join(" · ");
			});
		if (
			!rows.length &&
			!extra?.total &&
			!(kind === "agent" && (codex.total || claude?.sessions.total))
		)
			rows.push("관측 없음 · 훅 연결 미확인");
		if (roots.some(hadError)) rows.unshift("최근 10분 수집 오류");
		if (kind === "agent") return agentRows(claude, codex, rows);
		if (extra?.total) {
			return [
				`Claude 셸·모니터  실행중 ${extra.live.length - extra.unknown}` +
					(extra.unknown ? " / 세션 미확인 " + extra.unknown : "") +
					" / 전체 " +
					extra.total,
				...extra.live,
				...extra.ended,
				...rows,
			];
		}
		return rows;
	}
	return {
		autopilot: projectAutopilot(roots, true),
		...({ speedAt: lastSpeedCheck() } as { speedAt?: number }),
		...(usage ? { usage } : {}),
		...(claude ? { claude } : {}),
		units: works(root, cache),
		agents,
		workers,
		terms,
		sub: activity("agent", claude?.agents),
		shell: activity("shell", claude?.shells),
	};
}
export type Snapshot = Awaited<ReturnType<typeof snapshot>>;
const stopLabels = new Map([
	["expired", "시간 만료"],
	["duplicate_progress", "동일 진척 재개 보류"],
	["recovery_limit", "감시 복구 한도"],
	["cancelled", "취소됨"],
	["quota_unavailable_or_low", "잔여 한도 부족 또는 조회 실패"],
	["watch_read_failed", "Orca 상태 조회 3회 실패"],
	["terminal_changed_or_failed", "터미널 변경 또는 턴 실패"],
	["interrupted", "사용자 중단"],
	["new_input", "새 입력"],
	["stop", "응답 종료"],
	["plan_stale_or_stopped", "계획 변경 또는 중단"],
	["stop_or_question", "중단 또는 질문"],
	["hold_limit", "연장 한도"],
	["retry_limit", "재시도 한도"],
	["window_ending", "종료 임박"],
	["scope_changed", "대상 변경"],
	["work_unavailable", "Work 확인 실패"],
	["no_verified_progress", "검증 진척 없음"],
	["token_rate", "토큰 사용량 제한"],
	["budget_or_expired", "예산 또는 시간 만료"],
	["delivery_unconfirmed", "전달 미확인"],
	["work_or_delivery_unavailable", "Work 또는 전달 확인 실패"],
]);
export function autopilotMode(s: Snapshot) {
	const active = s.autopilot.filter((a) => !a.reason);
	if (!active.length) return "off";
	return active.some((a) => a.watch === false || a.hook === false)
		? "limited"
		: "on";
}
function kst(ms: number) {
	return new Date(ms + 32400000).toISOString().slice(11, 16);
}
export function autopilotLabel(s: Snapshot) {
	const active = s.autopilot.filter((a) => !a.reason);
	if (!active.length) {
		const last = s.autopilot.at(-1);
		return (
			"AUTOPILOT OFF" +
			(last?.reason
				? " · " +
					(stopLabels.get(last.reason) ?? clean(last.reason)) +
					" · " +
					last.work
				: "")
		);
	}
	const details = active.map(
		({
			work,
			until,
			resume,
			watch,
			hook,
			watchAt,
			hookAt,
			ready,
			approval,
			waiting,
			planHead,
		}) => {
			const parts = [resume ? "터미널 지정" : "터미널 미지정"];
			if (watch !== undefined)
				parts.push(
					"Watch " +
						(watch ? "ON" : "OFF") +
						(watchAt !== undefined ? " " + kst(watchAt) : ""),
				);
			if (hook !== undefined)
				parts.push(
					"훅 " +
						(hook ? "최근 수신" : "미확인") +
						(hookAt !== undefined ? " " + kst(hookAt) : ""),
				);
			if (
				planHead &&
				!s.units.some((u) => u.id === work && u.head === planHead)
			)
				parts.push("계획 갱신 필요");
			else if (ready)
				parts.push(
					`실행 후보 ${ready.length} 승인 대기 ${approval?.length ?? 0} 의존 대기 ${waiting?.length ?? 0}`,
				);
			parts.push(kst(until) + "까지 KST", work);
			return parts.join(" · ");
		},
	);
	return `● AUTOPILOT ON${autopilotMode(s) === "limited" ? " (제한)" : ""}${active.length > 1 ? " (" + active.length + ")" : ""} · ${details.join(" / ")}`;
}
export function tokenRate(usage: NonNullable<Snapshot["usage"]>, at?: number) {
	if (
		usage.available === false ||
		usage.five === undefined ||
		usage.fifteen === undefined
	)
		return "";
	return (
		" · 로컬 분당(5분/15분) " +
		Math.round(usage.five / 5).toLocaleString("en-US") +
		" / " +
		Math.round(usage.fifteen / 15).toLocaleString("en-US") +
		(usage.projectFive === undefined || usage.projectFifteen === undefined
			? ""
			: " · 프로젝트 " +
				Math.round(usage.projectFive / 5).toLocaleString("en-US") +
				" / " +
				Math.round(usage.projectFifteen / 15).toLocaleString("en-US")) +
		(at === undefined
			? ""
			: " · 로컬 점검 " +
				(Date.now() - at > 120000 ? "지연 " : "") +
				new Date(at + 32400000).toISOString().slice(11, 19))
	);
}
function nextStep(a: Snapshot["autopilot"][number], stale: boolean) {
	if (a.reason) {
		switch (a.reason) {
			case "recovery_limit":
				return "감시 연결 확인";
			case "delivery_unconfirmed":
				return "터미널 수신 확인";
			case "expired":
			case "budget_or_expired":
			case "token_rate":
				return "시간·예산 확인 후 재설정";
			case "duplicate_progress":
			case "no_verified_progress":
				return "새 진척 근거 확인";
			default:
				return "자동 재개 없음";
		}
	}
	if (a.expecting) return a.sent ? "전달 후 수신 확인 대기" : "전달 확인 대기";
	if (stale) return "계획 갱신 필요";
	if (a.pending) return "재개 전 조건 재확인";
	if (!a.watch && !a.hook) return "훅·감시 연결 확인";
	if (!a.hook) return "Watch는 터미널 종료 전이만 감시";
	if (!a.watch) return "Stop 훅 대기";
	return a.stalled ? "새 진척 근거 확인" : "턴 종료 대기";
}

export function monitorDetails(s: Snapshot) {
	return [...autopilotDetails(s), ...usageDetails(s)];
}
export function autopilotDetails(s: Snapshot) {
	const lines: string[] = [];
	const a = s.autopilot.find((x) => !x.reason) ?? s.autopilot.at(-1);
	if (a && a.holds !== undefined) {
		const u = s.units.find((x) => x.id === a.work && x.lifecycle !== "error");
		const stale = !!a.planHead && a.planHead !== u?.head;
		const counts = (state: string) =>
			u?.items.filter((i) => !u.ids.includes(i.id) && i.status === state)
				.length;
		const status = u
			? `진행 중 ${counts("in_progress")} · 검증 완료 ${counts("verified")} · 막힘 ${counts("blocked")}`
			: "Work 미확인";
		const plan =
			!a.reason && !stale && a.ready
				? ` · 후보 ${a.ready.length} 승인 대기 ${a.approval?.length ?? 0} 의존 대기 ${a.waiting?.length ?? 0}`
				: "";
		lines.push(
			`다음  ${nextStep(a, stale)} · Stop 연장 ${a.holds} · Watch 시도 ${a.wakes} · ${a.work}`,
			`원장  ${status}${plan}`,
		);
		if (plan && (a.externalApproval || a.externalWaiting))
			lines.push(
				`다른 Work  승인 대기 ${a.externalApproval ?? 0} · 의존 대기 ${a.externalWaiting ?? 0}`,
			);
	}
	if (a?.stoppedAt)
		lines.push(
			`감시 종료  ${kst(a.stoppedAt)} KST · ${stopLabels.get(a.reason ?? "") ?? a.reason}`,
		);
	if (a?.discarded) {
		const labels = {
			working: "작업 재개",
			reply_changed: "응답 변경",
			progress_question: "진행 질문",
			read_error: "상태 확인 실패",
		};
		lines.push(
			`최근 예약 해제  ${kst(a.discarded.at)} KST · ${labels[a.discarded.reason]}`,
		);
	}
	return lines;
}
export function usageDetails(s: Snapshot, includeRates = true) {
	const lines: string[] = [];
	const a = s.autopilot.find((x) => !x.reason) ?? s.autopilot.at(-1);
	const e = s.usage?.efficiency;
	if (e && s.usage?.available !== false) {
		const five = e.windows.find((x) => x.minutes === 5);
		const fmt = (n?: number) =>
			n === undefined ? "미확인" : Math.round(n).toLocaleString("en-US");
		const d = s.usage?.diagnostics;
		if (d && includeRates) {
			const pair = (a?: number, b?: number) =>
				fmt(a === undefined ? undefined : a / 5) +
				" / " +
				fmt(b === undefined ? undefined : b / 15);
			lines.push(
				"비캐시 입력+출력/분(5분/15분) " +
					pair(d.five?.net, d.fifteen?.net) +
					" · 프로젝트 " +
					pair(d.projectFive?.net, d.projectFifteen?.net),
			);
			lines.push(
				"직전 비캐시/분 " +
					pair(d.five?.previous, d.fifteen?.previous) +
					" · 현재 하위/분 " +
					pair(d.five?.subagent, d.fifteen?.subagent),
			);
			const f = d.fifteen;
			if (f)
				lines.push(
					"로컬 15분 비캐시 · 압축 직후 입력 " +
						fmt(f.postCompact) +
						" · 캐시 급락 후 회복 " +
						fmt(f.cacheDip) +
						" · 출력 " +
						fmt(f.output),
				);
		}
		if (five)
			lines.push(
				`로컬 5분  직전 ${fmt(five.previousPerMinute)}/분 · 사용량 이벤트 ${five.events}건 · 건당 ${fmt(five.average)} 토큰`,
			);
		const linked = a?.bindingKey && e.byBinding?.[a.bindingKey];
		if (typeof linked === "number")
			lines.push(`현재 Work 연결 구간 60분  메인 확인분 ${fmt(linked)} 토큰`);
		lines.push(
			e.comparable === 0
				? `반복 미관측 · 미귀속 ${fmt(e.unattributedTokens)} 토큰`
				: `반복 의심  조회 ${e.repeatedQueries} · 실패 ${e.repeatedFailures} · 미귀속 ${fmt(e.unattributedTokens)} 토큰`,
		);
	}
	return lines;
}

export function claudeDetails({ claude: c }: Snapshot) {
	if (!c) return [];
	if (!c.available) return ["Claude 기록 조회 불가"];
	const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
	const pair = (
		scope: "project" | "local",
		key: "net" | "subagent" | "total",
	) => fmt(c.five[scope][key] / 5) + " / " + fmt(c.fifteen[scope][key] / 15);
	return [
		`Claude 60분 토큰 프로젝트 ${fmt(c.sixty.project.total)} / 현재 프로필 전체 ${fmt(c.sixty.local.total)}${c.partial ? " · 부분 집계" : ""}`,
		`Claude 비캐시/분(5분/15분) 프로젝트 ${pair("project", "net")} · 전체 ${pair("local", "net")}`,
		`Claude 캐시 포함/분 프로젝트 ${pair("project", "total")} · 전체 ${pair("local", "total")}`,
		`Claude 서브에이전트/분(캐시 포함) 프로젝트 ${pair("project", "subagent")} · 전체 ${pair("local", "subagent")}`,
	];
}

export function plain(s: Snapshot) {
	return [
		autopilotLabel(s),
		...monitorDetails(s),
		...(s.usage
			? [
					`Codex 주간 잔여 ${s.usage.weeklyRemaining === undefined ? "미확인" : s.usage.weeklyRemaining + "%"} · 60분 토큰 ${s.usage.available === false ? "미확인" : `프로젝트 ${s.usage.projectTokens} / 로컬 전체 ${s.usage.totalTokens}`}${tokenRate(s.usage, s.speedAt)}${s.usage.partial ? " · 부분 집계" : ""}`,
				]
			: []),
		...claudeDetails(s),
		"Work",
		...s.units.flatMap((u) => {
			if (u.lifecycle === "error")
				return [
					"! " + u.id + " · 원장 조회 실패" + (u.error ? " · " + u.error : ""),
				];
			const m = metrics(u.items, u.ids);
			return [
				"◆ " + u.lifecycle + " · " + u.title,
				"  " + u.id,
				"  검증 " + bar(m.verified) + "  추정 " + bar(m.estimate),
				"  남음 " +
					m.remaining +
					"/" +
					m.total +
					" · 막힘 " +
					m.blocked +
					" · 큰 목표 " +
					u.items.filter((i) => u.ids.includes(i.id)).length,
			];
		}),
		"Agents (KST)",
		...s.sub.map((line) => line.replace("\n", " · ")),
		"─ Orca",
		...s.agents,
		"─ Workers",
		...s.workers,
		"Shell (KST)",
		...s.shell,
		"─ Terminals",
		...s.terms,
	]
		.map(clean)
		.join("\n");
}
