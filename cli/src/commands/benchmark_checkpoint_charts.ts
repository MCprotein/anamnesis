import * as fs from "node:fs";
import * as path from "node:path";
import type { CheckpointBenchmarkResult } from "./benchmark_checkpoint.js";
import {
	CheckpointHookCaseId,
	type HookCostCase,
} from "./benchmark_checkpoint_hooks.js";
import {
	hookCaseDisplayLabel,
	scenarioDisplayLabel,
} from "./benchmark_checkpoint_labels.js";
import {
	type CheckpointScenarioResult,
	LEAD_STOPPED_WITHOUT_WAIT,
	SESSION_ENDED_WHILE_WAITING,
	type SimEvent,
	SimEventKind,
	waitEndedWithoutOutput,
} from "./benchmark_checkpoint_scenarios.js";
import { CheckpointWaitStatus } from "./checkpoint.js";
import { CheckpointStopReason } from "./checkpoint_hook.js";

export const CheckpointChartFile = {
	HookCost: "checkpoint-hook-cost.svg",
	ScenarioTimeline: "checkpoint-scenario-timeline.svg",
} as const;
export type CheckpointChartFile =
	(typeof CheckpointChartFile)[keyof typeof CheckpointChartFile];

export type CheckpointChartInput = Pick<
	CheckpointBenchmarkResult,
	"hookCost" | "cumulativeLatency" | "simulation"
>;

export class CheckpointChartError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CheckpointChartError";
	}
}

const Color = {
	Background: "#ffffff",
	Title: "#0f172a",
	Text: "#1f2937",
	Muted: "#4b5563",
	Grid: "#e5e7eb",
	Axis: "#9ca3af",
	NoCli: "#64748b",
	Cli: "#d97706",
	CliHatch: "#92400e",
	Wake: "#d97706",
	Stop: "#334155",
	Inject: "#334155",
	Event: "#6b7280",
	Session: "#cbd5e1",
	LastActivation: "#0f172a",
} as const;

const FONT = 'font-family="Arial, Helvetica, sans-serif"';

export function writeCheckpointBenchmarkCharts(
	outputDir: string,
	input: CheckpointChartInput,
): string[] {
	fs.mkdirSync(outputDir, { recursive: true });
	const files: [CheckpointChartFile, string][] = [
		[CheckpointChartFile.HookCost, renderHookCostSvg(input)],
		[CheckpointChartFile.ScenarioTimeline, renderScenarioTimelineSvg(input)],
	];
	return files.map(([name, svg]) => {
		const target = path.join(outputDir, name);
		fs.writeFileSync(target, svg, "utf8");
		return target;
	});
}

export function readCheckpointChartInput(
	jsonPath: string,
): CheckpointChartInput {
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
	} catch (error) {
		throw new CheckpointChartError(
			`cannot read ${jsonPath}: ${(error as Error).message}`,
		);
	}
	const problem = chartInputProblem(parsed);
	if (problem !== null) {
		throw new CheckpointChartError(
			`${jsonPath} is not a checkpoint benchmark result (${problem})`,
		);
	}
	return parsed as CheckpointChartInput;
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function missingField(
	value: JsonObject,
	where: string,
	numbers: readonly string[],
	strings: readonly string[] = [],
): string | null {
	for (const key of numbers) {
		if (!isFiniteNumber(value[key])) return `${where}.${key} is not a number`;
	}
	for (const key of strings) {
		if (typeof value[key] !== "string") return `${where}.${key} is not text`;
	}
	return null;
}

function nonEmptyList(value: unknown, where: string): unknown[] | string {
	return Array.isArray(value) && value.length > 0
		? value
		: `${where} is not a non-empty list`;
}

