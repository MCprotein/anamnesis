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
	readCheckpointChartInput,
	renderHookCostSvg,
	renderScenarioTimelineSvg,
} from "./benchmark_checkpoint_charts.js";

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
		expect(count(svg, /r="5" fill="#ffffff"/g)).toBe(
			sum((item) => item.injections) + 1,
		);
		expect(svg).toContain("1 wake, 1 held");
		expect(svg).not.toContain("`");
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
