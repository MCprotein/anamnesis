import { stripVTControlCharacters as strip } from "node:util";
import { expect, it } from "vitest";
import { plain, type Snapshot, type Unit } from "../commands/monitor.js";
import { terminalInput } from "../dispatch/monitor.js";
import {
	blinkRows,
	blinks,
	click,
	fit,
	initial,
	navigate,
	phase,
	pulse,
	render,
} from "./monitor_view.js";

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
	autopilot: [],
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
	expect(draw().filter((l) => l.includes("막힌 작업"))).toHaveLength(2);
	tap("진행 작업 이름");
	expect(draw().filter((l) => l.includes("막힌 작업"))).toHaveLength(1);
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
		/완료 조건 본문[\s\S]*2026-12-21 08:00:00 KST[\s\S]*문서 \[2J[\s\S]*sourceA/,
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
	const fold = "\x1b[<0;4;" + unitRow + "M";
	feed(fold);
	expect(screen().join("\n")).not.toContain("막힌 작업");
	feed(fold);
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
	show();
	navigate(v, sample, "return", 30);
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
	expect(show()).toMatch(/하위 작업[\s\S]*│ {3}▸ 2 막힘 {2}막힌 작업/);
	navigate(v, sample, "3", 30);
	expect(show()).toContain("터미널  /");
	navigate(v, sample, "1", 30);
	expect(show()).toContain("진행 작업   1 / 1");
});
function expanded() {
	const v = initial();
	v.diagnostics = true;
	return v;
}
it("shows fresh usage on every tab with warning thresholds and clears unavailable values", () => {
	const v = initial();
	for (const [remaining, color] of [
		[51, 34],
		[50, 215],
		[40, 1],
	] as const) {
		const sample = {
			...data,
			usage: {
				weeklyRemaining: remaining,
				projectTokens: 123456,
				totalTokens: 999999,
				partial: true,
				updatedAt: Date.parse("2026-12-21T00:00:00Z"),
			},
		};
		for (const page of [0, 1, 2]) {
			v.page = page;
			const lines = render(sample, v, "P", 160, 24, "now");
			expect(lines[2]).toContain(
				`\x1b[1;38;5;${color}m주간 잔여 ${remaining}%`,
			);
			expect(strip(lines[2]!)).toContain("부분 집계");
			const details = render(
				sample,
				{ ...v, diagnostics: true },
				"P",
				160,
				24,
				"now",
			)
				.map(strip)
				.join("\n");
			expect(details).toContain(
				"60분 토큰 프로젝트 123,456 / 로컬 전체 999,999 · 부분 집계",
			);
			expect(details).toContain("한도 조회 09:00:00 KST");
		}
	}
	expect(strip(render(data, v, "P", 160, 24, "now")[2]!)).toContain(
		"AUTOPILOT OFF",
	);
	const unknown = {
		...data,
		usage: { projectTokens: 0, totalTokens: 0, partial: false, updatedAt: 0 },
	};
	expect(strip(render(unknown, v, "P", 160, 24, "now")[2]!)).toContain(
		"주간 잔여 미확인",
	);
});
it("keeps usage rows bounded and Work click targets aligned in compact terminals", () => {
	const sample = {
		...data,
		autopilot: [{ work: "work-1", until: 0, resume: true }],
		usage: {
			weeklyRemaining: 40,
			projectTokens: 123,
			totalTokens: 456,
			partial: true,
			updatedAt: 0,
		},
	};
	for (const columns of [20, 38, 77, 130]) {
		for (const height of [8, 12, 20, 30]) {
			const v = initial();
			v.page = 1;
			const lines = render(sample, v, "P", columns, height, "now").map(strip);
			expect(lines).toHaveLength(height);
			expect(lines[3]).toContain(columns < 33 ? "ON" : "AUTOPILOT ON");
			for (const line of lines) expect(fit(line, columns - 1)).toBe(line);
			const target = v.hits.find((h) => h.key === "unit")!;
			expect(lines[target.y - 1]).toContain("진행 작업");
			expect(v.opened.has(unit.id)).toBe(true);
			click(v, sample, target.left, target.y, height);
			expect(v.opened.has(unit.id)).toBe(false);
			expect(v.hits.some((h) => h.y === 3)).toBe(false);
		}
	}
});
it("distinguishes restart from stop checks across all tabs and plain output", () => {
	expect(plain(data)).toContain("AUTOPILOT OFF");
	for (const resume of [true, false]) {
		const sample = {
			...data,
			autopilot: [
				{
					work: "work-1",
					until: Date.parse("2026-02-01T08:00:00+09:00"),
					resume,
				},
			],
		};
		const expected = `● AUTOPILOT ON · ${resume ? "터미널 지정" : "터미널 미지정"} · 08:00까지 KST · work-1`;
		expect(plain(sample)).toContain(expected);
		for (const page of [0, 1, 2]) {
			const v = expanded();
			v.page = page;
			expect(
				render(sample, v, "P", 110, 20, "now").map(strip).join(""),
			).toContain(expected);
		}
	}
});