function chartInputProblem(value: unknown): string | null {
	if (!isObject(value)) return "top level is not an object";
	const { hookCost, cumulativeLatency, simulation } = value;
	if (!isObject(hookCost)) return "hookCost is missing";
	const hookProblem = missingField(hookCost, "hookCost", ["rounds", "runs"]);
	if (hookProblem) return hookProblem;
	const cases = nonEmptyList(hookCost.cases, "hookCost.cases");
	if (typeof cases === "string") return cases;
	for (const [index, item] of cases.entries()) {
		const where = `hookCost.cases[${index}]`;
		if (!isObject(item)) return `${where} is not an object`;
		const problem = missingField(
			item,
			where,
			["runs", "cli_launches", "p50_ms", "p95_ms"],
			["id", "label", "hook"],
		);
		if (problem) return problem;
	}
	if (!isObject(cumulativeLatency)) return "cumulativeLatency is missing";
	const latencyProblem = missingField(cumulativeLatency, "cumulativeLatency", [
		"session_hours",
		"tool_batches",
		"max_injections",
		"held_stops",
		"total_extra_seconds",
	]);
	if (latencyProblem) return latencyProblem;
	if (!isObject(simulation)) return "simulation is missing";
	if (!isObject(simulation.model)) return "simulation.model is missing";
	const modelProblem = missingField(simulation.model, "simulation.model", [
		"interval_minutes",
	]);
	if (modelProblem) return modelProblem;
	if (!isObject(simulation.policy)) return "simulation.policy is missing";
	const policyProblem = missingField(simulation.policy, "simulation.policy", [
		"max_idle_wakes",
		"max_unproductive",
	]);
	if (policyProblem) return policyProblem;
	const scenarios = nonEmptyList(simulation.scenarios, "simulation.scenarios");
	if (typeof scenarios === "string") return scenarios;
	for (const [index, item] of scenarios.entries()) {
		const problem = scenarioProblem(item, `simulation.scenarios[${index}]`);
		if (problem) return problem;
	}
	return null;
}

function scenarioProblem(item: unknown, where: string): string | null {
	if (!isObject(item)) return `${where} is not an object`;
	const problem = missingField(
		item,
		where,
		["session_minutes", "wakes", "stop_blocks", "injections"],
		["id", "label", "end_state"],
	);
	if (problem) return problem;
	if ((item.session_minutes as number) <= 0) return `${where}.session_minutes is not positive`;
	if (
		item.last_activation_minute !== null &&
		!isFiniteNumber(item.last_activation_minute)
	) {
		return `${where}.last_activation_minute is not a number or null`;
	}
	if (!Array.isArray(item.events)) return `${where}.events is not a list`;
	for (const [index, event] of item.events.entries()) {
		const eventWhere = `${where}.events[${index}]`;
		if (!isObject(event)) return `${eventWhere} is not an object`;
		const eventProblem = missingField(
			event,
			eventWhere,
			["minute"],
			["kind", "detail"],
		);
		if (eventProblem) return eventProblem;
	}
	return null;
}

