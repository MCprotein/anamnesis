import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	CHECKPOINT_BENCHMARK_OUTPUT_DIR,
	CheckpointBenchmarkError,
	checkpointChartsFromJson,
} from "./benchmark_checkpoint.js";
import {
	CheckpointChartError,
	CheckpointChartFile,
	classifyScenarioEnd,
	readCheckpointChartInput,
	renderHookCostSvg,
	renderScenarioTimelineSvg,
	ScenarioEnd,
	scenarioEndText,
} from "./benchmark_checkpoint_charts.js";
import {
	HOOK_CASE_DISPLAY_LABEL,
	SCENARIO_DISPLAY_LABEL,
} from "./benchmark_checkpoint_labels.js";
import {
	CheckpointScenarioId,
	LEAD_STOPPED_WITHOUT_WAIT,
	SESSION_ENDED_WHILE_WAITING,
	type SimEvent,
	SimEventKind,
	waitEndedWithoutOutput,
} from "./benchmark_checkpoint_scenarios.js";
import { CheckpointWaitStatus } from "./checkpoint.js";
import { CheckpointStopReason } from "./checkpoint_hook.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const evidenceDir = path.join(repoRoot, CHECKPOINT_BENCHMARK_OUTPUT_DIR);
const evidenceJson = path.join(evidenceDir, "checkpoint.json");

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-cp-charts-"));
	roots.push(dir);
	return dir;
}

function count(text: string, pattern: RegExp): number {
	return text.match(pattern)?.length ?? 0;
}