it("shows watch and hook separately from the terminal and local rates on narrow screens", () => {
	const sample = {
		...data,
		speedAt: 0,
		autopilot: [
			{ work: "w", until: 0, resume: false, watch: true, hook: false },
		],
		usage: {
			projectTokens: 0,
			projectFive: 20,
			projectFifteen: 30,
			totalTokens: 90,
			five: 50,
			fifteen: 90,
			partial: false,
			updatedAt: 0,
		},
	};
	for (const output of [
		plain(sample),
		render(sample, expanded(), "P", 80, 24, "now").map(strip).join("\n"),
	]) {
		expect(output).toContain("터미널 미지정 · Watch ON · 훅 미확인");
		expect(output).toContain("로컬 분당(5분/15분) 10 / 6");
		expect(output).toContain("프로젝트 4 / 2");
		expect(output).toContain("로컬 점검 지연 09:00:00");
	}
});

it("keeps dated activity and its name visible at the split breakpoint", () => {
	const sample = {
		...data,
		sub: ["12-20 23:59:59 → 00:00:02  결과 전송 · deployment_review"],
	};
	const v = initial();
	navigate(v, sample, "3", 30);
	expect(
		render(sample, v, "P", 112, 30, "now").map(strip).join("\n"),
	).toContain(sample.sub[0]);
});

it("distinguishes a stale watcher from a stopped guard and shows plan counts", () => {
	const guard = {
		work: "work-1",
		until: 1,
		resume: true,
		watch: false,
		hook: true,
		watchAt: 0,
		hookAt: 60000,
		ready: ["r1"],
		approval: ["r2"],
		waiting: [],
	};
	const sample = { ...data, autopilot: [guard] };
	const line = render(sample, expanded(), "P", 160, 24, "now")
		.map(strip)
		.join("\n");
	expect(line).toContain("AUTOPILOT ON (제한)");
	expect(line).toContain("Watch OFF 09:00 · 훅 최근 수신 09:01");
	expect(line).toContain("실행 후보 1 승인 대기 1 의존 대기 0");
	expect(
		plain({ ...data, autopilot: [{ ...guard, reason: "expired" }] }),
	).toContain("AUTOPILOT OFF · 시간 만료 · work-1");
});

it("separates actual progress, external waits and delivery from account usage", () => {
	const guard = {
		work: "open",
		until: 1,
		resume: true,
		watch: true,
		hook: false,
		holds: 1,
		wakes: 2,
		ready: ["r2"],
		approval: [],
		waiting: ["r1"],
		externalApproval: 1,
	};
	const sample = {
		...data,
		autopilot: [guard],
		usage: {
			projectTokens: 0,
			totalTokens: 100,
			partial: true,
			updatedAt: 0,
			efficiency: {
				windows: [{ minutes: 5, perMinute: 0, events: 0 }],
				repeatedQueries: 2,
				repeatedFailures: 0,
				attributedTokens: 0,
				unattributedTokens: 100,
			},
		},
	};
	for (const output of [
		plain(sample),
		render(sample, expanded(), "P", 100, 24, "now").map(strip).join("\n"),
	]) {
		expect(output).toContain("Watch는 터미널 종료 전이만 감시");
		expect(output).toContain("진행 중 0 · 검증 완료 0 · 막힘 1 · 후보 1");
		expect(output).toContain("다른 Work  승인 대기 1");
		expect(output).toContain(
			"직전 미확인/분 · 사용량 이벤트 0건 · 건당 미확인",
		);
		expect(output).toContain("조회 2 · 실패 0 · 미귀속 100 토큰");
	}
	expect(
		plain({
			...sample,
			autopilot: [{ ...guard, expecting: true, sent: true }],
		}),
	).toContain("전달 후 수신 확인 대기");
	expect(
		plain({ ...sample, autopilot: [{ ...guard, planHead: "old" }] }),
	).not.toContain("다른 Work");
	expect(
		plain({
			...sample,
			autopilot: [{ ...guard, reason: "delivery_unconfirmed" }],
		}),
	).toContain("터미널 수신 확인");
});