export function renderHookCostSvg(input: CheckpointChartInput): string {
	const cases = input.hookCost.cases;
	const groups = groupByHook(cases);
	const width = 880;
	const plotLeft = 312;
	const plotWidth = 420;
	const rowH = 26;
	const groupH = 22;
	const top = 128;
	const maxMs = niceCeiling(Math.max(...cases.map((item) => item.p95_ms)));
	const x = (ms: number): number => plotLeft + (ms / maxMs) * plotWidth;
	let y = top;
	const body: string[] = [];
	for (const group of groups) {
		body.push(
			text(24, y + groupH / 2, group.hook, {
				size: 11,
				fill: Color.Muted,
				weight: "700",
			}),
		);
		y += groupH;
		for (const item of group.cases) {
			body.push(...hookRow(item, y, rowH, x));
			y += rowH;
		}
	}
	const plotBottom = y + 4;
	const floor = cases.find(
		(item) => item.id === CheckpointHookCaseId.NodeFloor,
	);
	const axis: string[] = [];
	for (let tick = 0; tick <= maxMs; tick += maxMs / 4) {
		axis.push(
			line(x(tick), top - 4, x(tick), plotBottom, Color.Grid),
			text(x(tick), plotBottom + 14, `${round(tick)}`, {
				size: 11,
				fill: Color.Muted,
				anchor: TextAnchor.Middle,
			}),
		);
	}
	axis.push(
		text(x(maxMs / 2), plotBottom + 32, "ms (wall time of the hook process)", {
			size: 11,
			fill: Color.Muted,
			anchor: TextAnchor.Middle,
		}),
	);
	if (floor) {
		axis.push(
			`<line x1="${x(floor.p50_ms)}" y1="${top - 4}" x2="${x(floor.p50_ms)}" y2="${plotBottom}" stroke="${Color.Text}" stroke-width="1" stroke-dasharray="4 3"/>`,
			text(
				x(floor.p50_ms),
				top - 12,
				`${stripTicks(hookCaseDisplayLabel(floor))}: ${round(floor.p50_ms)} ms`,
				{
					size: 11,
					fill: Color.Text,
					anchor: TextAnchor.Start,
				},
			),
		);
	}
	const height = plotBottom + 48;
	const runs = cases[0]?.runs ?? 0;
	const latency = input.cumulativeLatency;
	return svgDocument(width, height, "Checkpoint hook cost", [
		hatchPattern(),
		text(
			24,
			30,
			"Checkpoint hooks stay near the Node floor unless they launch the CLI",
			{
				size: 17,
				fill: Color.Title,
				weight: "700",
			},
		),
		text(
			24,
			52,
			`p50 bar and p95 tick per case, ${runs} runs each (${input.hookCost.rounds} rounds × ${input.hookCost.runs}).`,
			{
				size: 12,
				fill: Color.Muted,
			},
		),
		text(
			24,
			70,
			`Busy ${latency.session_hours} h lead: ${latency.tool_batches} batches before the interval, ${latency.max_injections} injections (upper bound), ${latency.held_stops} held Stop = ${latency.total_extra_seconds} s extra in total.`,
			{
				size: 12,
				fill: Color.Muted,
			},
		),
		...legend(24, 94, [
			{ swatch: swatchRect(Color.NoCli, false), label: "no CLI launch" },
			{
				swatch: swatchRect(Color.Cli, true),
				label: "launches the anamnesis CLI",
			},
			{ swatch: swatchTick(), label: "p95" },
		]),
		...axis,
		...body,
	]);
}

function hookRow(
	item: HookCostCase,
	y: number,
	rowH: number,
	x: (ms: number) => number,
): string[] {
	const center = y + rowH / 2;
	const barH = 16;
	const cli = item.cli_launches > 0;
	const barRight = x(item.p50_ms);
	const tickX = x(item.p95_ms);
	const label = stripTicks(hookCaseDisplayLabel(item));
	const parts = [
		text(300, center, label, {
			size: 12,
			fill: Color.Text,
			anchor: TextAnchor.End,
		}),
		`<rect x="${x(0)}" y="${center - barH / 2}" width="${round(barRight - x(0))}" height="${barH}" fill="${cli ? Color.Cli : Color.NoCli}"><title>${escapeXml(label)}: p50 ${item.p50_ms} ms, p95 ${item.p95_ms} ms</title></rect>`,
	];
	if (cli) {
		parts.push(
			`<rect x="${x(0)}" y="${center - barH / 2}" width="${round(barRight - x(0))}" height="${barH}" fill="url(#cli-hatch)"/>`,
		);
	}
	parts.push(
		line(barRight, center, tickX, center, Color.Text),
		line(tickX, center - 6, tickX, center + 6, Color.Text, 2),
		text(
			tickX + 8,
			center,
			`${round(item.p50_ms)} / ${round(item.p95_ms)} ms${cli ? " · CLI" : ""}`,
			{
				size: 12,
				fill: Color.Text,
				weight: cli ? "700" : "400",
			},
		),
	);
	return parts;
}

