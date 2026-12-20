import { stripVTControlCharacters as strip } from "node:util";
import { expect, it } from "vitest";
import type { Snapshot, Unit } from "../commands/monitor.js";
import { fit, initial, navigate, render } from "./monitor_view.js";

const unit: Unit = {
	id: "open",
	title: "진행 작업 이름",
	lifecycle: "open",
	stamp: "",
	ids: [],
	contract: "완료 조건 본문",
	items: [
		{
			id: "r1",
			status: "blocked",
			summary: "막힌 작업",
			updated_at: "2026-12-20T23:00:00Z",
			source_event_ids: ["sourceA"],
			evidence_refs: ["문서\x1b[2J"],
		},
	],
};
const data: Snapshot = {
	units: [
		{ ...unit, id: "old", title: "보관된 기록", lifecycle: "completed" },
		unit,
	],
	agents: ["busy"],
	workers: [],
	sub: ["review"],
	shell: ["git"],
	terms: [],
};
it("keeps work selection through filtering and does not silently switch evidence after a refresh", () => {
	const v = initial();
	const show = () => strip(render(data, v, "P", 72, 28, "now").join("\n"));
	expect(show()).not.toContain("보관된 기록");
	navigate(v, data, "f", 28);
	expect(show()).toContain("보관된 기록");
	for (const k of ["down", "return", "return"]) navigate(v, data, k, 28);
	expect(show()).toMatch(
		/2026-12-21 08:00:00 KST[\s\S]*완료 조건 본문[\s\S]*문서 \[2J[\s\S]*sourceA/,
	);
	render({ ...data, units: data.units.slice(0, 1) }, v, "P", 72, 28, "now");
	expect(v.detail).toBe(false);
});
it("lays out activity side by side only when both panels fit and keeps Korean rows in bounds", () => {
	for (const w of [38, 77, 130]) {
		const lines = render(data, initial(), "P", w, 30, "now");
		expect(lines).toHaveLength(30);
		expect(lines.join("")).toContain("\x1b[1;38;5;210m");
		const text = lines.map(strip);
		expect(
			text.some((l) => l.includes("에이전트  /") && l.includes("터미널  /")),
		).toBe(w === 130);
		for (const line of text) expect(fit(line, w - 1)).toBe(line);
	}
});