it("renders noncached rates and distinguishes recovered input from compaction", () => {
	const d = {
		net: 30000,
		output: 80,
		previous: 15000,
		postCompact: 1000,
		cacheDip: 0,
		subagent: 300,
	};
	const sample = {
		...data,
		usage: {
			projectTokens: 30000,
			totalTokens: 30000,
			partial: false,
			updatedAt: 0,
			diagnostics: { five: d, fifteen: d, projectFive: d, projectFifteen: d },
			efficiency: {
				windows: [],
				repeatedQueries: 0,
				repeatedFailures: 0,
				attributedTokens: 0,
				unattributedTokens: 30000,
			},
		},
	};
	expect(plain(sample)).toContain(
		"비캐시 입력+출력/분(5분/15분) 6,000 / 2,000",
	);
	const v = expanded();
	const output = render(sample, v, "P", 100, 28, "now").map(strip).join("\n");
	expect(output).toMatch(/프로젝트 비캐시 +6,000 +2,000/);
	expect(output).toMatch(/직전 로컬 비캐시 +3,000 +1,000/);
	expect(output).toContain("압축 직후 입력 1,000");
	const small = () =>
		render(sample, v, "P", 60, 12, "now").map(strip).join("\n");
	expect(small()).toContain("[ ] 1/");
	expect(v.hits.every((hit) => hit.y <= 10)).toBe(true);
	navigate(v, sample, "]", 12);
	expect(small()).toContain("[ ] 2/");
	expect(small()).toContain("진행 작업");
	navigate(v, sample, "[", 12);
	expect(small()).toContain("[ ] 1/");
});

it("folds diagnostics in place across clicks, refresh and keyboard navigation", () => {
	const v = initial();
	const sample = {
		...data,
		speedAt: 0,
		usage: {
			projectTokens: 0,
			totalTokens: 0,
			partial: false,
			updatedAt: 0,
			weeklyRemaining: 51,
		},
	};
	const draw = () =>
		render(sample, v, "P", 110, 28, "now").map(strip).join("\n");
	expect(draw()).toContain("점검 지연");
	expect(draw()).not.toContain("60분 토큰");
	expect(draw()).toContain("비캐시  미확인");
	const hit = v.hits.find((t) => t.key === "d")!;
	click(v, sample, 3, hit.y, 28);
	expect(draw()).toContain("60분 토큰");
	navigate(v, sample, "escape", 28);
	expect(draw()).not.toContain("60분 토큰");
	navigate(v, sample, "d", 28);
	expect(draw()).toContain("한도 조회");
	expect(v.unit).toBe(unit.id);
});

it("shows Claude usage without Codex usage and merges its activity rows", () => {
	const totals = { total: 1000, net: 500, subagent: 250 };
	const window = { project: totals, local: totals };
	const sample: Snapshot = {
		...data,
		sub: ["Claude reviewer · 작업 중 추정"],
		claude: {
			available: true,
			partial: false,
			five: window,
			fifteen: window,
			sixty: window,
			sessions: { live: [], waiting: 0, total: 0, ended: [] },
			sessionIds: [],
			agents: { live: [], waiting: 0, total: 0, ended: [] },
			shells: { live: [], waiting: 0, total: 0, ended: [] },
		},
	};
	for (const [w, h] of [
		[60, 20],
		[120, 40],
	] as const) {
		const v = initial();
		const lines = render(sample, v, "P", w, h, "now").map(strip);
		expect(lines).toHaveLength(h);
		expect(lines.some((l) => /Claude .*비캐시 +100\/분/.test(l))).toBe(true);
		expect(lines.join("\n")).toContain("서브에이전트 25%");
		expect(lines.join("\n")).not.toContain("Codex");
		navigate(v, sample, "d", h);
		const open = render(sample, v, "P", w, h, "now").map(strip);
		expect(open).toHaveLength(h);
		expect(open.join("\n")).toContain("Claude 60분 토큰");
	}
	const partial = {
		...sample,
		claude: { ...sample.claude!, partial: true },
	};
	const text = render(partial, initial(), "P", 120, 40, "now")
		.map(strip)
		.join("\n");
	expect(text).toMatch(/Claude .*비캐시 +100\/분.* · 부분 집계/);
	expect(text).not.toContain("서브에이전트 25%");
	expect(plain(sample)).toContain(
		"Claude 비캐시/분(5분/15분) 프로젝트 100 / 33",
	);
	expect(plain(data)).not.toContain("Claude");
});

