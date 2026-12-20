import {
	clean,
	metrics,
	type Snapshot,
	type Unit,
} from "../commands/monitor.js";

const cyan = 81,
	green = 78,
	amber = 221,
	red = 210,
	violet = 147,
	muted = 246,
	white = 255;
const labels: Record<string, [string, number]> = {
	verified: ["검증됨", green],
	implemented_unverified: ["검증 대기", violet],
	in_progress: ["진행 중", cyan],
	pending: ["대기", amber],
	blocked: ["막힘", red],
	waived: ["면제", muted],
	open: ["진행", cyan],
	completed: ["완료", green],
	abandoned: ["중단", muted],
	superseded: ["대체", muted],
	error: ["조회 실패", red],
};
const filters = ["진행 작업", "전체 기록", "막힘"];
const itemFilters = ["전체", "미완료", "막힘", "검증 대기", "큰 목표"];
function width(c: string) {
	return c.codePointAt(0)! >= 0x2e80 ? 2 : 1;
}
function size(s: string) {
	return Array.from(s).reduce((n, c) => n + width(c), 0);
}
export function fit(s: string, w: number) {
	let out = "";
	for (const c of s) {
		w -= width(c);
		if (w < 0) break;
		out += c;
	}
	return out;
}
function paint(n: number, s: string, bold = false) {
	return "\x1b[" + (bold ? "1;" : "") + "38;5;" + n + "m" + s + "\x1b[0m";
}
type Span = [number, string, boolean?];
function row(w: number, ...parts: Span[]) {
	let result = "";
	for (const [color, text, b] of parts) {
		const raw = clean(text),
			clipped = fit(raw, w);
		if (clipped !== raw)
			return result + paint(color, fit(raw, w - 1) + (w > 0 ? "…" : ""), b);
		result += paint(color, raw, b);
		w -= size(raw);
	}
	return result;
}
function clock(t: string) {
	const d = new Date(t);
	return Number.isFinite(d.getTime())
		? new Date(+d + 32400000).toISOString().slice(0, 19).replace("T", " ") +
				" KST"
		: clean(t);
}
function label(state: string): Span {
	const [s, color] = Object.hasOwn(labels, state)
		? labels[state]!
		: ([state, muted] as const);
	return [color, " " + s + " ", true];
}
function meter(color: number, title: string, p: number, n: number): Span[] {
	const fill = Math.round((p * n) / 100);
	return [
		[color, title + " ", true],
		[color, "━".repeat(fill)],
		[240, "─".repeat(n - fill)],
		[color, String(p).padStart(4) + "%  ", true],
	];
}
export function initial() {
	return {
		page: 0,
		filter: 0,
		items: 0,
		unit: "",
		task: "",
		detail: false,
		scroll: 0,
	};
}
export type View = ReturnType<typeof initial>;
function units(data: Snapshot, v: View) {
	return data.units.filter(
		(u) =>
			v.filter === 1 ||
			u.lifecycle === "error" ||
			(u.lifecycle === "open" &&
				(!v.filter || metrics(u.items, u.ids).blocked)),
	);
}
function tasks(u: Unit, v: View) {
	return u.items.filter(
		(i) =>
			[
				true,
				!["verified", "waived"].includes(i.status),
				i.status === "blocked",
				i.status === "implemented_unverified",
				u.ids.includes(i.id),
			][v.items],
	);
}
function index(list: { id: string }[], id: string) {
	return Math.max(
		0,
		list.findIndex((i) => i.id === id),
	);
}
function move(list: { id: string }[], id: string, delta: number) {
	return (
		list[Math.min(list.length - 1, Math.max(0, index(list, id) + delta))]?.id ??
		""
	);
}
export function navigate(v: View, data: Snapshot, key: string, h: number) {
	const list = units(data, v),
		u = list[index(list, v.unit)];
	const delta =
		(
			{
				up: -1,
				k: -1,
				j: 1,
				down: 1,
				pageup: -Math.max(1, h - 8),
				pagedown: Math.max(1, h - 8),
			} as Record<string, number>
		)[key] ?? 0;
	if (delta) {
		if (v.page >= 2 || v.detail) v.scroll = Math.max(0, v.scroll + delta);
		else if (v.page === 1 && u) v.task = move(tasks(u, v), v.task, delta);
		else {
			v.unit = move(list, v.unit, delta);
			v.task = "";
			v.items = 0;
		}
		return;
	}
	if (key === "r") return;
	if (key === "escape" || key === "left") {
		if (v.detail) v.detail = false;
		else v.page = 0;
	} else if (key === "f" && v.page === 0) {
		v.filter = (v.filter + 1) % filters.length;
		v.unit = "";
		v.task = "";
	} else if ((key === "f" || key === "g") && v.page <= 1) {
		v.page = 1;
		v.items =
			key === "g"
				? v.items === 4
					? 0
					: 4
				: (v.items + 1) % itemFilters.length;
		v.detail = false;
		v.task = "";
	} else if (["return", "right", "e"].includes(key) && u && v.page <= 1) {
		if (!v.page) {
			v.unit = u.id;
			v.page = 1;
			v.items = 0;
			v.task = "";
		} else if (tasks(u, v).length) v.detail = !v.detail;
	} else {
		const p =
			({ w: 1, a: 2, s: 3, tab: (v.page + 1) % 4 } as Record<string, number>)[
				key
			] ?? (/^[0-3]$/.test(key) ? Number(key) : -1);
		if (p < 0) return;
		v.page = p;
		v.detail = false;
	}
	v.scroll = 0;
}
function group(
	w: number,
	title: string,
	color: number,
	rows: string[],
	limit: number,
) {
	const lines = [
		row(
			w,
			[color, "╭─ " + title + " ", true],
			[color, "─".repeat(Math.max(0, w - size(title) - 5)) + "╮"],
		),
	];
	for (const raw of rows.slice(0, limit)) {
		const c = /오류|불가|failed/.test(raw)
			? red
			: /미확인|idle/.test(raw)
				? amber
				: /live|busy|시작 관측|running/.test(raw)
					? green
					: muted;
		const text = clean(raw),
			space = Math.max(0, w - 6);
		const clipped = size(text) > space ? fit(text, space - 1) + "…" : text;
		lines.push(
			row(
				w,
				[color, "│ "],
				[c, "● "],
				[c === muted ? muted : white, clipped],
				[color, " ".repeat(Math.max(0, w - 5 - size(clipped))) + "│"],
			),
		);
	}
	if (!rows.length)
		lines.push(
			row(
				w,
				[color, "│ "],
				[muted, "기록 없음"],
				[color, " ".repeat(Math.max(0, w - 12)) + "│"],
			),
		);
	const more =
		rows.length > limit
			? " +" + (rows.length - limit) + "건 · 탭에서 보기 "
			: "";
	lines.push(
		row(
			w,
			[color, "╰─"],
			[muted, more],
			[color, "─".repeat(Math.max(0, w - size(more) - 3)) + "╯"],
		),
	);
	return lines;
}
function card(w: number, u: Unit, selected: boolean) {
	const m = metrics(u.items, u.ids),
		c = selected ? cyan : muted;
	const n = Math.max(0, Math.min(30, Math.floor((w - 29) / 2)));
	const lines = [
		row(w, [c, selected ? "▸ " : "  "], label(u.lifecycle), [
			white,
			" " + u.title,
			true,
		]),
	];
	if (u.lifecycle === "error") return lines;
	lines.push(
		row(
			w,
			[c, "  │ "],
			...meter(green, "검증", m.verified, n),
			...meter(amber, "추정", m.estimate, n),
		),
	);
	lines.push(
		row(
			w,
			[c, "  ╰ "],
			[white, "남음 " + m.remaining + " / " + m.total],
			[m.blocked ? red : muted, "    막힘 " + m.blocked],
			[muted, "    " + u.id],
		),
	);
	return lines;
}
function windowStart(pos: number, count: number, cap: number) {
	return Math.max(0, Math.min(count - cap, pos - Math.floor(cap / 2)));
}
function wrap(w: number, s: string) {
	const lines: string[] = [];
	let line = "",
		n = 0;
	for (const c of clean(s)) {
		if (n + width(c) > w) {
			lines.push(line);
			line = "";
			n = 0;
		}
		line += c;
		n += width(c);
	}
	return [...lines, line];
}
export function render(
	data: Snapshot,
	v: View,
	project: string,
	columns: number,
	height: number,
	time: string,
) {
	const w = Math.max(1, columns - 1),
		h = Math.max(1, height - 5);
	const list = units(data, v),
		pos = index(list, v.unit),
		u = list[pos];
	if (v.unit && v.unit !== u?.id) {
		v.task = "";
		v.detail = false;
		v.page = v.page === 1 ? 0 : v.page;
	}
	v.unit = u?.id ?? "";
	const head = [
		row(
			w,
			[cyan, " ◆ ANAMNESIS  ", true],
			[white, project, true],
			[muted, "   ·   " + time + "   ↻ 5s"],
		),
		row(
			w,
			...["0 개요", "1 Work", "2 에이전트", "3 셸"].map(
				(s, i): Span => [
					i === v.page ? cyan : muted,
					i === v.page ? " [ " + s + " ] " : "  " + s + "  ",
					i === v.page,
				],
			),
		),
	];
	let body: string[] = [],
		help = "↑↓ 선택   Enter 열기   f 필터   Esc 뒤로",
		scroll = false;
	const section = (title: string) =>
		row(
			w,
			[violet, " ━  " + title + "  ", true],
			[240, "─".repeat(Math.max(0, w - size(title) - 6))],
		);
	const wide = w >= 112;
	const pane = wide ? Math.floor((w - 2) / 2) : w;
	const agents = (limit: number) =>
		group(
			pane,
			"에이전트  /  A",
			violet,
			[
				...data.sub,
				...data.agents.map((x) => "Orca  " + x),
				...data.workers.map((x) => "Worker  " + x),
			],
			limit,
		);
	const shell = (limit: number) =>
		group(
			pane,
			"셸 · 터미널  /  S",
			cyan,
			[...data.shell, ...data.terms.map((x) => "Orca  " + x)],
			limit,
		);
	if (!v.page) {
		const limit = h >= 24 ? 4 : 2;
		const left = agents(limit),
			right = shell(limit);
		const panels =
			h < 14
				? []
				: wide
					? Array.from(
							{ length: Math.max(left.length, right.length) },
							(_, i) => (left[i] ?? " ".repeat(pane)) + "  " + (right[i] ?? ""),
						)
					: [...left, "", ...right];
		const cap = Math.max(1, Math.floor((h - panels.length - 2) / 4)),
			start = windowStart(pos, list.length, cap);
		body.push(
			section(
				filters[v.filter] +
					"   " +
					(u ? pos + 1 : 0) +
					" / " +
					list.length +
					"    ·    전체 " +
					data.units.length,
			),
		);
		for (const entry of list.slice(start, start + cap))
			body.push(...card(w, entry, entry === u), "");
		if (!u)
			body.push(row(w, [muted, "  표시할 작업 없음   ·   f 필터 변경"]), "");
		body.push(...panels);
		const room = Math.min(16, h - body.length - 4);
		if (u && room > 0) {
			const active = u.items.filter((i) => !u.ids.includes(i.id));
			const states = [
				"blocked",
				"in_progress",
				"implemented_unverified",
				"pending",
				"verified",
			];
			const counts: Span[] = [];
			for (const state of states) {
				const count = active.filter((i) => i.status === state).length;
				if (count) counts.push(label(state), [white, count + "  "]);
			}
			const recent = active
				.filter((i) => states.includes(i.status))
				.sort(
					(a, b) =>
						Number(b.status === "blocked") - Number(a.status === "blocked") ||
						b.updated_at.localeCompare(a.updated_at),
				);
			body.push(
				"",
				section("선택한 작업   /   최근 변경 · 막힘 우선"),
				row(w, ...counts),
				"",
			);
			for (const i of recent.slice(0, room))
				body.push(
					row(
						w,
						[muted, " " + clock(i.updated_at).slice(5, 16) + "  "],
						label(i.status),
						[muted, " " + i.id + "  "],
						[white, i.summary],
					),
				);
		}
	} else if (v.page === 1 && u) {
		const items = tasks(u, v),
			i = index(items, v.task),
			task = items[i];
		if (v.task && v.task !== task?.id) v.detail = false;
		v.task = task?.id ?? "";
		body.push(...card(w, u, true));
		if (task && v.detail) {
			scroll = true;
			help = "↑↓ 스크롤   PgUp/Dn 이동   Esc 목록";
			const block = (name: string, rows: string[]) => [
				section(name),
				...rows.flatMap((t) =>
					wrap(Math.max(2, w - 4), t).map((l) =>
						row(w, [muted, "  │ "], [white, l]),
					),
				),
			];
			body.push(
				row(
					w,
					label(task.status),
					[white, task.id, true],
					[muted, "   " + clock(task.updated_at)],
				),
				...block("요구사항", [task.summary]),
				...block("완료 조건", [u.contract || "미등록"]),
				...block(
					"근거  " + task.evidence_refs.length,
					task.evidence_refs.length ? task.evidence_refs : ["등록된 근거 없음"],
				),
				...block("출처 이벤트", task.source_event_ids),
			);
		} else {
			body.push(
				section(
					itemFilters[v.items] +
						"   " +
						(task ? i + 1 : 0) +
						" / " +
						items.length +
						"    ·    g 큰 목표",
				),
			);
			const cap = Math.max(1, h - body.length),
				start = windowStart(i, items.length, cap);
			for (const item of items.slice(start, start + cap))
				body.push(
					row(
						w,
						[cyan, item === task ? "▸ " : "  "],
						label(item.status),
						[muted, " " + item.id + "  "],
						[
							item === task ? cyan : white,
							(u.ids.includes(item.id) ? "★ " : "") + item.summary,
							item === task,
						],
					),
				);
			if (!task)
				body.push(row(w, [muted, "  해당 항목 없음   ·   f 필터 변경"]));
		}
	} else if (v.page === 1)
		body.push(row(w, [amber, "  Esc 개요에서 f 로 전체 기록 보기"]));
	else {
		scroll = true;
		help = "↑↓ 스크롤   PgUp/Dn 이동   Esc 개요";
		body =
			v.page === 2
				? [
						...group(w, "Codex · 서브에이전트", violet, data.sub, Infinity),
						"",
						...group(w, "Orca · 에이전트", cyan, data.agents, Infinity),
						"",
						...group(w, "Orca · 워커", amber, data.workers, Infinity),
					]
				: [
						...group(w, "Codex · 셸 호출", cyan, data.shell, Infinity),
						"",
						...group(w, "Orca · 터미널", green, data.terms, Infinity),
					];
	}
	v.scroll = scroll ? Math.min(v.scroll, Math.max(0, body.length - h)) : 0;
	const visible = body.slice(v.scroll, v.scroll + h);
	while (visible.length < h) visible.push("");
	return [
		...head,
		...visible,
		row(w, [240, "─".repeat(w)]),
		row(w, [white, " " + help]),
		row(
			w,
			[cyan, " Tab 전환   r 갱신   q 종료"],
			[muted, scroll ? "    " + (v.scroll + 1) + " / " + body.length : ""],
		),
	].slice(0, height);
}
