import {
	clean,
	metrics,
	type Snapshot,
	type Unit,
} from "../commands/monitor.js";

const cyan = 45,
	green = 40,
	amber = 214,
	red = 196,
	violet = 33,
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
		hits: [] as {
			y: number;
			left: number;
			right: number;
			key: string;
			id?: string;
		}[],
		filter: 0,
		choosing: false,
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
	if (v.page === 1 && (key === "n" || key === "p")) {
		v.unit = move(list, v.unit, key === "n" ? 1 : -1);
		v.task = "";
		v.items = 0;
		v.detail = false;
		v.scroll = 0;
		v.choosing = false;
		return;
	}
	if (delta) {
		if (v.page >= 2 || v.detail) v.scroll = Math.max(0, v.scroll + delta);
		else if (v.page === 1 && u && !v.choosing)
			v.task = move(tasks(u, v), v.task, delta);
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
		else if (v.page === 1 && !v.choosing) v.choosing = true;
		else {
			v.page = 0;
			v.filter = 0;
		}
	} else if (key === "f" && (v.page === 0 || (v.choosing && v.page === 1))) {
		v.filter = (v.filter + 1) % filters.length;
		v.unit = "";
		v.task = "";
	} else if ((key === "f" || key === "g") && v.page <= 1) {
		v.page = 1;
		v.choosing = false;
		v.items =
			key === "g"
				? v.items === 4
					? 0
					: 4
				: (v.items + 1) % itemFilters.length;
		v.detail = false;
		v.task = "";
	} else if (
		["return", "space", "right", "e"].includes(key) &&
		u &&
		v.page <= 1
	) {
		if (!v.page || v.choosing) {
			v.choosing = false;
			v.detail = false;
			v.unit = u.id;
			v.page = 1;
			v.items = 0;
			v.task = "";
		} else if (tasks(u, v).length) v.detail = !v.detail;
	} else {
		const p =
			({ w: 1, a: 2, s: 2, tab: (v.page + 1) % 3 } as Record<string, number>)[
				key
			] ?? (/^[1-3]$/.test(key) ? Number(key) - 1 : -1);
		if (p < 0) return;
		v.page = p;
		v.choosing = v.page === 1;
		if (!v.page) v.filter = 0;
		if (v.choosing) {
			v.filter = 1;
			v.task = "";
			v.items = 0;
		}
		v.detail = false;
	}
	v.scroll = 0;
}
export function click(
	v: View,
	data: Snapshot,
	x: number,
	y: number,
	h: number,
) {
	const hit = v.hits.find((t) => t.y === y && x >= t.left && x <= t.right);
	if (!hit) return;
	if (hit.key === "unit") {
		if (v.page === 1 && !v.choosing && hit.id === v.unit) {
			v.choosing = true;
			v.detail = false;
			v.scroll = 0;
			return;
		}
		v.choosing = true;
		v.unit = hit.id!;
		navigate(v, data, "return", h);
	} else if (hit.key === "task") {
		v.choosing = false;
		if (v.page === 0) v.items = 0;
		v.detail = v.task !== hit.id || !v.detail;
		v.task = hit.id!;
		v.scroll = 0;
		v.page = 1;
	} else navigate(v, data, hit.key, h);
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
function workSummary(w: number, u: Unit, selected: boolean, open: boolean) {
	const edge = selected ? cyan : muted;
	const progress = metrics(u.items, u.ids);
	const lines = [
		row(
			w,
			[edge, open ? " ▾ " : " ▸ "],
			[edge, "◆ Work  ", true],
			label(u.lifecycle),
			[
				green,
				u.lifecycle === "error"
					? ""
					: "검증 " + String(progress.verified).padStart(3) + "%  ",
			],
			[selected ? cyan : white, u.title, true],
		),
	];
	if (u.lifecycle === "error")
		return [...lines, row(w, [red, "  ╰ 원장 조회 실패 · 집계 불가"])];
	const goals = new Set(u.ids);
	const items = u.items.filter((i) => !goals.has(i.id));
	const counts = new Map<string, number>();
	for (const i of items) counts.set(i.status, (counts.get(i.status) ?? 0) + 1);
	const states = [
		"in_progress",
		"implemented_unverified",
		"pending",
		"blocked",
		"verified",
		"waived",
	];
	const totals: Span[] = [[white, "총 " + items.length + "건", true]];
	for (const state of states) {
		const [name, color] = labels[state]!;
		const count = counts.get(state) ?? 0;
		totals.push([count ? color : muted, name + " " + count]);
	}
	if (u.items.length > items.length)
		totals.push([cyan, "큰 목표 " + (u.items.length - items.length)]);
	let parts: Span[] = [],
		used = 4;
	for (const span of totals) {
		if (parts.length && used + size(span[1]) + 3 > w) {
			lines.push(row(w, [edge, "  │ "], ...parts));
			parts = [];
			used = 4;
		}
		if (parts.length) {
			parts.push([240, " · "]);
			used += 3;
		}
		parts.push(span);
		used += size(span[1]);
	}
	lines.push(row(w, [edge, open ? "  │ " : "  ╰ "], ...parts));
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
	const w = Math.max(1, columns - 1);
	const list = units(data, v),
		pos = index(list, v.unit),
		u = list[pos];
	if (v.unit && v.unit !== u?.id) {
		v.task = "";
		v.detail = false;
		v.choosing = v.page === 1;
	}
	v.unit = u?.id ?? "";
	v.hits = [];
	const hit = (key: string, line: number, id?: string) =>
		v.hits.push({ key, id, left: 1, right: w, y: line + head.length + 1 });
	const tabs =
		w >= 48
			? ["  1  개요  ", "  2  Work  ", "  3  에이전트 · 셸  "]
			: [" 1 개요 ", " 2 Work ", " 3 에이전트·셸 "];
	let x = 1;
	const head = [
		row(
			w,
			[cyan, " ◆ ANAMNESIS  ", true],
			[white, project, true],
			[muted, "   ·   " + time + "   ↻ 5s"],
		),
		tabs
			.map((label, i) => {
				const text = fit(label, Math.max(0, w - x + 1));
				v.hits.push({
					key: String(i + 1),
					y: 2,
					left: x,
					right: x + size(text) - 1,
				});
				x += size(text);
				const gap = x <= w ? " " : "";
				x += gap.length;
				return (
					(i === v.page
						? "\x1b[1;38;5;17;48;5;45m"
						: "\x1b[38;5;252;48;5;238m") +
					text +
					"\x1b[0m" +
					gap
				);
			})
			.join(""),
	];
	if (height >= 20) head.push("");
	const h = Math.max(1, height - head.length - 3);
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
	function activity(limit: number) {
		const left = agents(limit),
			right = shell(limit);
		return wide
			? Array.from(
					{ length: Math.max(left.length, right.length) },
					(_, i) => (left[i] ?? " ".repeat(pane)) + "  " + (right[i] ?? ""),
				)
			: [...left, "", ...right];
	}
	if (!v.page) {
		const panels = activity(h >= 24 ? 4 : 2);
		if (h >= panels.length + 7) {
			for (let i = 0; i < panels.length; i++) hit("3", i);
			body.push(...panels, "");
		}
		const cap = Math.max(1, Math.floor((h - body.length - 2) / 4)),
			start = windowStart(pos, list.length, cap);
		hit("f", body.length);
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
		if (h - body.length >= 5) body.push("");
		for (const entry of list.slice(start, start + cap)) {
			const lines = card(w, entry, entry === u);
			for (let i = 0; i < lines.length; i++)
				hit("unit", body.length + i, entry.id);
			body.push(...lines, "");
		}
		if (!u)
			body.push(row(w, [muted, "  표시할 작업 없음   ·   f 필터 변경"]), "");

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
			for (const i of recent.slice(0, room)) {
				hit("task", body.length, i.id);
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
		}
	} else if (v.page === 1) {
		if (!u) v.choosing = true;
		const choosing = v.choosing;
		const groups = list.map((entry) =>
			workSummary(w, entry, entry === u, !choosing && entry === u),
		);
		let first = pos,
			last = pos;
		let room = h - 1 - (groups[pos]?.length ?? 0);
		if (choosing) {
			while (first > 0 && room >= groups[first - 1]!.length && room > h / 2) {
				room -= groups[--first]!.length;
			}
			while (last + 1 < groups.length && room >= groups[last + 1]!.length) {
				room -= groups[++last]!.length;
			}
			while (first > 0 && room >= groups[first - 1]!.length) {
				room -= groups[--first]!.length;
			}
		}
		if (choosing) hit("f", body.length);
		else hit("2", body.length);
		body.push(
			section(
				"Work   " +
					(u ? pos + 1 : 0) +
					" / " +
					list.length +
					"    ·    " +
					filters[v.filter] +
					(choosing ? "   f 필터" : "   n/p 전환   Esc 목록"),
			),
		);
		for (let n = first; n <= last && n < list.length; n++) {
			const lines = groups[n]!;
			const shown = choosing ? lines : lines.slice(0, Math.max(1, h - 4));
			for (const line of shown) {
				hit("unit", body.length, list[n]!.id);
				body.push(line);
			}
		}
		if (choosing || !u) {
			help = "↑↓ 작업 선택   Enter / 클릭 펼치기   f 필터";
			if (!u)
				body.push(row(w, [muted, "  표시할 작업 없음   ·   f 필터 변경"]));
		} else {
			const items = tasks(u, v),
				i = index(items, v.task),
				task = items[i];
			if (v.task && v.task !== task?.id) v.detail = false;
			v.task = task?.id ?? "";
			if (h >= 12) body.push(...card(w, u, true).slice(1, 2));
			hit("f", body.length);
			body.push(
				section(
					"하위 작업  /  " +
						itemFilters[v.items] +
						"   " +
						(task ? i + 1 : 0) +
						" / " +
						items.length +
						"    ·    f 필터   g 큰 목표",
				),
			);
			const capacity = Math.max(1, h - body.length);
			const normal = windowStart(i, items.length, capacity);
			const start = v.detail
				? Math.max(normal, i - Math.max(0, capacity - 13))
				: normal;
			help = "↑↓ 선택   Enter / 클릭 펼치기   Esc 작업 목록";
			if (!task)
				body.push(row(w, [muted, "  해당 항목 없음   ·   f 필터 변경"]));
			for (const item of items.slice(start, start + capacity)) {
				if (body.length >= h) break;
				const open = item === task && v.detail;
				hit("task", body.length, item.id);
				body.push(
					row(
						w,
						[violet, "  │ "],
						[item === task ? cyan : muted, open ? " ▾ " : " ▸ "],
						label(item.status),
						[muted, " " + item.id + "  "],
						[
							item === task ? cyan : white,
							(u.ids.includes(item.id) ? "★ " : "") + item.summary,
							item === task,
						],
					),
				);
				if (open) {
					help = "↑↓ 스크롤   Enter / 클릭 접기   Esc 접기";
					const block = (name: string, rows: string[]) => [
						row(w, [violet, "  │  " + name, true]),
						...rows.flatMap((t) =>
							wrap(Math.max(2, w - 6), t).map((l) =>
								row(w, [violet, "  │   "], [white, l]),
							),
						),
					];
					const details = [
						row(w, [muted, "  │  갱신  " + clock(item.updated_at)]),
						...block("요구사항", [item.summary]),
						...block("완료 조건", [u.contract || "미등록"]),
						...block(
							"근거  " + item.evidence_refs.length,
							item.evidence_refs.length
								? item.evidence_refs
								: ["등록된 근거 없음"],
						),
						...block("출처 이벤트", item.source_event_ids),
						row(w, [violet, "  ╰── 접기"]),
					];
					const room = Math.max(1, h - body.length);
					v.scroll = Math.min(v.scroll, Math.max(0, details.length - room));
					if (details.length > room)
						help =
							"↑↓ 상세 " +
							(v.scroll + 1) +
							" / " +
							details.length +
							"   Enter · Esc 접기";
					if (v.scroll + room >= details.length)
						hit("task", body.length + details.length - v.scroll - 1, item.id);
					body.push(...details.slice(v.scroll, v.scroll + room));
				}
			}
		}
	} else {
		scroll = true;
		help = "↑↓ 스크롤   PgUp/Dn 이동   Esc 개요";
		body = activity(Infinity);
	}
	if (!v.detail) {
		v.scroll = scroll ? Math.min(v.scroll, Math.max(0, body.length - h)) : 0;
	}
	const offset = scroll ? v.scroll : 0;
	const visible = body.slice(offset, offset + h);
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