it("counts emoji and decomposed Hangul as terminals draw them", () => {
	expect(fit("✅ab", 3)).toBe("✅a");
	const hangul = "한글".normalize("NFD");
	expect(fit(hangul + "ab", 5)).toBe(hangul + "a");
	expect(fit("e\u0301ab", 2)).toBe("e\u0301a");
});

it("shortens long rows in the overview and wraps them in the tab", () => {
	const sample = {
		...data,
		sub: ["[작업중] dev · " + "긴 설명 ".repeat(20) + "끝"],
	};
	const v = initial();
	const text = () => render(sample, v, "P", 80, 40, "now").map(strip);
	expect(text().join("\n")).not.toContain("끝");
	v.page = 2;
	const lines = text();
	expect(lines.join("\n")).toContain("끝");
	expect(
		lines.filter((l) => l.includes("●") && l.includes("dev")),
	).toHaveLength(1);
	const box = lines.filter((l) => l.startsWith("│"));
	expect(new Set(box.map((l) => fit(l, 200).trimEnd().at(-1)))).toEqual(
		new Set(["│"]),
	);
});

it("keeps live workers above five released workers and colors Claude states", () => {
	const sample = {
		...data,
		sub: [
			"에이전트  작업중 1 / 대기 1 / 전체 3",
			"[작업중] failed",
			"[대기] mate",
			"[완료] check",
		],
		shell: ["[실패] build"],
		workers: [
			...Array.from(
				{ length: 8 },
				(_, i) => "time · " + i + " · released · exited",
			),
			"time · active · working",
		],
	};
	const v = initial();
	v.page = 2;
	const lines = render(sample, v, "P", 110, 50, "now");
	const text = lines.map(strip).join("\n");
	expect(text.match(/released/g)).toHaveLength(5);
	expect(text.indexOf("active")).toBeGreaterThan(0);
	expect(text.indexOf("active")).toBeLessThan(text.indexOf("released"));
	for (const [state, color] of [
		["작업중", 46],
		["대기", 80],
		["완료", 245],
		["실패", 1],
	] as const)
		expect(lines.find((l) => l.includes("[" + state + "]"))).toContain(
			"38;5;" + color + "m●",
		);
});

it("blinks only rows that work now and keeps their width", () => {
	const sample = {
		...data,
		sub: ["[작업중] dev", "[작업중 추정] quiet", "[대기] mate", "[완료] old"],
		shell: ["[작업중] build"],
		agents: [
			"미확인 → 진행 중 · claude · terminal · working · 4f6bb9",
			"미확인 → 미확인 · claude · working-dir · idle · 4f6bb8",
		],
		terms: ["미확인 → 진행 중 · 10b8972 · claude · live · 연결"],
	};
	for (const page of [0, 2])
		for (const w of [40, 170]) {
			const v = initial();
			v.page = page;
			const lines = render(sample, v, "P", w, 60, "now");
			const rows = lines.filter(blinks);
			const text = rows.map(strip).join("\n");
			expect(text.match(/\[작업중\]/g)).toHaveLength(2);
			if (page === 2 && w > 40) {
				expect(text).toContain("4f6bb9");
				expect(text).not.toContain("4f6bb8");
			}
			for (const line of rows) {
				expect(phase(line, "lit")).toBe(line);
				expect(phase(line, "dim")).toContain("38;5;22m●");
				expect(phase(line, "late")).toContain("38;5;215m●");
				expect(phase(line, "dim")).not.toContain("38;5;46m");
				expect(strip(phase(line, "dim"))).toBe(strip(line));
			}
		}
});