export function renderScenarioTimelineSvg(input: CheckpointChartInput): string {
	const scenarios = input.simulation.scenarios;
	const width = 880;
	const plotLeft = 24;
	const plotWidth = 640;
	const endLabelX = plotLeft + plotWidth + 16;
	const top = 118;
	const rowH = 54;
	const maxMinutes = Math.max(...scenarios.map((item) => item.session_minutes));
	const x = (minute: number): number =>
		plotLeft + (Math.min(minute, maxMinutes) / maxMinutes) * plotWidth;
	const plotBottom = top + scenarios.length * rowH;
	const axis: string[] = [];
	const hourStep = maxMinutes > 600 ? 120 : 60;
	for (let minute = 0; minute <= maxMinutes; minute += hourStep) {
		axis.push(
			line(x(minute), top, x(minute), plotBottom, Color.Grid),
			text(x(minute), plotBottom + 14, `${minute / 60} h`, {
				size: 11,
				fill: Color.Muted,
				anchor: TextAnchor.Middle,
			}),
		);
	}
	axis.push(
		text(
			x(maxMinutes / 2),
			plotBottom + 32,
			"time from session start (simulated clock)",
			{
				size: 11,
				fill: Color.Muted,
				anchor: TextAnchor.Middle,
			},
		),
	);
	const rows = scenarios.flatMap((scenario, index) =>
		scenarioRow(scenario, top + index * rowH, x, endLabelX),
	);
	const policy = input.simulation.policy;
	const height = plotBottom + 48;
	return svgDocument(width, height, "Checkpoint scenario timeline", [
		text(
			24,
			30,
			"Checkpoint wakes continue with progress and end on no progress, pause, or a question",
			{
				size: 17,
				fill: Color.Title,
				weight: "700",
			},
		),
		text(
			24,
			52,
			`Simulated lead sessions through the real hook and wait code: interval ${input.simulation.model.interval_minutes} min, max_idle_wakes ${policy.max_idle_wakes}, max_unproductive ${policy.max_unproductive}.`,
			{
				size: 12,
				fill: Color.Muted,
			},
		),
		...legend(24, 80, [
			{ swatch: markerInjected(6, 0), label: "context injected" },
			{ swatch: markerHeldStop(6, 0), label: "Stop held" },
			{ swatch: markerWake(6, 0), label: "wake" },
			{ swatch: markerWokeSilent(6, 0), label: "wait ended, no wake" },
			{ swatch: markerEvent(6, 0), label: "teammates quiet / pause" },
			{ swatch: markerLastActivation(6, 0), label: "last activation" },
		]),
		...axis,
		...rows,
	]);
}

function scenarioRow(
	scenario: CheckpointScenarioResult,
	y: number,
	x: (minute: number) => number,
	endLabelX: number,
): string[] {
	const lineY = y + 28;
	const parts = [
		text(x(0), y + 11, stripTicks(scenarioDisplayLabel(scenario)), {
			size: 12,
			fill: Color.Text,
			weight: "700",
		}),
		`<line x1="${x(0)}" y1="${lineY}" x2="${x(scenario.session_minutes)}" y2="${lineY}" stroke="${Color.Session}" stroke-width="4" stroke-linecap="round"/>`,
		line(
			x(scenario.session_minutes),
			lineY - 9,
			x(scenario.session_minutes),
			lineY + 9,
			Color.Axis,
			3,
		),
	];
	if (scenario.last_activation_minute !== null) {
		parts.push(markerLastActivation(x(scenario.last_activation_minute), lineY));
	}
	for (const event of scenario.events) {
		const marker = eventMarker(event, x(event.minute), lineY);
		if (marker) parts.push(marker);
	}
	parts.push(
		text(
			endLabelX,
			lineY - 8,
			`${plural(scenario.wakes, "wake")}, ${scenario.stop_blocks} held`,
			{
				size: 12,
				fill: Color.Text,
				weight: "700",
			},
		),
		text(endLabelX, lineY + 8, scenarioEndText(scenario), {
			size: 11,
			fill: Color.Muted,
		}),
	);
	return parts;
}

