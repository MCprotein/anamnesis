import type { Night } from "./night_state.js";
import type { ProjectedRequirement } from "./work_projection.js";

export type Plan = NonNullable<Night["plan"]>;

export function executionPlan(
	flags: Record<string, string | boolean>,
	requirements: ProjectedRequirement[],
	head: string,
	progress: string,
): Plan {
	const seen = new Set<string>();
	const byId = new Map(requirements.map((r) => [r.id, r.status]));
	function group(key: string) {
		if (flags[key] === undefined && key !== "ready") return [];
		const raw = flags[key];
		if (typeof raw !== "string")
			throw new Error("Provide --" + key + " with requirement IDs");
		const ids = raw.split(",");
		if (ids.length > 64) throw new Error("Too many requirement IDs");
		for (const id of ids) {
			const status = byId.get(id);
			if (
				!/^[a-zA-Z0-9_.-]{1,128}$/.test(id) ||
				seen.has(id) ||
				!status ||
				!(
					status === "in_progress" ||
					status === "implemented_unverified" ||
					(key !== "ready" && (status === "pending" || status === "blocked"))
				)
			)
				throw new Error(
					"Invalid, duplicate or ineligible requirement in --" + key,
				);
			seen.add(id);
		}
		return ids;
	}
	return {
		head,
		progress,
		ready: group("ready"),
		approval: group("approval"),
		waiting: group("waiting"),
	};
}

export function planPrompt(plan: Plan) {
	if (plan.inferred)
		return (
			"연결된 Work의 재확인 후보: " +
			plan.ready.join(", ") +
			". 이 목록은 실행 승인이 아닙니다. 최신 사용자 지시와 작업 범위, 의존성, 권한, 기존 담당을 먼저 확인하세요. 중단·변경 지시나 전체 승인 대기, 한도에 걸리면 멈추세요. 승인·의존 대기 항목과 이미 실행 중인 일은 제외하고, 독립적으로 가능한 기존 작업만 이어가세요. 새 근거가 없으면 반복하지 마세요."
		);

	return (
		"기존 권한 안에서 다음 독립 항목만 재확인해: " +
		plan.ready.join(", ") +
		". 승인 대기: " +
		(plan.approval.join(", ") || "없음") +
		". 의존 대기: " +
		(plan.waiting.join(", ") || "없음") +
		". 권한·의존성이 변했거나 이미 진행 중인 담당이 있으면 중복 실행하지 마. 실행 가능하면 해당 항목만 이어가. 이 지시는 승인이나 범위 확대가 아니야."
	);
}

export const planReminder =
	"일부 항목만 막히면 독립 작업부터 계속해. 턴을 끝내기 전 새 근거와 독립적으로 진행 가능한 활성 항목이 있으면 anamnesis autopilot plan --ready ID [--approval ID] [--waiting ID]로 실제 ID를 쉼표로 나눠 기록해. 별도 Work의 대기는 --external-approval WORK:ID 또는 --external-waiting WORK:ID로 등록해. 출력된 대기 표시는 단독 줄로 써. 전체 중단·승인 필요 시 등록하지 마.";

type ExternalWait = NonNullable<Plan["external"]>[number];
type WaitSource = (work: string) => {
	repository: string;
	revision: string;
	requirements: Pick<ProjectedRequirement, "id" | "status" | "superseded_by">[];
};

export function externalWaits(
	flags: Record<string, string | boolean>,
	current: string,
	read: WaitSource,
) {
	const waits: ExternalWait[] = [];
	const seen = new Set<string>();
	const cache = new Map<string, ReturnType<WaitSource>>();
	for (const reason of ["approval", "waiting"] as const) {
		const raw = flags["external-" + reason];
		if (raw === undefined) continue;
		if (typeof raw !== "string" || raw.length > 16511)
			throw new Error("Provide WORK:ITEM pairs");
		for (const pair of raw.split(",")) {
			const [work, item] = pair.split(":");
			if (
				!work ||
				!item ||
				!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}:[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(
					pair,
				) ||
				work === current ||
				seen.has(pair) ||
				seen.size >= 64
			)
				throw new Error("Invalid or duplicate external WORK:ITEM");
			seen.add(pair);
			const source = cache.get(work) ?? read(work);
			cache.set(work, source);
			const req = source.requirements.find((r) => r.id === item);
			if (
				!req ||
				req.superseded_by ||
				![
					"pending",
					"blocked",
					"in_progress",
					"implemented_unverified",
				].includes(req.status)
			)
				throw new Error("Ineligible external wait");
			waits.push({
				work,
				item,
				reason,
				repository: source.repository,
				revision: source.revision,
			});
		}
	}
	return waits;
}

export function waitLabels(plan: Plan) {
	return [
		...plan.approval.map((id) => id + " 승인 대기"),
		...plan.waiting.map((id) => id + " 의존 대기"),
		...(plan.external ?? []).map(
			(w) =>
				"[Work " +
				w.work +
				":" +
				w.item +
				"] " +
				(w.reason === "approval" ? "승인" : "의존") +
				" 대기",
		),
	];
}
