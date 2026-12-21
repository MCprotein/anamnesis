import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { lastSpeedCheck } from "../core/checkpoint_speed.js";
import { codexRows } from "../core/monitor_codex.js";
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
	items: ProjectedRequirement[];
	title: string;
	lifecycle: string;
	contract: string | null;
	ids: string[];
};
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
		.filter((e) => e.time)
		.sort((a, b) => b.time - a.time);
	for (const { id, time, size } of units) {
		try {
			const stamp = time + ":" + size;
			let unit = cache.get(id);
			if (unit?.stamp !== stamp) {
				const p = statusWork({ project_root: root, work_id: id }).projection;
				unit = {
					stamp,
					items: p.requirements,
					id,
					title: p.title || id,
					lifecycle: p.lifecycle,
					contract: p.completion_contract,
					ids: [],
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
		} catch {
			unitsData.push({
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
	return unitsData;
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
export async function snapshot(
	root: string,
	cache: Map<string, Unit>,
	usageReader?: (
		roots: string[],
	) => Promise<import("../core/codex_usage.js").Usage>,
	onRoots?: (paths: string[]) => void,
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
	const [usage, agents, workers, terms] = await Promise.all([
		usageReader?.(roots),
		orcaRows(roots, ["agent", "list"], "agents"),
		orcaRows(roots, ["orchestration", "worker-list"], "workers"),
		orcaRows(roots, ["terminal", "list"], "terminals"),
	]);
	const events = roots.flatMap((p) => observations(p));
	const fallback = events.some(
		(r) => r.kind === "agent" && !r.ended && Date.now() - r.started < 90000,
	)
		? []
		: await codexRows(roots);
	function activity(kind: string) {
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
		if (kind === "agent") rows.unshift(...fallback);
		if (!rows.length) rows.push("관측 없음 · 훅 연결 미확인");
		if (roots.some(hadError)) rows.unshift("최근 10분 수집 오류");
		return rows;
	}
	return {
		autopilot: projectAutopilot(roots),
		...({ speedAt: lastSpeedCheck() } as { speedAt?: number }),
		...(usage ? { usage } : {}),
		units: works(root, cache),
		agents,
		workers,
		terms,
		sub: activity("agent"),
		shell: activity("shell"),
	};
}
export type Snapshot = Awaited<ReturnType<typeof snapshot>>;
export function autopilotLabel(s: Snapshot) {
	const active = s.autopilot;
	if (!active.length) return "AUTOPILOT OFF";
	const details = active.map(({ work, until, resume, watch, hook }) => {
		const end = new Date(until + 32400000).toISOString().slice(11, 16);
		return `${resume ? "터미널 지정" : "터미널 미지정"}${watch === undefined ? "" : " · Watch " + (watch ? "ON" : "OFF")}${hook === undefined ? "" : " · 훅 " + (hook ? "최근 수신" : "미확인")} · ${end}까지 KST · ${work}`;
	});
	return `● AUTOPILOT ON${active.length > 1 ? " (" + active.length + ")" : ""} · ${details.join(" / ")}`;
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
export function plain(s: Snapshot) {
	return [
		autopilotLabel(s),
		...(s.usage
			? [
					`Codex 주간 잔여 ${s.usage.weeklyRemaining === undefined ? "미확인" : s.usage.weeklyRemaining + "%"} · 60분 토큰 ${s.usage.available === false ? "미확인" : `프로젝트 ${s.usage.projectTokens} / 로컬 전체 ${s.usage.totalTokens}`}${tokenRate(s.usage, s.speedAt)}${s.usage.partial ? " · 부분 집계" : ""}`,
				]
			: []),
		"Work",
		...s.units.flatMap((u) => {
			if (u.lifecycle === "error") return ["! " + u.id + " · 원장 조회 실패"];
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
		...s.sub,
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
