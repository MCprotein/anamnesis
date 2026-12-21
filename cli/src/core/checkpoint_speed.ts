import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256 } from "../util/hash.js";
import { type Cursor, codexUsage } from "./codex_usage.js";
import { accountHome, heartbeat, nightPath, readNight } from "./night_state.js";

export const seniorReminder =
	"복잡한 설계·원인 분석·화면·데이터 변경을 결정하기 전에 담당과 관련 직무 시니어가 서로의 대안과 반례를 검토하고 합의·미결점을 짧게 남겨. 배정만으로 끝내지 말고 단순 작업은 생략해. 같은 결정을 두고 재호출하거나 별도 Work를 만들지 마.";

type Rates = {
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
// One incremental local scan shared by all sessions using this rollout directory.
export async function sampleSpeed(
	now = Date.now(),
	home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
) {
	const dir = path.join(
		os.homedir(),
		".anamnesis",
		"codex-speed",
		sha256(fs.realpathSync(path.join(home, "sessions"))).slice(7),
	);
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
		const usage = await codexUsage(home, async () => null, cursors)([], now);
		if (!usage.available) return;
		const rates = {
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
					additionalContext: "[checkpoint] " + seniorReminder,
				},
			}
		: undefined;
	const rates = await sampleSpeed(now).catch(() => undefined);
	if (!rates) return reminder;
	const level = pressure(rates),
		marker = file + "." + s.id + ".speed";
	const old = load<{ level: number; at: number }>(marker);
	if (!level) {
		if (old && !rates.partial && rates.five < 4000000)
			fs.rmSync(marker, { force: true });
		return reminder;
	}
	if (old && (level <= old.level || now - old.at < 60000)) return reminder;
	save(marker, { level, at: now });
	return {
		hookSpecificOutput: {
			hookEventName: "PostToolUse",
			additionalContext: `[checkpoint] 로컬 전체 최근 5분 ${rates.partial ? "최소 " : ""}분당 ${Math.round(rates.five / 5)} 토큰, 15분 평균 ${Math.round(rates.fifteen / 15)}, 60분 합계 ${rates.hour}. ${level === 2 ? "진척이 없거나 사용량이 극단적으로 높으면 자동 연장 제한. " : ""}중복 조회를 중단하고 필요한 출력만 읽어. 대기는 한 담당만 맡고 검증·승인 절차는 유지해. 별도 보고 금지. ${due ? seniorReminder : ""}`,
		},
	};
}

// Missing telemetry cannot establish high usage. The independent subscription check still applies.
export async function speedLimited(progressed = false) {
	const rates = await sampleSpeed().catch(() => undefined);
	return !!rates && limitsExtension(rates, progressed);
}

export function limitsExtension(r: Rates, progressed: boolean) {
	return (
		r.backlog ||
		r.five >= 30_000_000 ||
		r.fifteen >= 60_000_000 ||
		(pressure(r) === 2 && !progressed)
	);
}
