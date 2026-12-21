import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256 } from "../util/hash.js";
import { type Cursor, codexUsage } from "./codex_usage.js";
import { currentRepeat } from "./efficiency.js";
import { planReminder } from "./night_plan.js";
import { accountHome, heartbeat, nightPath, readNight } from "./night_state.js";
import { type Breakdown, breakdown } from "./usage_breakdown.js";

export const seniorReminder =
	"복잡한 설계·원인 분석·화면·데이터 변경을 결정하기 전에 담당과 관련 직무 시니어가 서로의 대안과 반례를 검토하고 합의·미결점을 짧게 남겨. 배정만으로 끝내지 말고 단순 작업은 생략해. 같은 결정을 두고 재호출하거나 별도 Work를 만들지 마.";

type Window = { five: number; fifteen: number; hour: number };
type Rates = {
	details?: [string, Breakdown, Breakdown][];
	byDirectory?: [string, Window][];
	at: number;
	five: number;
	fifteen: number;
	hour: number;
	partial: boolean;
	backlog: boolean;
};
export function pressure(r: Rates) {
	if (r.five >= 15_000_000 || r.fifteen >= 30_000_000) return 2;
	if (r.five >= 5_000_000 || r.fifteen >= 15_000_000 || r.hour >= 60_000_000)
		return 1;
	return 0;
}
function save(file: string, data: unknown) {
	const tmp = file + "." + randomUUID();
	try {
		fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
		fs.renameSync(tmp, file);
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}
function load<T>(file: string): T | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}
function speedDirectory(home: string) {
	return path.join(
		os.homedir(),
		".anamnesis",
		"codex-speed",
		sha256(fs.realpathSync(path.join(home, "sessions"))).slice(7),
	);
}
export function projectWindow(r: Rates, root: string) {
	if (!r.byDirectory || r.partial) return;
	const w = { five: 0, fifteen: 0, hour: 0 };
	for (const [cwd, v] of r.byDirectory) {
		if (cwd !== root && !cwd.startsWith(root + path.sep)) continue;
		w.five += v.five;
		w.fifteen += v.fifteen;
		w.hour += v.hour;
	}
	return w;
}
export function lastSpeedCheck() {
	try {
		const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
		const rates = load<Rates>(path.join(speedDirectory(home), "rates.json"));
		if (!rates || !Number.isSafeInteger(rates.at)) return;
		return rates.at;
	} catch {
		return;
	}
}
// One incremental local scan shared by all sessions using this rollout directory.
export async function sampleSpeed(
	now = Date.now(),
	home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
) {
	const dir = speedDirectory(home);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = path.join(dir, "rates.json"),
		cache = path.join(dir, "offsets.json"),
		lock = file + ".lock";
	const last = load<Rates>(file);
	if (last && now >= last.at && now - last.at < 60000) return last;
	try {
		fs.mkdirSync(lock);
	} catch {
		if (now - fs.statSync(lock).mtimeMs > 30000) fs.rmdirSync(lock);
		return last && now - last.at < 90000 ? last : undefined;
	}
	try {
		const state = load<[string, Cursor][]>(cache);
		const cursors = new Map(state);
		const usage = await codexUsage(
			home,
			async () => null,
			cursors,
			undefined,
			false,
		)([], now);
		if (!usage.available) return;
		const windows = new Map<string, Window>();
		const grouped = new Map<string, Cursor[]>();
		for (const c of cursors.values()) {
			if (!c.cwd) continue;
			const members = grouped.get(c.cwd) ?? [];
			members.push(c);
			grouped.set(c.cwd, members);
			const w = windows.get(c.cwd) ?? { five: 0, fifteen: 0, hour: 0 };
			for (const [t, n] of c.events) {
				if (t > now || t <= now - 3600000) continue;
				w.hour += n;
				if (t > now - 900000) w.fifteen += n;
				if (t > now - 300000) w.five += n;
			}
			windows.set(c.cwd, w);
		}
		const rates: Rates = {
			byDirectory: [...windows],
			details: [...grouped].map(([cwd, rows]) => [
				cwd,
				breakdown(rows, now, 5),
				breakdown(rows, now, 15),
			]),
			at: now,
			five: usage.five,
			fifteen: usage.fifteen,
			hour: usage.totalTokens,
			partial: usage.partial,
			backlog: usage.backlog,
		};
		save(cache, [...cursors]);
		save(file, rates);
		return rates;
	} finally {
		fs.rmdirSync(lock);
	}
}

