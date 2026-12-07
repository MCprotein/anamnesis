import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	CheckpointBenchmarkError,
	checkpointBenchmark,
} from "./benchmark_checkpoint.js";
import { CheckpointHookCaseId } from "./benchmark_checkpoint_hooks.js";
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

function fakeCli(dir: string): string {
	const entry = path.join(dir, "fake-cli.mjs");
	fs.writeFileSync(
		entry,
		[
			"const [group, sub] = process.argv.slice(2);",
			'if (group === "checkpoint" && sub === "hook-post-tool-batch") process.stdout.write("anamnesis checkpoint (every PT20M): fake");',
			'if (group === "checkpoint" && sub === "hook-stop") process.stdout.write("fake hold");',
		].join("\n"),
	);
	return entry;
}

describe("checkpoint benchmark", () => {
	it("counts CLI launches per hook case and writes public-safe evidence", async () => {
		const scratch = tempDir("anamnesis-cp-bench-test-");
		const project = tempDir("anamnesis-cp-bench-out-");
		const result = await checkpointBenchmark({
			projectRoot: project,
			runs: 1,
			rounds: 2,
			fingerprintFiles: 20,
			fingerprintRuns: 1,
			fingerprintWorktrees: 2,
			write: true,
			cliEntry: fakeCli(scratch),
			simulationModel: {
				...DEFAULT_CHECKPOINT_SIMULATION_MODEL,
				session_minutes: 90,
				night_session_minutes: 90,
			},
			now: () => new Date("2026-12-07T00:00:00.000Z"),
		});
		const cases = new Map(result.hookCost.cases.map((item) => [item.id, item]));
		expect(result.hookCost.cases.every((item) => item.ok)).toBe(true);
		expect(
			cases.get(CheckpointHookCaseId.BatchNoCheckpoint)?.cli_launches,
		).toBe(0);
		expect(cases.get(CheckpointHookCaseId.BatchNotDue)?.cli_launches).toBe(0);
		expect(cases.get(CheckpointHookCaseId.BatchDue)?.cli_launches).toBe(2);
		expect(cases.get(CheckpointHookCaseId.StopContinueOff)?.cli_launches).toBe(
			0,
		);
		expect(cases.get(CheckpointHookCaseId.StopQuestion)?.cli_launches).toBe(0);
		expect(cases.get(CheckpointHookCaseId.StopBlocks)?.cli_launches).toBe(2);
		expect(
			cases.get(CheckpointHookCaseId.StopBlocks)?.round_p50_ms,
		).toHaveLength(2);
		expect(
			result.fingerprintCost.cases.map((item) => item.linked_worktrees),
		).toEqual([0, 0, 2]);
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