it("draws a gray dot for completed rows and a hollow one for unknown rows", () => {
	const sample = {
		...data,
		sub: ["[완료] old", "[세션 미확인] lost", "[실패] bad"],
		shell: ["12:51:11 → 12:51:12 · git · 호출 종료 · b97fef"],
		workers: [
			"미확인 → 미확인 · ctx_1 · succeeded · released · exited",
			"미확인 → 미확인 · ctx_2 · failed · released · exited",
		],
	};
	const v = initial();
	v.page = 2;
	const lines = render(sample, v, "P", 110, 50, "now");
	const has = (name: string, mark: string) =>
		expect(lines.find((l) => l.includes(name))).toContain(mark);
	has("[완료]", "38;5;245m● ");
	has("b97fef", "38;5;249m● ");
	has("[세션 미확인]", "38;5;249m○ ");
	has("ctx_1", "38;5;249m○ ");
	has("ctx_2", "38;5;1m● ");
	has("[실패]", "38;5;1m● ");
	expect(lines.filter(blinks)).toEqual([]);
});

it("opens the newest Work once and keeps a later fold across refreshes", () => {
	const v = initial();
	v.page = 1;
	const newer = { ...unit, id: "newer", title: "새 Work" };
	const draw = (sample: Snapshot) =>
		render(sample, v, "P", 92, 40, "now").map(strip).join("\n");
	const error = { ...unit, id: "bad", lifecycle: "error", error: "줄 3 손상" };
	const broken = { ...data, units: [error, unit] };
	expect(draw(broken)).toContain("막힌 작업");
	expect(draw(broken)).toContain("조회 실패 1");
	expect(draw(broken)).toContain("줄 3 손상");
	v.unit = unit.id;
	navigate(v, broken, "return", 40);
	expect(draw(broken)).not.toContain("막힌 작업");
	expect(draw(broken)).not.toContain("막힌 작업");
	draw({ ...data, units: [newer, unit] });
	expect([...v.opened]).toEqual(["newer"]);
});

it("shows blocked share, contract, goals, hidden and replaced items in a Work", () => {
	const make = (id: string, status: string, extra = {}) =>
		({
			...unit.items[0]!,
			id,
			status,
			summary: "요약 " + id,
			...extra,
		}) as Unit["items"][number];
	const items = [
		make("a", "blocked"),
		make("b", "pending"),
		make("c", "verified"),
		make("d", "waived", { superseded_by: "b" }),
		make("goal", "in_progress"),
	];
	const sample = { ...data, units: [{ ...unit, items, ids: ["goal"] }] };
	const v = initial();
	v.page = 1;
	const draw = () => render(sample, v, "P", 92, 60, "now").map(strip);
	const tap = (name: string) =>
		click(v, sample, 3, draw().findIndex((l) => l.includes(name)) + 1, 60);
	const text = () => draw().join("\n");
	expect(text()).toMatch(/█+░+ 막힘 1 \/ 3/);
	expect(text()).toContain("남은 작업 2 / 3 · 큰 목표 1 · 큰 목표 포함 검증");
	expect(text()).toContain("검증됨 1 · 면제 1 숨김");
	expect(text()).toContain("★ 큰 목표 1  진행 중 1");
	expect(text()).not.toContain("요약 goal");
	tap("★ 큰 목표 1");
	expect(text()).toContain("★ 요약 goal");
	expect(text()).toMatch(/│ ▸ 완료 조건 {2}완료 조건 본문/);
	tap("완료 조건 본문");
	expect(text()).toMatch(/│ ▾ 완료 조건[\s\S]*│ {3}완료 조건 본문/);
	tap("숨김");
	expect(text()).toContain("요약 d → b");
	tap("요약 d");
	expect(text()).toMatch(/대체됨\n.*│ {7}b/);
	tap("요약 b");
	expect(text()).toMatch(/대체함\n.*│ {7}d/);
	navigate(v, sample, "g", 60);
	expect(text()).toContain("★ 요약 goal");
	expect(text()).not.toContain("요약 a");
	// The keyboard reaches every row that a click can fold.
	navigate(v, sample, "u", 60);
	for (const task of ["#contract", "#goals", "goal", "a", "b"]) {
		navigate(v, sample, "down", 60);
		draw();
		expect(v.task).toBe(task);
	}
});

it("keeps the bars of a folded Work on one line", () => {
	const v = initial();
	v.page = 1;
	render(data, v, "P", 80, 30, "now");
	v.opened.clear();
	for (const w of [34, 48, 80, 130]) {
		const lines = render(data, v, "P", w, 30, "now").map(strip);
		const line = lines.find((l) => l.includes("검증 ") && l.includes("추정 "))!;
		expect(line).toContain("막힘");
		if (w >= 80) expect(line).toContain("░".repeat(10));
	}
});

