import { stripVTControlCharacters } from "node:util";
import {
	autopilotDetails,
	autopilotLabel,
	autopilotMode,
	claudeDetails,
	clean,
	metrics,
	type Snapshot,
	tokenRate,
	type Unit,
	usageDetails,
} from "../commands/monitor.js";

const cyan = 80,
	green = 34,
	amber = 215,
	red = 1,
	blue = 75,
	yellow = 3,
	muted = 249,
	white = 254,
	// Only a running row uses these. The dot changes between them.
	lit = 46,
	dim = 22,
	// The dot of a completed row. Its text stays white.
	done = 245;
const labels: Record<string, [string, number]> = {
	verified: ["검증됨", green],
	implemented_unverified: ["검증 대기", 6],
	in_progress: ["진행 중", yellow],
	pending: ["대기", 4],
	blocked: ["막힘", red],
	waived: ["면제", 8],
	open: ["진행", yellow],
	completed: ["완료", green],
	abandoned: ["중단", muted],
	superseded: ["대체", muted],
	error: ["조회 실패", red],
};
const taskStages = [
	"pending",
	"in_progress",
	"implemented_unverified",
	"verified",
	"blocked",
];
const filterKeys = ["t", "u", "b", "v", "g"];
const itemFilters = ["전체", "미완료", "막힘", "검증 대기", "큰 목표"];
function width(c: string) {
	const n = c.codePointAt(0)!;
	if (n < 0x300) return 1;
	// Decomposed Hangul: the vowels and final consonants join the first letter.
	if (/[\p{M}\u1160-\u11ff]/u.test(c)) return 0;
	return n >= 0x2e80 || (n >= 0x1100 && n < 0x1160) || /\p{EPres}/u.test(c)
		? 2
		: 1;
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
const dot = "● ";
// The state or the end is not known. A row with another known state keeps its dot.
const hollow = "○ ";
const litDot = paint(lit, dot);
// The screen changes only the rows with a running dot, so a blink costs little.
export function blinks(line: string) {
	return line.includes(litDot);
}
export type Pulse = "lit" | "dim" | "late";
// Three missed updates. After that a blink would show work that nobody checked.
const lateAfter = 15000;
export function pulse(state: Pulse, age: number, available = true): Pulse {
	if (age > lateAfter || !available) return "late";
	return state === "lit" ? "dim" : "lit";
}
// Late data is no proof of work, so the dot stays amber.
export function phase(line: string, state: Pulse) {
	return state === "lit"
		? line
		: line.replaceAll(litDot, paint(state === "dim" ? dim : amber, dot));
}
export function blinkRows(lines: string[], state: Pulse) {
	return lines
		.map((s, i) =>
			blinks(s) ? `\x1b[${i + 1};1H` + phase(s, state) + "\x1b[K" : "",
		)
		.join("");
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
function gauges(w: number, u: Unit) {
	const m = metrics(u.items, u.ids);
	const n = Math.max(1, Math.min(20, w - 24));
	const done = m.total - m.remaining;
	const bar = (color: number, p: number, title: string, ...extra: Span[]) => {
		const fill = Math.round((n * p) / 100);
		return row(
			w,
			[color, "█".repeat(fill) + "░".repeat(n - fill) + " " + title, true],
			...extra,
		);
	};
	return [
		bar(green, m.verified, "검증 완료 " + m.verified + "%"),
		bar(yellow, m.estimate, "진척 추정 " + m.estimate + "%"),
		bar(
			green,
			m.total ? (100 * done) / m.total : 0,
			"완료 " + done + " / " + m.total,
			[red, "  막힘 " + m.blocked + "개", true],
		),
	];
}
// The bars of a folded Work share one line, so that a list of Work stays short.
function smallGauges(w: number, u: Unit, edge: number) {
	const m = metrics(u.items, u.ids);
	const n = Math.max(0, Math.min(10, Math.floor((w - 40) / 3)));
	const bar = (color: number, p: number, name: string, value: string): Span => {
		const fill = Math.round((n * p) / 100);
		const cells = "█".repeat(fill) + "░".repeat(n - fill);
		return [color, name + " " + cells + (n ? " " : "") + value + "  ", true];
	};
	return row(
		w,
		[edge, "  │ "],
		bar(green, m.verified, "검증", m.verified + "%"),
		bar(yellow, m.estimate, "추정", m.estimate + "%"),
		bar(red, blockedShare(m), "막힘", m.blocked + "개"),
	);
}
function blockedShare(m: ReturnType<typeof metrics>) {
	return m.total ? Math.round((100 * m.blocked) / m.total) : 0;
}
// What the overview has no room for: the blocked share and the total with goals.
function moreGauges(w: number, u: Unit) {
	const m = metrics(u.items, u.ids);
	const all = metrics(u.items, []);
	const n = Math.max(1, Math.min(20, w - 24));
	const fill = Math.round((n * blockedShare(m)) / 100);
	return [
		row(w, [
			red,
			"█".repeat(fill) +
				"░".repeat(n - fill) +
				" 막힘 " +
				m.blocked +
				" / " +
				m.total,
			true,
		]),
		...(all.total > m.total
			? [
					row(
						w,
						[white, "남은 작업 " + m.remaining + " / " + m.total],
						[cyan, " · 큰 목표 " + (all.total - m.total)],
						[
							muted,
							" · 큰 목표 포함 검증 " +
								all.verified +
								"% 추정 " +
								all.estimate +
								"%",
						],
					),
				]
			: []),
	];
}
function arrow(open: boolean, selected: boolean): Span {
	return [selected ? cyan : white, open ? "[ ▾ ] " : "[ ▸ ] ", true];
}
// A Work title fills its line, so it does not look like a row inside the Work.
function band(w: number, selected: boolean, ...parts: Span[]) {
	const back = "\x1b[48;5;" + (selected ? 24 : 238) + "m";
	const text = row(w, ...parts);
	// A clipped title can end one column early, before a wide character.
	const rest = Math.max(0, w - size(stripVTControlCharacters(text)));
	const line = text + paint(white, " ".repeat(rest));
	return back + line.replaceAll("\x1b[0m", "\x1b[0m" + back) + "\x1b[0m";
}
// The line at the left runs from the title to the end of an open Work.
const rail: Span = [blue, "  │ "];
function twist(open: boolean, selected: boolean): Span {
	return [selected ? cyan : muted, open ? "▾ " : "▸ ", selected];
}
export function initial() {
	return {
		page: 0,
		diagnostics: false,
		diagnosticPage: 0,
		hits: [] as {
			y: number;
			left: number;
			right: number;
			key: string;
			id?: string;
			task?: string;
			filter?: number;
		}[],
		opened: new Set<string>(),
		// Work that was open before. It never opens by itself again.
		shown: new Set<string>(),
		// The first line of each Work, to keep the view still when Work is added.
		starts: new Map<string, number>(),
		folded: new Set<string>(),
		details: new Set<string>(),
		filters: new Map<string, number>(),
		unit: "",
		task: "",
		scroll: 0,
		reveal: false,
		treeScroll: 0,
	};
}
export type View = ReturnType<typeof initial>;
function units(data: Snapshot) {
	return data.units.filter(
		(u) => u.lifecycle === "open" || u.lifecycle === "error",
	);
}
function tasks(u: Unit, v: View) {
	const f = v.filters.get(u.id) ?? 1;
	return u.items.filter((i) => {
		if (u.ids.includes(i.id) !== (f === 4)) return false;
		return [
			true,
			!["verified", "waived"].includes(i.status),
			i.status === "blocked",
			i.status === "implemented_unverified",
			true,
		][f];
	});
}
// Rows of an open Work that are not requirements. A requirement ID has no "#".
const contractRow = "#contract",
	goalsRow = "#goals";
function goals(u: Unit, v: View) {
	return v.filters.get(u.id) === 4
		? []
		: u.items.filter((i) => u.ids.includes(i.id));
}
function selectable(u: Unit, v: View) {
	const list = goals(u, v);
	return [
		contractRow,
		...(list.length ? [goalsRow] : []),
		...(v.details.has(taskKey(u.id, goalsRow)) ? list.map((i) => i.id) : []),
		...tasks(u, v).map((i) => i.id),
	];
}
function index(list: { id: string }[], id: string) {
	return Math.max(
		0,
		list.findIndex((i) => i.id === id),
	);
}
function focus(v: View, id: string, task = "") {
	v.unit = id;
	v.task = task;
	v.reveal = true;
}
function taskKey(id: string, task: string) {
	return JSON.stringify([id, task]);
}
function toggle(set: Set<string>, id: string) {
	if (!set.delete(id)) set.add(id);
}
export function navigate(v: View, data: Snapshot, key: string, h: number) {
	if (key === "d" || (key === "escape" && v.diagnostics)) {
		v.diagnostics = !v.diagnostics;
		v.diagnosticPage = 0;
		return;
	}
	if (v.diagnostics && (key === "[" || key === "]")) {
		v.diagnosticPage = Math.max(0, v.diagnosticPage + (key === "[" ? -1 : 1));
		return;
	}
	const list = units(data),
		u = list[index(list, v.unit)];
	if (v.page === 2 && (key === "a" || key === "s")) {
		toggle(v.folded, key);
		return;
	}
	const page =
		({ w: 1, a: 2, s: 2, tab: (v.page + 1) % 3 } as Record<string, number>)[
			key
		] ?? (/^[1-3]$/.test(key) ? Number(key) - 1 : -1);
	if (page >= 0) {
		v.page = page;
		v.scroll = 0;
		return;
	}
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
	if (v.page === 2) {
		if (key === "escape" || key === "left") v.page = 0;
		v.scroll = Math.max(0, v.scroll + delta);
		return;
	}
	if (!u) return;
	if (
		v.page === 1 &&
		(key.startsWith("wheel") || key === "pageup" || key === "pagedown")
	) {
		v.treeScroll = Math.max(
			0,
			v.treeScroll + (key === "wheelup" ? -3 : key === "wheeldown" ? 3 : delta),
		);
		v.reveal = false;
		return;
	}
	if (delta || key === "n" || key === "p") {
		const step = delta || (key === "n" ? 1 : -1);
		const rows = list.flatMap((entry) => [
			{ id: entry.id, task: "" },
			...(delta && v.page === 1 && v.opened.has(entry.id)
				? selectable(entry, v).map((task) => ({ id: entry.id, task }))
				: []),
		]);
		const at = rows.findIndex(
			(r) => r.id === u.id && r.task === (delta && v.page === 1 ? v.task : ""),
		);
		const next = rows[Math.min(rows.length - 1, Math.max(0, at + step))]!;
		focus(v, next.id, next.task);
		return;
	}
	if (key === "escape" || key === "left") {
		if (v.page === 1) {
			if (v.task) {
				if (!v.details.delete(taskKey(u.id, v.task))) v.task = "";
			} else v.opened.delete(u.id);
			v.reveal = true;
		}
		return;
	}
	if (v.page === 1 && filterKeys.includes(key)) {
		v.filters.set(u.id, filterKeys.indexOf(key));
		v.opened.add(u.id);
		focus(v, u.id);
		return;
	}
	if (!["return", "space", "right", "e"].includes(key)) return;
	if (!v.page) {
		v.page = 1;
		v.opened.add(u.id);
		focus(v, u.id);
		return;
	}
	if (v.task) toggle(v.details, taskKey(u.id, v.task));
	else toggle(v.opened, u.id);
	v.reveal = true;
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
	if (hit.key === "unit" || hit.key === "task") {
		if (v.page === 0) {
			const id = hit.key === "unit" ? hit.id! : v.unit;
			focus(v, id, hit.key === "task" ? hit.id : "");
			v.page = 1;
			v.opened.add(id);
			if (v.task) {
				v.filters.set(id, 0);
				v.details.add(taskKey(id, v.task));
			}
			return;
		}
		focus(v, hit.id!, hit.task);
		navigate(v, data, "return", h);
		v.reveal = false;
	} else if (hit.key === "filter") {
		v.filters.set(hit.id!, hit.filter!);
		focus(v, hit.id!);
		v.reveal = false;
	} else navigate(v, data, hit.key, h);
}
const stateColors = new Map([
	["[작업중]", lit],
	["[작업중 추정]", yellow],
	["[대기]", cyan],
	["[완료]", done],
	["[실패]", red],
	["[중지]", amber],
	["[세션 미확인]", muted],
	["[상태 미확인]", muted],
	["[세션 종료]", amber],
	["[종료 추정]", amber],
]);
function group(
	w: number,
	title: string,
	color: number,
	list: string[],
	limit: number,
	folded?: boolean,
) {
	const [first = "", ...others] = list;
	const name =
		(folded === undefined ? "" : folded ? "[ ▸ ] " : "[ ▾ ] ") + title;
	const counts = first.match(/^(?:에이전트|Claude 셸·모니터) {2}(.*)$/)?.[1];
	// The counts go to the title and leave a row for an agent.
	// In a narrow panel they stay a row, which the activity tab wraps.
	const both = name + "  ·  " + counts;
	const fits = !!counts && size(both) <= w - 5;
	const full = fits ? both : name;
	const rows = fits ? others : counts ? [counts, ...others] : list;
	const lines = [
		row(
			w,
			[color, "╭─ " + full + " ", true],
			[color, "─".repeat(Math.max(0, w - size(full) - 5)) + "╮"],
		),
	];
	const add = (parts: Span[], used: number) =>
		lines.push(
			row(w, [color, "│ "], ...parts, [
				color,
				" ".repeat(Math.max(0, w - 3 - used)) + "│",
			]),
		);
	// The subagents of one thread must not hide other rows that work from the
	// overview. So it shows one of them, and none that ended.
	const open =
		limit === Infinity
			? rows
			: rows
					.filter(
						(r, i) =>
							!r.startsWith("└ ") ||
							(!/^└ \[(완료|실패|중지)\]/.test(r) &&
								!rows[i - 1]?.startsWith("└ ")),
					)
					.slice(0, limit);
	for (const line of folded ? [] : open) {
		// A Codex subagent stands below the thread that started it.
		const child = line.startsWith("└ ");
		const raw = child ? line.slice(2) : line;
		const lead: Span[] = child ? [[muted, "└ "]] : [];
		const inset = child ? 2 : 0;
		const c =
			stateColors.get(raw.match(/^\[[^\]]+\]/)?.[0] ?? "") ??
			(/오류|불가|failed/.test(raw)
				? red
				: / → 진행 중 · [^·]+ · [^·]+ · working( ·|$)/.test(raw)
					? lit
					: /idle|관측 없음/.test(raw)
						? amber
						: /live|busy|시작 관측|작업 중 추정|running|진행 중/.test(raw)
							? blue
							: muted);
		const mark =
			c === muted &&
			/^\[(?:세션|상태) 미확인\]|→ 미확인|(종료|상태) 미확인/.test(raw)
				? hollow
				: dot;
		const space = Math.max(0, w - 6 - inset);
		const [name = "", detail, command] = raw.split("\n");
		if (limit !== Infinity || !space) {
			// The overview has a fixed height: one line, without the command.
			const short = name
				.replace(/ \(bg\)$/, "")
				.replace(" · general-purpose", "");
			const text = clean(detail ? short + " · " + detail : name);
			const part = size(text) > space ? fit(text, space - 1) + "…" : text;
			add(
				[...lead, [c, mark], [c === muted ? muted : white, part]],
				size(part) + 2 + inset,
			);
			continue;
		}
		for (const [i, part] of wrap(space, name, true).entries())
			add(
				[
					...(i && child ? ([[muted, "  "]] as Span[]) : lead),
					[c, i ? "  " : mark],
					[c === muted ? muted : white, part, !!detail],
				],
				size(part) + 2 + inset,
			);
		if (!detail) continue;
		const rest = detail + (command ? " · " + command : "");
		for (const part of wrap(Math.max(2, space - 2), rest))
			add([[muted, " ".repeat(4 + inset) + part]], size(part) + 4 + inset);
	}
	if (!rows.length && !folded) add([[muted, "기록 없음"]], 9);
	const more =
		!folded && rows.length > open.length
			? " +" + (rows.length - open.length) + "건 · 탭에서 보기 "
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
function reason(u: Unit) {
	return u.error ? " · " + u.error : "";
}
function card(w: number, u: Unit, selected: boolean) {
	const lines = [
		row(w, arrow(false, selected), [selected ? cyan : white, u.title, true]),
	];
	if (u.lifecycle === "error")
		return [...lines, row(w, [red, "원장 조회 실패"], [muted, reason(u)])];
	return [...lines, ...gauges(w, u)];
}
function workSummary(w: number, u: Unit, selected: boolean, open: boolean) {
	const edge = open ? blue : muted;
	const lines = open
		? wrap(Math.max(2, w - 6), u.title).map((part, i) =>
				band(w, selected, i ? [white, "      "] : arrow(open, false), [
					white,
					part,
					true,
				]),
			)
		: [band(w, selected, arrow(open, false), [white, u.title, true])];
	if (u.lifecycle === "error")
		return [
			...lines,
			...wrap(Math.max(2, w - 4), "원장 조회 실패 · 집계 불가" + reason(u)).map(
				(part, i) => row(w, [red, (i ? "    " : "  ╰ ") + part]),
			),
		];
	if (!open) lines.push(smallGauges(w, u, edge));
	const goals = new Set(u.ids);
	const items = u.items.filter((i) => !goals.has(i.id));
	const counts = new Map<string, number>();
	for (const i of items) counts.set(i.status, (counts.get(i.status) ?? 0) + 1);
	const states = [...taskStages, "waived"];
	const totals: Span[] = [[white, "총 " + items.length + "건", true]];
	for (const state of states) {
		const [name, color] = labels[state]!;
		const count = counts.get(state) ?? 0;
		totals.push([color, name + " " + count, true]);
	}
	if (u.items.length > items.length)
		totals.push([cyan, "큰 목표 " + (u.items.length - items.length)]);
	const latest = u.items
		.map((i) => i.updated_at)
		.sort()
		.at(-1);
	if (latest) totals.push([muted, "최근 변경 " + clock(latest).slice(5, 16)]);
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
function wrap(w: number, s: string, words = false) {
	const lines: string[] = [];
	let line = "",
		n = 0;
	for (const c of clean(s)) {
		if (n + width(c) > w) {
			const cut = words && c !== " " ? line.lastIndexOf(" ") + 1 : 0;
			lines.push(cut ? line.slice(0, cut - 1) : line);
			line = cut ? line.slice(cut) : "";
			n = size(line);
			if (words && c === " ") continue;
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
	const list = units(data),
		pos = index(list, v.unit),
		u = list[pos];
	if (v.unit && v.unit !== u?.id) {
		v.task = "";
		v.treeScroll = 0;
	}
	v.unit = u?.id ?? "";
	for (const id of v.opened) v.shown.add(id);
	const newest = list.find((i) => i.lifecycle !== "error")?.id;
	if (newest && !v.shown.has(newest)) {
		v.shown.add(newest);
		v.opened.add(newest);
	}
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
						? "\x1b[1;38;5;254;48;5;24m"
						: "\x1b[38;5;252;48;5;238m") +
					text +
					"\x1b[0m" +
					gap
				);
			})
			.join(""),
	];
	const usage = data.usage;
	const claude = data.claude;
	const metered = !!usage || !!claude;
	const mode = autopilotMode(data);
	const stale =
		data.speedAt !== undefined && Date.now() - data.speedAt > 120000;
	const remaining = usage?.weeklyRemaining;
	const rate =
		usage?.available === false || usage?.partial
			? undefined
			: usage?.diagnostics?.projectFive?.net;
	const quotaColor =
		remaining === undefined
			? muted
			: remaining <= 40
				? red
				: remaining <= 50
					? amber
					: green;
	const statusColor = { on: green, off: muted, limited: amber }[mode];
	const compact = w < 72;
	const toggle = v.diagnostics ? "▾" : "▸";
	const info: string[] = [];
	const expandable = metered || !!data.autopilot.length;
	const filled =
		remaining === undefined
			? 0
			: Math.max(0, Math.min(10, Math.round(remaining / 10)));
	if (usage) {
		head.push(
			row(
				w,
				[cyan, compact ? " " : " Codex   "],
				[
					quotaColor,
					(compact ? "잔여 " : "주간 잔여 ") +
						(remaining === undefined ? "미확인" : remaining + "%"),
					true,
				],
				[
					quotaColor,
					w >= 90 && remaining !== undefined ? "  " + "━".repeat(filled) : "",
				],
				[
					240,
					w >= 90 && remaining !== undefined ? "─".repeat(10 - filled) : "",
				],
				[240, "  │  "],
				[muted, compact ? "비캐시 " : "프로젝트 비캐시  "],
				[
					white,
					usage.partial
						? "부분 집계"
						: rate === undefined
							? "미확인"
							: Math.round(rate / 5).toLocaleString("en-US") + "/분",
					true,
				],
				[muted, compact ? "" : "  (최근 5분)"],
			),
		);
	}
	if (claude) {
		const five = claude.five.project;
		const known = claude.available && !claude.partial;
		head.push(
			row(
				w,
				[cyan, compact ? " Claude " : " Claude  "],
				[muted, compact ? "비캐시 " : "프로젝트 비캐시  "],
				[
					white,
					!claude.available
						? "미확인"
						: Math.round(five.net / 5).toLocaleString("en-US") + "/분",
					true,
				],
				[muted, compact ? "" : "  (최근 5분)"],
				[muted, claude.available && claude.partial ? " · 부분 집계" : ""],
				[240, known && five.total ? "  │  " : ""],
				[
					muted,
					known && five.total
						? "서브에이전트 " +
							Math.round((100 * five.subagent) / five.total) +
							"%" +
							(compact ? "" : " (캐시 포함)")
						: "",
				],
			),
		);
	}
	const labelText = autopilotLabel(data);
	const auto = labelText.split(" · ")[0]!;
	if (v.diagnostics && expandable) {
		const add = (text: string, color = white) => {
			for (const part of wrap(Math.max(2, w - 4), text))
				info.push(row(w, [blue, "  │ "], [color, part]));
		};
		if (usage) {
			add(
				"사용량  ─  한도 조회 " +
					clock(new Date(usage.updatedAt).toISOString()).slice(11, 19) +
					" KST",
				cyan,
			);
			add(
				usage.available === false
					? "60분 토큰 미확인"
					: "60분 토큰 프로젝트 " +
							usage.projectTokens.toLocaleString("en-US") +
							" / 로컬 전체 " +
							usage.totalTokens.toLocaleString("en-US") +
							(usage.partial ? " · 부분 집계" : ""),
			);
			const d =
				usage.available !== false && !usage.partial
					? usage.diagnostics
					: undefined;
			const table = !!d && w >= 55;
			if (table) {
				const cell = (n?: number) =>
					n === undefined ? "미확인" : Math.round(n).toLocaleString("en-US");
				const pad = (t: string) => " ".repeat(Math.max(0, 15 - size(t))) + t;
				const pair = (name: string, a?: number, b?: number, color = white) => {
					info.push(
						row(
							w,
							[blue, "  │ "],
							[muted, name + " ".repeat(Math.max(0, 20 - size(name)))],
							[
								color,
								pad(cell(a === undefined ? undefined : a / 5)) +
									pad(cell(b === undefined ? undefined : b / 15)),
							],
						),
					);
				};
				add(
					"토큰 / 분" +
						" ".repeat(20 - size("토큰 / 분")) +
						pad("최근 5분") +
						pad("최근 15분"),
					cyan,
				);
				pair(
					"프로젝트 비캐시",
					d.projectFive?.net,
					d.projectFifteen?.net,
					cyan,
				);
				pair("로컬 비캐시", d.five?.net, d.fifteen?.net);
				pair("직전 로컬 비캐시", d.five?.previous, d.fifteen?.previous, muted);
				pair("하위 에이전트", d.five?.subagent, d.fifteen?.subagent);
				pair("프로젝트 전체", usage.projectFive, usage.projectFifteen);
				pair("로컬 전체", usage.five, usage.fifteen);
				const f = d.fifteen;
				if (f)
					add(
						"15분  압축 직후 입력 " +
							cell(f.postCompact) +
							" · 캐시 급락 후 회복 " +
							cell(f.cacheDip) +
							" · 출력 " +
							cell(f.output),
						muted,
					);
			} else {
				const rates = tokenRate(usage).slice(2);
				if (rates) add(rates);
			}
			if (data.speedAt !== undefined)
				add(
					"로컬 점검 " +
						(stale ? "지연 " : "") +
						clock(new Date(data.speedAt).toISOString()).slice(11, 19) +
						" KST",
					stale ? amber : muted,
				);
			for (const line of usageDetails(data, !table)) add(line, muted);
		}
		for (const line of claudeDetails(data)) add(line);
		if (data.autopilot.length) {
			add("자동 진행  ─  " + labelText, statusColor);
			for (const line of autopilotDetails(data)) add(line);
		}
	}
	const room = Math.max(1, height - head.length - (metered ? 5 : 6));
	const pages = Math.max(1, Math.ceil(info.length / room));
	v.diagnosticPage = Math.min(pages - 1, v.diagnosticPage);
	const pageHint =
		pages > 1 ? "  [ ] " + (v.diagnosticPage + 1) + "/" + pages : "";
	const action = expandable
		? "  " +
			toggle +
			" d " +
			(compact ? "상세" : v.diagnostics ? "진단 접기" : "진단 펼치기") +
			pageHint
		: "";
	const autoY = head.length + 1;
	const tiny = w < 45;
	const lineStatus =
		tiny && expandable && w < 32
			? { on: "ON", limited: "제한", off: "OFF" }[mode]
			: auto;
	head.push(
		row(
			w,
			[statusColor, " " + lineStatus, true],
			[amber, stale ? (tiny ? " !지연" : "  ! 점검 지연") : ""],
			[cyan, action, true],
		),
	);
	if (expandable) v.hits.push({ key: "d", left: 1, right: w, y: autoY });
	head.push(
		...info.slice(v.diagnosticPage * room, (v.diagnosticPage + 1) * room),
	);
	if (height - head.length >= 10 && expandable) head.push("");
	const divider = metered ? [] : [row(w, [240, "─".repeat(w)])];
	const h = Math.max(1, height - head.length - divider.length - 2);
	let body: string[] = [],
		help = "↑↓ 선택   Enter 열기",
		scroll = false;
	const section = (title: string) =>
		row(
			w,
			[blue, " ━  " + title + "  ", true],
			[240, "─".repeat(Math.max(0, w - size(title) - 6))],
		);
	// Preserve the activity name when date prefixes need more room.
	const wide =
		w >= 112 &&
		(w >= 160 ||
			![...data.sub, ...data.shell]
				.flatMap((s) => s.split("\n").slice(0, 2))
				.some(
					(s) => s.includes(" → ") && size(s) > Math.floor((w - 2) / 2) - 8,
				));
	const pane = wide ? Math.floor((w - 2) / 2) : w;
	const ended: string[] = [];
	const live = data.workers.filter((x) => {
		if (
			!x
				.split(" · ")
				.slice(2)
				.some((field) => /^(released|exited)$/i.test(field))
		)
			return true;
		if (ended.length < 5) ended.push(x);
		return false;
	});
	const agents = (limit: number) =>
		group(
			pane,
			"에이전트  /  A · KST",
			blue,
			[
				...data.sub,
				...data.agents.map((x) => "Orca  " + x),
				...[...live, ...ended].map((x) => "Worker  " + x),
			],
			limit,
			limit === Infinity ? v.folded.has("a") : undefined,
		);
	const shell = (limit: number) =>
		group(
			pane,
			"셸 · 터미널  /  S · KST",
			cyan,
			[...data.shell, ...data.terms.map((x) => "Orca  " + x)],
			limit,
			limit === Infinity ? v.folded.has("s") : undefined,
		);
	let shellAt = 0;
	function activity(limit: number) {
		const left = agents(limit),
			right = shell(limit);
		shellAt = wide ? 0 : left.length + 1;
		return wide
			? Array.from(
					{ length: Math.max(left.length, right.length) },
					(_, i) => (left[i] ?? " ".repeat(pane)) + "  " + (right[i] ?? ""),
				)
			: [...left, "", ...right];
	}
	if (!v.page) {
		const panels = activity(h >= 24 ? 4 : 2);
		if (h >= panels.length + 8) {
			for (let i = 0; i < panels.length; i++) hit("3", i);
			body.push(...panels, "");
		}
		const cap = Math.max(1, Math.floor((h - body.length - 2) / 5)),
			start = windowStart(pos, list.length, cap);

		body.push(
			section(
				"진행 작업" +
					"   " +
					(u ? pos + 1 : 0) +
					" / " +
					list.length +
					"    ·    전체 " +
					data.units.length,
			),
		);
		if (h - body.length >= 6) body.push("");
		for (const entry of list.slice(start, start + cap)) {
			const lines = card(w, entry, entry === u);
			for (let i = 0; i < lines.length && body.length + i < h; i++)
				hit("unit", body.length + i, entry.id);
			body.push(...lines, "");
		}
		if (!u) body.push(row(w, [muted, "  진행 중인 Work 없음"]), "");

		const room = Math.min(16, h - body.length - 4);
		if (u && room > 0) {
			const active = u.items.filter((i) => !u.ids.includes(i.id));
			const counts: Span[] = [];
			for (const state of taskStages) {
				const count = active.filter((i) => i.status === state).length;
				if (count) counts.push(label(state), [white, count + "  "]);
			}
			const recent = active
				.filter((i) => taskStages.includes(i.status))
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
		const targets: View["hits"] = [];
		let selected = 0;
		const target = (
			key: string,
			id: string,
			task?: string,
			left = 1,
			right = w,
			filter?: number,
		) => {
			targets.push({ key, id, task, y: body.length, left, right, filter });
		};
		help =
			"↑↓ 이동   Enter / 클릭 접기·펼치기   n/p Work 이동   PgUp/Dn 스크롤";
		const failed = list.filter((i) => i.lifecycle === "error").length;
		body.push(
			section(
				"진행 중인 Work  " +
					list.length +
					(failed ? " · 조회 실패 " + failed : ""),
			),
		);
		if (!list.length) body.push(row(w, [muted, " 진행 중인 Work 없음"]));
		const starts = new Map<string, number>();
		for (const entry of list) {
			if (starts.size) body.push("");
			starts.set(entry.id, body.length);
			const open = v.opened.has(entry.id),
				current = entry === u;
			const items = tasks(entry, v);
			if (current) {
				if (!open || !selectable(entry, v).includes(v.task)) v.task = "";
				selected = body.length;
			}
			for (const line of workSummary(w, entry, current && !v.task, open)) {
				target("unit", entry.id);
				body.push(line);
			}
			if (!open || entry.lifecycle === "error") continue;
			body.push(
				...[...gauges(w - 4, entry), ...moreGauges(w - 4, entry)].map(
					(line) => row(4, rail) + line,
				),
			);
			const chosen = (id: string) => {
				const hit = current && v.task === id;
				if (hit) selected = body.length;
				target("task", entry.id, id);
				return hit;
			};
			const block = (name: string, values: string[]) => [
				row(w, rail, [blue, "      " + name, true]),
				...values.flatMap((t) =>
					wrap(Math.max(2, w - 10), t).map((l) =>
						row(w, rail, [250, "      " + l]),
					),
				),
			];
			const item = (item: Unit["items"][number]) => {
				const expanded = v.details.has(taskKey(entry.id, item.id)),
					focused = chosen(item.id),
					[name, color] = labels[item.status] ?? [item.status, muted];
				body.push(
					row(
						w,
						rail,
						[white, "  "],
						twist(expanded, focused),
						[focused ? cyan : muted, item.id + " "],
						[color, name + "  "],
						[
							focused
								? cyan
								: item.status === "verified" || item.status === "waived"
									? muted
									: 250,
							(entry.ids.includes(item.id) ? "★ " : "") + item.summary,
							focused,
						],
						[muted, item.superseded_by ? " → " + item.superseded_by : ""],
					),
				);
				if (!expanded) return;
				const replaced = entry.items
					.filter((i) => i.superseded_by === item.id)
					.map((i) => i.id);
				body.push(
					row(w, rail, [muted, "      갱신  " + clock(item.updated_at)]),
					...block("요구사항", [item.summary]),
					...(item.superseded_by ? block("대체됨", [item.superseded_by]) : []),
					...(replaced.length ? block("대체함", [replaced.join(", ")]) : []),
					...block(
						"근거  " + item.evidence_refs.length,
						item.evidence_refs.length
							? item.evidence_refs
							: ["등록된 근거 없음"],
					),
					...block("출처 이벤트", item.source_event_ids),
				);
				target("task", entry.id, item.id);
				body.push(row(w, rail, [muted, "      접기"]));
			};
			const contractOpen = v.details.has(taskKey(entry.id, contractRow));
			const contract = entry.contract || "미등록";
			body.push(
				row(
					w,
					rail,
					twist(contractOpen, chosen(contractRow)),
					[blue, "완료 조건  ", true],
					[white, contractOpen ? "" : contract],
				),
			);
			if (contractOpen)
				for (const part of wrap(Math.max(2, w - 6), contract))
					body.push(row(w, [blue, "  │   "], [white, part]));
			const big = goals(entry, v);
			if (big.length) {
				const goalsOpen = v.details.has(taskKey(entry.id, goalsRow));
				const states = [...taskStages, "waived"]
					.map((state): Span | undefined => {
						const n = big.filter((i) => i.status === state).length;
						const [name, color] = labels[state]!;
						return n ? [color, "  " + name + " " + n, true] : undefined;
					})
					.filter((x) => x !== undefined);
				body.push(
					row(
						w,
						rail,
						twist(goalsOpen, chosen(goalsRow)),
						[cyan, "★ 큰 목표 " + big.length, true],
						...states,
					),
				);
				if (goalsOpen) for (const i of big) item(i);
			}
			const active = v.filters.get(entry.id) ?? 1;
			let prefix = row(w, [blue, "  │ 하위 작업  ", true]),
				col = size("  │ 하위 작업  ") + 1;
			for (const [n, name] of itemFilters.entries()) {
				const text =
					(active === n ? "[● " : "[  ") + name + " " + filterKeys[n] + " ]";
				if (col + size(text) > w) {
					body.push(prefix);
					prefix = row(w, [blue, "  │ "]);
					col = 5;
				}
				target("filter", entry.id, undefined, col, col + size(text) - 1, n);
				prefix +=
					row(Math.max(0, w - col + 1), [
						active === n ? cyan : white,
						text,
						active === n,
					]) + (col + size(text) <= w ? " " : "");
				col += size(text) + 1;
			}
			body.push(prefix);
			for (const i of items) item(i);
			const hidden = entry.items.filter(
				(i) =>
					!entry.ids.includes(i.id) &&
					(i.status === "verified" || i.status === "waived"),
			);
			if (active === 1 && hidden.length) {
				const waived = hidden.filter((i) => i.status === "waived").length;
				target("filter", entry.id, undefined, 1, w, 0);
				body.push(
					row(
						w,
						[
							muted,
							"  │  검증됨 " +
								(hidden.length - waived) +
								" · 면제 " +
								waived +
								" 숨김  ",
						],
						[cyan, "[ 전체 t ]"],
					),
				);
			} else if (!items.length)
				body.push(row(w, [muted, "  │  해당 항목 없음"]));
			target("unit", entry.id);
			body.push(row(w, [cyan, "  ╰── Work 접기"]));
		}
		if (list.length)
			for (const part of wrap(
				Math.max(2, w - 1),
				"진척 추정은 검증됨 100%, 검증 대기 70%, 진행 중 30%, 대기 0%로 계산합니다. 막힘과 면제는 검증 완료와 진척 추정에서 뺍니다. ★는 큰 목표입니다.",
			))
				body.push(row(w, [muted, " " + part]));
		// Follow the Work at the top of the view, or the selected one if it is gone.
		const top = [...v.starts]
			.filter(([id, at]) => at <= v.treeScroll && starts.has(id))
			.at(-1)?.[0];
		const anchor = top ?? v.unit;
		const before = v.starts.get(anchor);
		if (v.treeScroll && before !== undefined)
			v.treeScroll += (starts.get(anchor) ?? before) - before;
		v.starts = starts;
		if (v.reveal) {
			if (selected < v.treeScroll) v.treeScroll = selected;
			if (selected >= v.treeScroll + h) v.treeScroll = selected - h + 1;
			v.reveal = false;
		}
		v.treeScroll = Math.max(0, Math.min(v.treeScroll, body.length - h));
		for (const t of targets) {
			const y = t.y - v.treeScroll;
			if (y >= 0 && y < h) v.hits.push({ ...t, y: y + head.length + 1 });
		}
		body = body.slice(v.treeScroll, v.treeScroll + h);
	} else {
		scroll = true;
		help =
			"↑↓ 스크롤   a / s 접기   Esc 개요   중지는 해당 Claude Code 세션에서";
		body = activity(Infinity);
	}
	v.scroll = scroll ? Math.min(v.scroll, Math.max(0, body.length - h)) : 0;
	if (scroll)
		for (const [key, line, left] of [
			["a", 0, 1],
			["s", shellAt, wide ? pane + 3 : 1],
		] as const) {
			const y = line - v.scroll;
			if (y >= 0 && y < h)
				v.hits.push({
					key,
					left,
					right: left + pane - 1,
					y: y + head.length + 1,
				});
		}
	const offset = scroll ? v.scroll : 0;
	const visible = body.slice(offset, offset + h);
	while (visible.length < h) visible.push("");
	return [
		...head,
		...visible,
		...divider,
		row(w, [white, " " + help]),
		row(
			w,
			[cyan, " Tab 전환   r 갱신   q 종료"],
			[muted, scroll ? "    " + (v.scroll + 1) + " / " + body.length : ""],
		),
	].slice(0, height);
}
