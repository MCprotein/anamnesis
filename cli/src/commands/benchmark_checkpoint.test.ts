import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	CheckpointBenchmarkError,
	checkpointBenchmark,
} from "./benchmark_checkpoint.js";
import {
	type FingerprintCostOptions,
	type FingerprintCostResult,
	fingerprintShapes,
} from "./benchmark_checkpoint_fingerprint.js";
import {
	CheckpointHookCaseId,
	type HookCostOptions,
	type HookCostResult,
	HookOutputExpectation,
	HookRole,
} from "./benchmark_checkpoint_hooks.js";
import { DEFAULT_CHECKPOINT_SIMULATION_MODEL } from "./benchmark_checkpoint_scenarios.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function tempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

function fakeHookCost(options: HookCostOptions): HookCostResult {
	return {
		runs: options.runs,
		rounds: options.rounds,
		warmup_runs: 1,
		cases: Object.values(CheckpointHookCaseId).map((id) => ({
			id,
			label: id,
			role: HookRole.Checkpoint,
			hook: id,
			expected_cli_launches_per_run: 0,
			expected_output: HookOutputExpectation.Any,
			runs: options.runs * options.rounds,
			cli_launches: 0,
			output_mismatches: 0,
			ok: true,
			p50_ms: 10,
			p95_ms: 12,
			mean_ms: 10,
			min_ms: 9,
			max_ms: 12,
			round_p50_ms: Array.from({ length: options.rounds }, () => 10),
			round_p50_spread_ms: 0,
		})),
	};
}

function fakeFingerprintCost(
	options: FingerprintCostOptions,
): FingerprintCostResult {
	return {
		budget_ms: 50,
		max_worktrees: options.linked_worktrees,
		cases: fingerprintShapes(
			options.tracked_files,
			options.linked_worktrees,
		).map((shape) => ({
			...shape,
			runs: options.runs,
			p50_ms: 1,
			p95_ms: 1,
			max_ms: 1,
			partial_runs: 0,
		})),
	};
}

describe("checkpoint benchmark", () => {
	it("passes options to the measurers and writes public-safe evidence", async () => {
		const scratch = tempDir("anamnesis-cp-bench-test-");
		const project = tempDir("anamnesis-cp-bench-out-");
		const cliEntry = path.join(scratch, "fake-cli.mjs");
		const hookCalls: HookCostOptions[] = [];
		const fingerprintCalls: FingerprintCostOptions[] = [];
		const result = await checkpointBenchmark({
			projectRoot: project,
			runs: 1,
			rounds: 2,
			fingerprintFiles: 20,
			fingerprintRuns: 1,
			fingerprintWorktrees: 2,
			write: true,
			cliEntry,
			measurers: {
				hookCost: (options) => {
					hookCalls.push(options);
					return fakeHookCost(options);
				},
				fingerprintCost: (options) => {
					fingerprintCalls.push(options);
					return fakeFingerprintCost(options);
				},
			},
			simulationModel: {
				...DEFAULT_CHECKPOINT_SIMULATION_MODEL,
				session_minutes: 30,
				night_session_minutes: 30,
				first_turn_minutes: 5,
				interval_minutes: 10,
				event_at_minutes: 15,
			},
			now: () => new Date("2026-12-07T00:00:00.000Z"),
		});
		expect(hookCalls).toEqual([
			expect.objectContaining({ cli_entry: cliEntry, runs: 1, rounds: 2 }),
		]);
		expect(fingerprintCalls).toEqual([
			{ runs: 1, tracked_files: 20, linked_worktrees: 2 },
		]);
		expect(result.environment.git_version).toContain("git");
		expect(result.ok).toBe(true);
		expect(result.artifacts.json).toBe(
			path.join("docs", "benchmark-evidence", "checkpoint", "checkpoint.json"),
		);
		const json = fs.readFileSync(
			path.join(project, result.artifacts.json ?? ""),
			"utf8",
		);
		const markdown = fs.readFileSync(
			path.join(project, result.artifacts.markdown ?? ""),
			"utf8",
		);
		for (const text of [json, markdown]) {
			expect(text).not.toContain(os.tmpdir());
			expect(text).not.toContain(scratch);
		}
		expect(markdown).toContain("External baseline (not simulated)");
		expect(result.artifacts.charts).toHaveLength(2);
		for (const chart of result.artifacts.charts ?? []) {
			expect(markdown).toContain(`](${path.basename(chart)})`);
			expect(fs.readFileSync(path.join(project, chart), "utf8")).toContain(
				"<svg",
			);
		}
		expect(result.tokenEstimate.scenarios).toHaveLength(
			result.simulation.scenarios.length,
		);
	});

	it("rejects a missing CLI build and a bad run count", async () => {
		const project = tempDir("anamnesis-cp-bench-missing-");
		await expect(
			checkpointBenchmark({
				projectRoot: project,
				cliEntry: path.join(project, "missing.js"),
			}),
		).rejects.toThrow(CheckpointBenchmarkError);
		await expect(
			checkpointBenchmark({ projectRoot: project, runs: 0 }),
		).rejects.toThrow("--runs requires a positive integer");
	});
});