it("splits a row into name, time and command only in the activity tab", () => {
	const sample = {
		...data,
		sub: [
			"에이전트  작업중 1 / 대기 0 / 전체 1",
			"[작업중] dev · general-purpose · opus-5-6 · high (bg)\n10:00:00 → 진행 (3m2s) · 하는 일",
		],
		shell: ["[작업중] 빌드\n10:00:00 → 진행 (5s)\nnpm run SECRET"],
	};
	for (const w of [80, 170]) {
		const v = initial();
		const draw = () => render(sample, v, "P", w, 30, "now").map(strip);
		const overview = draw().join("\n");
		expect(overview).toContain("작업중 1 / 대기 0 / 전체 1 ─");
		expect(overview).toContain(
			"dev · opus-5-6 · high · 10:00:00 → 진행 (3m2s)",
		);
		expect(overview).not.toContain("SECRET");
		v.page = 2;
		const tab = draw();
		const name = tab.findIndex((l) => l.includes("high (bg)"));
		expect(tab[name + 1]).toContain("    10:00:00 → 진행 (3m2s) · 하는 일");
		expect(tab.join("\n")).toContain("10:00:00 → 진행 (5s) · npm run SECRET");
		for (const [title, body] of [
			["에이전트  /", "하는 일"],
			["셸 · 터미널  /", "SECRET"],
		] as const) {
			const y = tab.findIndex((l) => l.includes(title));
			const x = tab[y]!.indexOf(title);
			const tap = () => {
				const line = draw().findIndex((l) => l.includes(title));
				// Korean letters use two cells, so a click near the title is enough.
				click(v, sample, w === 170 && x > 60 ? 100 : 5, line + 1, 30);
			};
			tap();
			expect(draw().join("\n")).not.toContain(body);
			expect(draw().join("\n")).toContain("[ ▸ ] " + title);
			tap();
			expect(draw().join("\n")).toContain(body);
		}
		navigate(v, sample, "a", 30);
		expect(draw().join("\n")).not.toContain("하는 일");
		v.page = 0;
		expect(draw().join("\n")).toContain("하는 일");
	}
});

it("moves the fold targets of the activity tab with the scroll", () => {
	const sample = {
		...data,
		sub: Array.from({ length: 30 }, (_, i) => "[작업중] dev" + i),
	};
	const v = initial();
	v.page = 2;
	const draw = () => render(sample, v, "P", 80, 24, "now").map(strip);
	draw();
	for (let i = 0; i < 40; i++) navigate(v, sample, "down", 24);
	const y = draw().findIndex((l) => l.includes("셸 · 터미널  /")) + 1;
	expect(v.scroll).toBeGreaterThan(0);
	expect(v.hits.some((t) => t.key === "a")).toBe(false);
	click(v, sample, 5, y, 24);
	expect([...v.folded]).toEqual(["s"]);
});

it("keeps Work folded after the newest one ends", () => {
	const v = initial();
	v.page = 1;
	const newer = { ...unit, id: "newer", title: "새 Work" };
	const both = { ...data, units: [newer, unit] };
	const draw = (sample: Snapshot) => render(sample, v, "P", 92, 40, "now");
	draw(both);
	v.unit = unit.id;
	navigate(v, both, "return", 40);
	draw(both);
	navigate(v, both, "return", 40);
	draw(both);
	expect(v.opened.has(unit.id)).toBe(false);
	draw({ ...data, units: [{ ...newer, lifecycle: "completed" }, unit] });
	expect(v.opened.has(unit.id)).toBe(false);
});

it("keeps the scrolled rows still when a new Work appears above", () => {
	const items = Array.from({ length: 60 }, (_, i) => ({
		...unit.items[0]!,
		id: "r" + i,
		status: "pending",
	})) as Unit["items"];
	const old = { ...unit, items, ids: [] };
	const newer = { ...old, id: "newer", title: "새 Work" };
	const v = initial();
	v.page = 1;
	const draw = (units: Unit[]) =>
		render({ ...data, units }, v, "P", 92, 24, "now").map(strip);
	draw([old]);
	for (let i = 0; i < 30; i++) {
		navigate(v, { ...data, units: [old] }, "down", 24);
		draw([old]);
	}
	const before = draw([old]);
	expect(v.treeScroll).toBeGreaterThan(0);
	expect(draw([newer, old])).toEqual(before);
	expect(v.opened.has("newer")).toBe(true);
	expect(draw([old])).toEqual(before);
});