describe("checkpoint benchmark charts", () => {
	const input = readCheckpointChartInput(evidenceJson);

	it("draws one p50 bar per hook case and hatches only the CLI cases", () => {
		const svg = renderHookCostSvg(input);
		const cases = input.hookCost.cases;
		expect(count(svg, /<rect [^>]*><title>/g)).toBe(cases.length);
		expect(count(svg, /<rect [^>]*fill="url\(#cli-hatch\)"\/>/g)).toBe(
			cases.filter((item) => item.cli_launches > 0).length + 1,
		);
		for (const item of cases) {
			expect(svg).toContain(`p50 ${item.p50_ms} ms, p95 ${item.p95_ms} ms`);
		}
		expect(svg).toContain(
			`${input.cumulativeLatency.total_extra_seconds} s extra in total`,
		);
		expect(svg).toContain('stroke-dasharray="4 3"');
	});

	it("draws one marker per wake, held Stop, and injection in the timeline", () => {
		const svg = renderScenarioTimelineSvg(input);
		const scenarios = input.simulation.scenarios;
		const sum = (pick: (item: (typeof scenarios)[number]) => number): number =>
			scenarios.reduce((total, item) => total + pick(item), 0);
		expect(count(svg, /r="3.5" fill="#d97706"/g)).toBe(
			sum((item) => item.wakes) + 1,
		);
		expect(count(svg, /<path d="M [^"]+ Z" fill="#334155"\/>/g)).toBe(
			sum((item) => item.stop_blocks) + 1,
		);
		expect(count(svg, /<rect [^>]*fill="#ffffff" stroke="#334155"/g)).toBe(
			sum((item) => item.injections) + 1,
		);
		expect(count(svg, /r="3.5" fill="#ffffff"/g)).toBe(
			sum(
				(item) =>
					item.events.filter((event) => event.kind === SimEventKind.WokeSilent)
						.length,
			) + 1,
		);
		expect(svg).toContain("wait ended, no wake");
		expect(svg).toContain("1 wake, 1 held");
		expect(svg).not.toContain("`");
	});

	it("names why each scenario ended instead of calling every end a self-stop", () => {
		const expected: Record<CheckpointScenarioId, ScenarioEnd> = {
			[CheckpointScenarioId.SteadyProgress]: ScenarioEnd.StillRunning,
			[CheckpointScenarioId.QuietAfterOneHour]: ScenarioEnd.NoProgress,
			[CheckpointScenarioId.SlowGit]: ScenarioEnd.NoProgress,
			[CheckpointScenarioId.PausedAfterOneHour]: ScenarioEnd.UserPaused,
			[CheckpointScenarioId.LeadAsksQuestion]: ScenarioEnd.EndedWithQuestion,
			[CheckpointScenarioId.NightWithProgress]: ScenarioEnd.StillRunning,
			[CheckpointScenarioId.NightQuiet]: ScenarioEnd.NoProgress,
		};
		const svg = renderScenarioTimelineSvg(input);
		for (const scenario of input.simulation.scenarios) {
			expect(classifyScenarioEnd(scenario)).toBe(expected[scenario.id]);
			expect(svg).toContain(`>${scenarioEndText(scenario)}</text>`);
		}
		expect(svg).not.toContain("stops itself when it goes quiet");
	});

	it("maps every end_state value to its end text", () => {
		const stopAllowed = (detail: string): SimEvent => ({
			minute: 1,
			kind: SimEventKind.StopAllowed,
			detail,
		});
		const woke = (detail: string): SimEvent => ({
			minute: 2,
			kind: SimEventKind.Woke,
			detail,
		});
		const cases: [string, SimEvent[], string][] = [
			[SESSION_ENDED_WHILE_WAITING, [], "still running at the end"],
			[
				waitEndedWithoutOutput(CheckpointWaitStatus.UserPaused),
				[],
				"stopped by checkpoint pause",
			],
			[
				LEAD_STOPPED_WITHOUT_WAIT,
				[stopAllowed(CheckpointStopReason.EndsWithQuestion)],
				"ends with a question; no wake",
			],
			[
				LEAD_STOPPED_WITHOUT_WAIT,
				[woke(CheckpointWaitStatus.WokeIdlePaused), stopAllowed("within_interval")],
				"no progress; stopped by itself",
			],
			[
				waitEndedWithoutOutput(CheckpointWaitStatus.Disabled),
				[],
				`ended: ${waitEndedWithoutOutput(CheckpointWaitStatus.Disabled)}`,
			],
			[
				LEAD_STOPPED_WITHOUT_WAIT,
				[stopAllowed("within_interval")],
				`ended: ${LEAD_STOPPED_WITHOUT_WAIT}`,
			],
		];
		for (const [endState, events, textValue] of cases) {
			expect(scenarioEndText({ end_state: endState, events })).toBe(textValue);
		}
	});

	it("uses the evidence README table names for every hook case and scenario", () => {
		const readme = fs.readFileSync(path.join(evidenceDir, "README.md"), "utf8");
		const hookSvg = renderHookCostSvg(input);
		const timelineSvg = renderScenarioTimelineSvg(input);
		for (const label of Object.values(HOOK_CASE_DISPLAY_LABEL)) {
			expect(readme).toContain(`| ${label} |`);
			expect(hookSvg).toContain(`>${label.replaceAll("`", "")}</text>`);
		}
		for (const label of Object.values(SCENARIO_DISPLAY_LABEL)) {
			expect(readme).toContain(`| ${label} |`);
			expect(timelineSvg).toContain(`>${label.replaceAll("`", "")}</text>`);
		}
	});

	it("centers every text line vertically on its y position", () => {
		for (const svg of [
			renderHookCostSvg(input),
			renderScenarioTimelineSvg(input),
		]) {
			const texts = svg.match(/<text [^>]*>/g) ?? [];
			expect(texts.length).toBeGreaterThan(10);
			for (const tag of texts) {
				expect(tag).toContain('dominant-baseline="central"');
			}
			expect(svg).toMatch(/<rect width="\d+" height="\d+" fill="#ffffff"\/>/);
		}
	});

	it("keeps the committed charts in sync with the committed JSON", () => {
		expect(
			fs.readFileSync(
				path.join(evidenceDir, CheckpointChartFile.HookCost),
				"utf8",
			),
		).toBe(renderHookCostSvg(input));
		expect(
			fs.readFileSync(
				path.join(evidenceDir, CheckpointChartFile.ScenarioTimeline),
				"utf8",
			),
		).toBe(renderScenarioTimelineSvg(input));
	});

	it("renders the charts from a JSON file without measuring", () => {
		const project = tempDir();
		fs.copyFileSync(evidenceJson, path.join(project, "checkpoint.json"));
		const charts = checkpointChartsFromJson({
			projectRoot: project,
			jsonPath: "checkpoint.json",
			outputPath: "out",
		});
		expect(charts).toEqual([
			path.join("out", CheckpointChartFile.HookCost),
			path.join("out", CheckpointChartFile.ScenarioTimeline),
		]);
		for (const chart of charts) {
			expect(fs.existsSync(path.join(project, chart))).toBe(true);
		}
	});

	it("rejects old or broken result files with a field name", () => {
		const project = tempDir();
		const valid = JSON.parse(fs.readFileSync(evidenceJson, "utf8"));
		const broken: [string, (value: Record<string, any>) => void, RegExp][] = [
			["model", (value) => delete value.simulation.model, /simulation\.model/],
			[
				"interval",
				(value) => delete value.simulation.model.interval_minutes,
				/simulation\.model\.interval_minutes/,
			],
			[
				"policy",
				(value) => (value.simulation.policy.max_idle_wakes = "6"),
				/simulation\.policy\.max_idle_wakes/,
			],
			["rounds", (value) => delete value.hookCost.rounds, /hookCost\.rounds/],
			["runs", (value) => (value.hookCost.runs = null), /hookCost\.runs/],
			["cases", (value) => (value.hookCost.cases = []), /hookCost\.cases/],
			[
				"case",
				(value) => (value.hookCost.cases[0].p95_ms = "21"),
				/hookCost\.cases\[0\]\.p95_ms/,
			],
			[
				"latency",
				(value) => delete value.cumulativeLatency.held_stops,
				/cumulativeLatency\.held_stops/,
			],
			[
				"events",
				(value) => delete value.simulation.scenarios[1].events,
				/simulation\.scenarios\[1\]\.events/,
			],
			[
				"last activation",
				(value) => (value.simulation.scenarios[0].last_activation_minute = "x"),
				/last_activation_minute/,
			],
		];
		for (const [name, breakIt, field] of broken) {
			const value = structuredClone(valid);
			breakIt(value);
			const file = path.join(project, `${name}.json`);
			fs.writeFileSync(file, JSON.stringify(value));
			expect(() => readCheckpointChartInput(file)).toThrow(
				/is not a checkpoint benchmark result \(/,
			);
			expect(() => readCheckpointChartInput(file)).toThrow(field);
		}
		fs.writeFileSync(path.join(project, "bad.json"), "{");
		expect(() =>
			readCheckpointChartInput(path.join(project, "bad.json")),
		).toThrow(CheckpointChartError);
	});

	it("rejects a file that is not a checkpoint benchmark result", () => {
		const project = tempDir();
		fs.writeFileSync(path.join(project, "other.json"), '{"ok": true}\n');
		expect(() =>
			readCheckpointChartInput(path.join(project, "other.json")),
		).toThrow(CheckpointChartError);
		expect(() =>
			checkpointChartsFromJson({
				projectRoot: project,
				jsonPath: "other.json",
			}),
		).toThrow(CheckpointBenchmarkError);
	});
});
