import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../cli/args.js";
import { runBenchmark } from "./benchmark.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const evidenceJson = path.join(
	repoRoot,
	"docs",
	"benchmark-evidence",
	"checkpoint",
	"checkpoint.json",
);

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

async function run(
	...args: string[]
): Promise<{ code: number; errors: string; logs: string }> {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	const code = await runBenchmark(
		parseArgs(["node", "anamnesis", "benchmark", "checkpoint", ...args]),
	);
	return {
		code,
		errors: error.mock.calls.flat().join("\n"),
		logs: log.mock.calls.flat().join("\n"),
	};
}

describe("benchmark checkpoint --charts-from", () => {
	it("requires a path", async () => {
		for (const args of [["--charts-from"], ["--charts-from="]]) {
			const result = await run(...args);
			expect(result.code).toBe(1);
			expect(result.errors).toContain(
				"--charts-from requires a checkpoint.json path",
			);
		}
	});

	it("refuses measurement and output flags instead of ignoring them", async () => {
		const cases: [string[], string][] = [
			[["--write"], "--write"],
			[["--json"], "--json"],
			[["--runs", "5"], "--runs"],
			[["--rounds", "2", "--write"], "--write, --rounds"],
		];
		for (const [extra, named] of cases) {
			const result = await run("--charts-from", evidenceJson, ...extra);
			expect(result.code).toBe(1);
			expect(result.errors).toContain(
				`--charts-from only renders charts; remove ${named}`,
			);
		}
	});

	it("reports an unreadable or foreign file without a stack trace", async () => {
		const project = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-cp-dispatch-"));
		roots.push(project);
		const other = path.join(project, "other.json");
		fs.writeFileSync(other, '{"schemaVersion": "old"}\n');
		const result = await run("--charts-from", other);
		expect(result.code).toBe(1);
		expect(result.errors).toContain("is not a checkpoint benchmark result");
		expect(result.errors).not.toContain("    at ");
	});

	it("renders both charts into --output", async () => {
		const project = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-cp-dispatch-"));
		roots.push(project);
		const result = await run(
			"--charts-from",
			evidenceJson,
			"--project-root",
			project,
			"--output",
			"out",
		);
		expect(result.code).toBe(0);
		expect(fs.readdirSync(path.join(project, "out")).sort()).toEqual([
			"checkpoint-hook-cost.svg",
			"checkpoint-scenario-timeline.svg",
		]);
		expect(result.logs).toContain("artifact: out");
	});
});