it("keeps every count of a narrow activity panel", () => {
	const counts = "작업중 12 / 대기 10 / 세션 미확인 3 / 전체 30";
	const sample = {
		...data,
		sub: ["Claude 서브에이전트  " + counts],
		shell: [],
	};
	for (const w of [40, 80, 113, 120, 170]) {
		const v = initial();
		v.page = 2;
		const lines = render(sample, v, "P", w, 40, "now").map(strip);
		const text = lines.join("\n");
		// A narrow panel can wrap in the middle of a word.
		const plain = text.replace(/[│╭╮╰╯─\s]/g, "");
		for (const part of ["작업중12", "대기10", "전체30"])
			expect(plain).toContain(part);
		expect(lines.find((l) => l.includes("에이전트  /"))).toContain("╮");
	}
});

it("sets a Work title apart from the rows inside the Work", () => {
	const item = (id: string, status: string) =>
		({ ...unit.items[0]!, id, status }) as Unit["items"][number];
	const items = [item("r1", "blocked"), item("goal", "pending")];
	const done = [item("r2", "verified")];
	const make = (key: string): Unit[] =>
		["a", "b"].map((id) => ({
			...unit,
			id,
			title: "제목 " + id,
			ids: ["goal"],
			items: key === "u" ? [...items, ...done] : items,
		}));
	const cases = [42, 92].flatMap((w) =>
		(["u", "v"] as const).map((key) => [w, key] as const),
	);
	for (const [w, key] of cases) {
		const units = make(key);
		const v = initial();
		v.page = 1;
		v.unit = "a";
		render({ ...data, units }, v, "P", w, 90, "now");
		navigate(v, { ...data, units }, key, 90);
		v.opened.clear();
		for (const u of units) v.opened.add(u.id);
		// Expand the contract, the goals and one requirement too.
		for (const id of ["#contract", "#goals", "r1"])
			v.details.add(JSON.stringify(["a", id]));
		const raw = render({ ...data, units }, v, "P", w, 90, "now");
		const lines = raw.map(strip);
		const at = units.map((u) => lines.findIndex((l) => l.includes(u.title)));
		const text = lines.join("\n");
		expect(text).toContain("★ 큰 목표 1");
		expect(text).toContain(key === "u" ? "숨김" : "해당 항목 없음");
		for (const [n, i] of at.entries()) {
			// The selected title has its own color, and each reset restores it.
			const back = "\x1b[48;5;" + (n ? 238 : 24) + "m";
			expect(raw[i]!.startsWith(back)).toBe(true);
			expect(raw[i]!.endsWith("\x1b[0m" + back + "\x1b[0m")).toBe(true);
			for (const part of raw[i]!.split("\x1b[0m").slice(1, -1))
				expect(part.startsWith(back)).toBe(true);
			expect(fit(lines[i]!, w - 1)).toBe(lines[i]);
			expect(fit(lines[i]!, w - 2)).not.toBe(lines[i]);
		}
		const [first, second] = at as [number, number];
		expect(lines[second - 1]).toBe("");
		expect(lines[second - 2]).toMatch(/^ {2}╰── Work 접기/);
		for (const i of lines.keys()) {
			if (i <= first || i >= second - 2) continue;
			expect(lines[i]).toMatch(/^ {2}│/);
			expect(raw[i]).not.toContain("\x1b[48;5;");
		}
	}
});

it("fills the line of a clipped Work title", () => {
	const title = "가나다 a".repeat(30);
	for (let w = 20; w < 60; w++) {
		const v = initial();
		v.page = 1;
		v.shown.add(unit.id);
		const line = render(
			{ ...data, units: [{ ...unit, title }] },
			v,
			"P",
			w,
			40,
			"now",
		)
			.map(strip)
			.find((l) => l.startsWith("[ ▸ ] 가"))!;
		expect(line).toContain("…");
		expect(fit(line, w - 1)).toBe(line);
		expect(fit(line, w - 2)).not.toBe(line);
	}
});