export const ScenarioEnd = {
	StillRunning: "still_running",
	UserPaused: "user_paused",
	EndedWithQuestion: "ended_with_question",
	NoProgress: "no_progress",
	Other: "other",
} as const;
export type ScenarioEnd = (typeof ScenarioEnd)[keyof typeof ScenarioEnd];

const SCENARIO_END_TEXT: Readonly<
	Record<Exclude<ScenarioEnd, typeof ScenarioEnd.Other>, string>
> = {
	[ScenarioEnd.StillRunning]: "still running at the end",
	[ScenarioEnd.UserPaused]: "stopped by checkpoint pause",
	[ScenarioEnd.EndedWithQuestion]: "ends with a question; no wake",
	[ScenarioEnd.NoProgress]: "no progress; stopped by itself",
};

export function classifyScenarioEnd(
	scenario: Pick<CheckpointScenarioResult, "end_state" | "events">,
): ScenarioEnd {
	if (scenario.end_state === SESSION_ENDED_WHILE_WAITING) {
		return ScenarioEnd.StillRunning;
	}
	if (
		scenario.end_state ===
		waitEndedWithoutOutput(CheckpointWaitStatus.UserPaused)
	) {
		return ScenarioEnd.UserPaused;
	}
	if (scenario.end_state !== LEAD_STOPPED_WITHOUT_WAIT) {
		return ScenarioEnd.Other;
	}
	const lastOf = (kind: SimEventKind): SimEvent | undefined =>
		scenario.events.filter((event) => event.kind === kind).at(-1);
	if (
		lastOf(SimEventKind.StopAllowed)?.detail ===
		CheckpointStopReason.EndsWithQuestion
	) {
		return ScenarioEnd.EndedWithQuestion;
	}
	if (lastOf(SimEventKind.Woke)?.detail === CheckpointWaitStatus.WokeIdlePaused) {
		return ScenarioEnd.NoProgress;
	}
	return ScenarioEnd.Other;
}

export function scenarioEndText(
	scenario: Pick<CheckpointScenarioResult, "end_state" | "events">,
): string {
	const end = classifyScenarioEnd(scenario);
	return end === ScenarioEnd.Other
		? `ended: ${scenario.end_state}`
		: SCENARIO_END_TEXT[end];
}

function eventMarker(event: SimEvent, cx: number, cy: number): string | null {
	switch (event.kind) {
		case SimEventKind.Injected:
			return markerInjected(cx, cy);
		case SimEventKind.StopBlocked:
			return markerHeldStop(cx, cy);
		case SimEventKind.Woke:
			return markerWake(cx, cy);
		case SimEventKind.Quiet:
		case SimEventKind.Paused:
			return [
				markerEvent(cx, cy + 14),
				text(
					cx + 8,
					cy + 14,
					event.kind === SimEventKind.Quiet ? "quiet" : "pause",
					{
						size: 11,
						fill: Color.Muted,
					},
				),
			].join("\n");
		case SimEventKind.WokeSilent:
			return markerWokeSilent(cx, cy);
		default:
			return null;
	}
}

function markerInjected(cx: number, cy: number): string {
	const half = 4.5;
	return `<rect x="${round(cx - half)}" y="${round(cy - half)}" width="${half * 2}" height="${half * 2}" fill="${Color.Background}" stroke="${Color.Inject}" stroke-width="2"/>`;
}

function markerWokeSilent(cx: number, cy: number): string {
	return `<circle cx="${round(cx)}" cy="${cy}" r="3.5" fill="${Color.Background}" stroke="${Color.Event}" stroke-width="1.5"/>`;
}

