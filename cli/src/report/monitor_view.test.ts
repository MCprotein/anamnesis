import { stripVTControlCharacters as strip } from "node:util";
import { expect, it } from "vitest";
import type { Snapshot, Unit } from "../commands/monitor.js";
import { terminalInput } from "../dispatch/monitor.js";
import { click, fit, initial, navigate, render } from "./monitor_view.js";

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
it("expands sibling Work in place and applies explicit filters independently", () => {
	const v = initial();
	const other = {
		...unit,
		id: "second",
		title: "두번째 Work",
		items: [
			...unit.items,
			{
				...unit.items[0]!,
				id: "r2",
				summary: "완료 항목",
				status: "verified" as const,
			},
		],
	};
	const sample = { ...data, units: [...data.units, other] };
	const draw = () => render(sample, v, "P", 92, 48, "now").map(strip);
	const tap = (name: string) => {
		const y = draw().findIndex((l) => l.includes(name)) + 1;
		expect(y).toBeGreaterThan(0);
		click(v, sample, 3, y, 48);
		return y;
	};
	navigate(v, sample, "2", 48);
	const before = tap("두번째 Work");
	expect(draw()[before - 1]).toContain("두번째 Work");
	expect(draw().join("")).not.toContain("완료 항목");
	tap("진행 작업 이름");
	expect(draw().filter((l) => l.includes("막힌 작업"))).toHaveLength(2);
	const all = v.hits.find(
		(t) => t.key === "filter" && t.id === "second" && t.filter === 0,
	)!;
	for (let n = 0; n < 2; n++) {
		click(v, sample, all.left, all.y, 48);
		expect(draw().join("")).toContain("완료 항목");
	}
	expect(v.filters.has(unit.id)).toBe(false);
	tap("진행 작업 이름");
	expect(draw().join("")).toContain("완료 항목");
	tap("완료 항목");
	expect(draw().join("")).toMatch(
		/2026-12-21 08:00:00 KST[\s\S]*완료 조건 본문[\s\S]*문서 \[2J[\s\S]*sourceA/,
	);
	expect(render(data, v, "P", 92, 48, "now").join("")).not.toContain("sourceA");
});
it("lays out activity side by side only when both panels fit and keeps Korean rows in bounds", () => {
	for (const w of [38, 77, 130]) {
		const lines = render(data, initial(), "P", w, 30, "now");
		expect(lines).toHaveLength(30);
		for (const [code, caption] of [
			[34, "검증 완료"],
			[3, "진척 추정"],
			[34, "완료 0 / 1"],
		] as const) {
			const line = lines.find((l) => l.includes(caption))!;
			expect(line.startsWith("\x1b[1;38;5;" + code + "m")).toBe(true);
			expect(line.split("\x1b[0m")[0]).toContain(caption);
		}
		expect(lines.map(strip).join("\n")).toMatch(
			/█+ 검증 완료 100%\n░+ 진척 추정 0%\n░+ 완료 0 \/ 1  막힘 1개/,
		);
		expect(lines.join("")).toContain("\x1b[1;38;5;1m");
		const text = lines.map(strip);
		expect(
			text.some((l) => l.includes("에이전트  /") && l.includes("터미널  /")),
		).toBe(w === 130);
		for (const line of text) expect(fit(line, w - 1)).toBe(line);
	}
});
it("opens and folds evidence inline and switches to combined activity with SGR clicks", () => {
	const v = initial(),
		keys: string[] = [];
	const screen = () => render(data, v, "P", 80, 36, "now").map(strip);
	const input = terminalInput(
		(s) => keys.push(s),
		(button, x, y) => {
			if (button === 0) click(v, data, x, y, 36);
			else if (button === 65) navigate(v, data, "down", 36);
		},
	);
	const feed = (text: string) => input.feed(Buffer.from(text));
	const before = screen();
	expect(before.findIndex((s) => s.includes("review"))).toBeLessThan(
		before.findIndex((s) => s.includes("진행 작업 이름")),
	);
	feed("\x1b[<0;1");
	feed("5;2M\x1b[<0;15;2m");
	const work = screen();
	expect(work.join("\n")).not.toContain("보관된 기록");
	const unitRow = work.findIndex((l) => l.includes("진행 작업 이름")) + 1;
	feed("\x1b[<0;4;" + unitRow + "M");
	const y = screen().findIndex((l) => l.includes("막힌 작업")) + 1;
	expect(y).toBeGreaterThan(0);
	const tap = "\x1b[<0;4;" + y + "M";
	feed(tap);
	expect(screen().join("\n")).toContain("sourceA");
	feed(tap);
	expect(screen().join("\n")).not.toContain("sourceA");
	feed("\x1b[<0;30;2M");
	const combined = screen().join("\n");
	expect(combined).toContain("review");
	expect(combined).toContain("git");
	feed("\x1b[<65;4;8Mq");
	expect(v.scroll).toBe(1);
	expect(keys).toEqual(["q"]);
	input.stop();
});
it("maps 1/2/3 and reports all six counts on a folded Work independently of goals", () => {
	const v = initial();
	const items = (
		[
			"in_progress",
			"pending",
			"blocked",
			"implemented_unverified",
			"verified",
			"waived",
			"pending",
		] as const
	).map((status, i) => ({ ...unit.items[0]!, id: String(i), status }));
	const sample = { ...data, units: [{ ...unit, items, ids: ["6"] }] };
	const show = () =>
		render(sample, v, "P", 43, 30, "now").map(strip).join("\n");
	navigate(v, sample, "2", 30);
	expect(show()).not.toContain("막힌 작업");
	for (const text of [
		"총 6건",
		"진행 중 1",
		"대기 1",
		"막힘 1",
		"검증 대기 1",
		"검증됨 1",
		"면제 1",
		"큰 목표 1",
	])
		expect(show()).toContain(text);
	navigate(v, sample, "return", 30);
	expect(show()).toMatch(/하위 작업[\s\S]*\[ ▸ \] 2 \[막힘\] 막힌 작업/);
	navigate(v, sample, "3", 30);
	expect(show()).toContain("터미널  /");
	navigate(v, sample, "1", 30);
	expect(show()).toContain("진행 작업   1 / 1");
});