export function advice(r: Rates, root: string, repeat?: "query" | "failure") {
	const local = projectWindow(r, root);
	const generic =
		"독립 조회는 묶고 필요한 결과만 읽어. 같은 기능의 작은 위임은 통합하고 대기는 한 담당만 맡아.";
	const action =
		repeat === "failure"
			? "같은 시험이 같은 결과로 3회 실패했어. 다시 실행하기 전에 원인과 변경점을 확인해."
			: repeat === "query"
				? "같은 조회 결과가 3회 반복됐어. 중복 조회를 멈추고 완료 알림을 사용해."
				: "";
	if (!local || !r.details || r.backlog) return action || generic;
	let five = 0,
		fifteen = 0,
		compact = 0,
		dip = 0;
	for (const [cwd, a, b] of r.details) {
		if (cwd !== root && !cwd.startsWith(root + path.sep)) continue;
		if (!a || !b) return action || generic;
		five += a.net;
		fifteen += b.net;
		compact += b.postCompact;
		dip += b.cacheDip;
	}
	const info =
		"프로젝트 비캐시 입력+출력 분당(5분/15분) " +
		Math.round(five / 5) +
		"/" +
		Math.round(fifteen / 15) +
		". " +
		(compact ? "15분 압축 직후 비캐시 입력 " + compact + ". " : "") +
		(dip ? "15분 캐시 급락 후 회복 구간 비캐시 입력 " + dip + ". " : "");
	if (action) return info + action;
	// Only suppress an advisory. The extension and subscription gates are independent.
	if (
		pressure(r) === 1 &&
		r.hour < 60000000 &&
		(r.five >= 5000000 || r.fifteen >= 15000000) &&
		((local.five < 5000000 && local.fifteen < 15000000) ||
			(five <= local.five * 0.05 && fifteen <= local.fifteen * 0.05))
	)
		return;
	return info + generic;
}

export async function speedHook(
	ev: { session_id: string; agent_id?: string; cwd?: string },
	now = Date.now(),
) {
	if (ev.agent_id || !ev.cwd) return;
	const file = nightPath(ev.session_id),
		s = readNight(file);
	if (
		!s ||
		s.reason ||
		now >= s.until ||
		s.accountHome !== accountHome() ||
		s.root !== fs.realpathSync(ev.cwd)
	)
		return;
	heartbeat(file, s, "hook");
	const check = file + "." + s.id + ".discussion";
	const due = now - (load<number>(check) ?? 0) >= 20 * 60000;
	if (due) save(check, now);
	const reminder = due
		? {
				hookSpecificOutput: {
					hookEventName: "PostToolUse",
					additionalContext:
						"[checkpoint] " + seniorReminder + " " + planReminder,
				},
			}
		: undefined;
	const rates = await sampleSpeed(now).catch(() => undefined);
	if (!rates) return reminder;
	const local = projectWindow(rates, s.root);
	const level = pressure(rates),
		marker = file + "." + s.id + ".speed";
	const old = load<{ level: number; at: number }>(marker);
	const repeat = currentRepeat(ev.session_id, s.id, now);
	const repeatFile = marker + ".repeat";
	const prior = repeat && load<{ key: string; at: number }>(repeatFile);
	const fresh =
		repeat && (prior?.key !== repeat.key || now - prior.at >= 300000);
	if (!level && old && !rates.partial && rates.five < 4000000)
		fs.rmSync(marker, { force: true });
	const elevated =
		level > 0 && (!old || (level > old.level && now - old.at >= 60000));
	if (!fresh && !elevated) return reminder;
	const hint = advice(rates, s.root, fresh ? repeat.kind : undefined);
	if (!hint) return reminder;
	if (elevated) save(marker, { level, at: now });
	if (fresh) save(repeatFile, { key: repeat.key, at: now });
	return {
		hookSpecificOutput: {
			hookEventName: "PostToolUse",
			additionalContext: `[checkpoint] ${local ? "프로젝트 최근 5분 분당 " + Math.round(local.five / 5) + " 토큰. " : ""}로컬 전체 최근 5분 ${rates.partial ? "최소 " : ""}분당 ${Math.round(rates.five / 5)} 토큰, 15분 평균 ${Math.round(rates.fifteen / 15)}, 60분 합계 ${rates.hour}. ${level === 2 ? "진척이 없거나 사용량이 극단적으로 높으면 자동 연장 제한. " : ""}${hint} 검증·승인 절차는 유지해. 별도 보고 금지. ${due ? seniorReminder + " " + planReminder : ""}`,
		},
	};
}

// Missing telemetry cannot establish high usage. The independent subscription check still applies.
export async function speedLimited(
	progressed = false,
	root?: string,
	onPressure2?: () => void,
) {
	const rates = await sampleSpeed().catch(() => undefined);
	if (!rates) return false;
	const limited = limitsExtension(rates, progressed, root);
	if (!limited && progressed && limitsExtension(rates, false, root))
		onPressure2?.();
	return limited;
}

export function limitsExtension(r: Rates, progressed: boolean, root?: string) {
	const local = root ? projectWindow(r, root) : undefined;
	// Aggregate hard limits always apply. Only throttle active contributors at soft pressure.
	const contributing =
		!local || local.five >= 5_000_000 || local.fifteen >= 15_000_000;

	return (
		r.backlog ||
		r.five >= 30_000_000 ||
		r.fifteen >= 60_000_000 ||
		(pressure(r) === 2 && contributing && !progressed)
	);
}