function markerHeldStop(cx: number, cy: number): string {
	const r = 6;
	return `<path d="M ${round(cx)} ${cy - r} L ${round(cx + r)} ${cy} L ${round(cx)} ${cy + r} L ${round(cx - r)} ${cy} Z" fill="${Color.Stop}"/>`;
}

function markerWake(cx: number, cy: number): string {
	return `<circle cx="${round(cx)}" cy="${cy}" r="3.5" fill="${Color.Wake}"/>`;
}

function markerEvent(cx: number, cy: number): string {
	return `<path d="M ${round(cx - 5)} ${cy + 4} L ${round(cx + 5)} ${cy + 4} L ${round(cx)} ${cy - 4} Z" fill="${Color.Event}"/>`;
}

function markerLastActivation(cx: number, cy: number): string {
	return line(cx, cy - 9, cx, cy + 9, Color.LastActivation, 2);
}

interface LegendItem {
	swatch: string;
	label: string;
}

function legend(left: number, cy: number, items: LegendItem[]): string[] {
	let xPos = left;
	const parts: string[] = [];
	for (const item of items) {
		parts.push(
			`<g transform="translate(${round(xPos)} ${cy})">${item.swatch}</g>`,
			text(xPos + 18, cy, item.label, { size: 12, fill: Color.Text }),
		);
		xPos += 18 + item.label.length * 6.4 + 22;
	}
	return parts;
}

function swatchRect(fill: string, hatched: boolean): string {
	const base = `<rect x="0" y="-6" width="12" height="12" fill="${fill}"/>`;
	return hatched
		? `${base}<rect x="0" y="-6" width="12" height="12" fill="url(#cli-hatch)"/>`
		: base;
}

function swatchTick(): string {
	return [line(0, 0, 8, 0, Color.Text), line(8, -6, 8, 6, Color.Text, 2)].join(
		"",
	);
}

function hatchPattern(): string {
	return `<defs><pattern id="cli-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="${Color.CliHatch}" stroke-width="2"/></pattern></defs>`;
}

interface HookGroup {
	hook: string;
	cases: HookCostCase[];
}

function groupByHook(cases: readonly HookCostCase[]): HookGroup[] {
	const groups: HookGroup[] = [];
	for (const item of cases) {
		const last = groups.at(-1);
		if (last && last.hook === item.hook) last.cases.push(item);
		else groups.push({ hook: item.hook, cases: [item] });
	}
	return groups;
}

function niceCeiling(value: number): number {
	const step = 50;
	return Math.max(step, Math.ceil(value / step) * step);
}

const TextAnchor = {
	Start: "start",
	Middle: "middle",
	End: "end",
} as const;
type TextAnchor = (typeof TextAnchor)[keyof typeof TextAnchor];

interface TextStyle {
	size: number;
	fill: string;
	weight?: string;
	anchor?: TextAnchor;
}

function text(
	xPos: number,
	yPos: number,
	value: string,
	style: TextStyle,
): string {
	return `<text x="${round(xPos)}" y="${round(yPos)}" ${FONT} font-size="${style.size}" font-weight="${style.weight ?? "400"}" fill="${style.fill}" text-anchor="${style.anchor ?? TextAnchor.Start}" dominant-baseline="central">${escapeXml(value)}</text>`;
}

function line(
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	stroke: string,
	strokeWidth = 1,
): string {
	return `<line x1="${round(x1)}" y1="${round(y1)}" x2="${round(x2)}" y2="${round(y2)}" stroke="${stroke}" stroke-width="${strokeWidth}"/>`;
}

function svgDocument(
	width: number,
	height: number,
	title: string,
	parts: string[],
): string {
	return [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(title)}">`,
		`<title>${escapeXml(title)}</title>`,
		`<rect width="${width}" height="${height}" fill="${Color.Background}"/>`,
		...parts,
		"</svg>",
		"",
	].join("\n");
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function stripTicks(value: string): string {
	return value.replaceAll("`", "");
}

function round(value: number): number {
	return Math.round(value * 10) / 10;
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}