it("does not move the view when Work outside of it changes", () => {
	const make = (id: string, n: number) =>
		({
			...unit,
			id,
			ids: [],
			items: Array.from({ length: n }, (_, i) => ({
				...unit.items[0]!,
				id: id + i,
				status: "pending",
			})),
		}) as Unit;
	const draw = (units: Unit[]) =>
		render({ ...data, units }, v, "P", 92, 24, "now")
			.map(strip)
			.filter((l) => /▸ [ab]\d+ /.test(l));
	const v = initial();
	v.page = 1;
	v.opened.add("b");
	draw([make("a", 60), make("b", 60)]);
	// The selected Work is below the view.
	v.unit = "b";
	v.treeScroll = 20;
	const above = draw([make("a", 60), make("b", 60)]);
	expect(above[0]).toContain("▸ a");
	expect(draw([make("a", 63), make("b", 60)])).toEqual(above);
	// The selected Work is above the view.
	v.unit = "a";
	v.treeScroll = 90;
	const below = draw([make("a", 63), make("b", 60)]);
	expect(below[0]).toContain("▸ b");
	expect(draw([make("a", 66), make("b", 60)])).toEqual(below);
});

it("alternates the pulse and stops it when the data is late", () => {
	expect(pulse("lit", 0)).toBe("dim");
	expect(pulse("dim", 15000)).toBe("lit");
	expect(pulse("lit", 15001)).toBe("late");
	expect(pulse("late", 15001)).toBe("late");
	expect(pulse("late", 0)).toBe("lit");
	expect(pulse("lit", 0, false)).toBe("late");
	const lit = "\x1b[38;5;46m● \x1b[0mbusy";
	expect(blinkRows(["title", lit, "old"], "dim")).toBe(
		"\x1b[2;1H\x1b[38;5;22m● \x1b[0mbusy\x1b[K",
	);
	expect(blinkRows(["title"], "dim")).toBe("");
});

it("indents a Codex subagent below its parent and keeps the panel aligned", () => {
	const sample = {
		...data,
		sub: [
			"에이전트  작업중 1 / 대기 0 / 미확인 1 / 전체 2",
			"[상태 미확인] Codex · 플러그인 작업 a1b2c3 · gpt-6.3-astra · low\n10:00:00 → 미확인",
			"└ [작업중] Codex · " +
				"reviewer ".repeat(12) +
				"\n10:00:00 → 진행 (3m2s)",
		],
	};
	for (const page of [0, 2])
		for (const w of [34, 80, 130]) {
			const v = initial();
			v.page = page;
			const lines = render(sample, v, "P", w, 40, "now");
			const text = lines.map(strip);
			const parent = text.findIndex((l) => l.includes("[상태 미확인]"));
			expect(text[parent]).toMatch(/^│ ○ \[상태 미확인\] Codex/);
			const child = text.findIndex((l) => l.includes("└ ● "));
			expect(text[child]).toMatch(/^│ └ ● \[작업중\] Codex/);
			expect(blinks(lines[child]!)).toBe(true);
			expect(blinks(lines[parent]!)).toBe(false);
			// The wide view shows two panels side by side.
			const edge = w === 130 ? 63 : w - 1;
			for (const l of [text[parent]!, text[child]!, text[child + 1]!])
				expect(fit(l, edge).at(-1)).toMatch(/[│╯]/);
		}
});

it("keeps ended subagents out of the overview and breaks a name at a space", () => {
	const sample = {
		...data,
		sub: [
			"에이전트  작업중 2 / 대기 0 / 전체 4",
			"[작업중] Codex · job\n10:00:00 → 진행 (3m2s)",
			"└ [완료] Codex · first\n10:00:00 → 10:01:00 (1m0s)",
			"└ [실패] Codex · second\n10:00:00 → 10:01:00 (1m0s)",
			"[작업중] Codex · other\n10:00:00 → 진행 (3m2s)",
			"└ [작업중] Codex · third\n10:00:00 → 진행 (3m2s)",
			"└ [작업중] Codex · fourth\n10:00:00 → 진행 (3m2s)",
			"[작업중] Claude · long-reviewer · general-purpose · opus-5-6 · medium (bg)\n10:00:00 → 진행 (3m2s)",
		],
		agents: [],
		workers: [],
	};
	const v = initial();
	const draw = () => render(sample, v, "P", 80, 40, "now").map(strip);
	const overview = draw().join("\n");
	expect(overview).toContain("long-reviewer");
	expect(overview).toContain("third");
	expect(overview).not.toMatch(/first|second|fourth/);
	expect(overview).toContain("+3건");
	v.page = 2;
	const tab = draw();
	expect(tab.join("\n")).toMatch(/└ ● \[완료\] Codex · first/);
	expect(tab.some((l) => /^│ {3}\(bg\) +│$/.test(l))).toBe(true);
});
