import * as fs from "node:fs";
import * as path from "node:path";
import { CHECKPOINT_MAX_WORKTREES } from "../core/checkpoint_progress.js";
import { resolveLibraryRoot } from "../library_root.js";
import {
	CheckpointChartError,
	type CheckpointChartInput,
	readCheckpointChartInput,
	writeCheckpointBenchmarkCharts,
} from "./benchmark_checkpoint_charts.js";
import {
	type CheckpointBenchmarkEnvironment,
	checkpointBenchmarkEnvironment,
} from "./benchmark_checkpoint_environment.js";
import {
	type CheckpointTokenEstimate,
	type CumulativeLatency,
	cumulativeLatency,
	EXTERNAL_MANUAL_CHECKPOINT_BASELINE,
	estimateTokens,
} from "./benchmark_checkpoint_estimates.js";
import {
	type FingerprintCostOptions,
	type FingerprintCostResult,
	measureFingerprintCost,
} from "./benchmark_checkpoint_fingerprint.js";
import {
	type HookCostOptions,
	type HookCostResult,
	measureCheckpointHookCost,
} from "./benchmark_checkpoint_hooks.js";
import { renderCheckpointBenchmarkMarkdown } from "./benchmark_checkpoint_markdown.js";
import {
	CHECKPOINT_BENCHMARK_JSON_FILE,
	CHECKPOINT_BENCHMARK_MARKDOWN_FILE,
	CHECKPOINT_BENCHMARK_OUTPUT_DIR,
} from "./benchmark_checkpoint_paths.js";
import {
	type CheckpointSimulationModel,
	type CheckpointSimulationResult,
	runCheckpointSimulation,
} from "./benchmark_checkpoint_scenarios.js";

export const CHECKPOINT_BENCHMARK_SCHEMA_VERSION =
	"anamnesis.checkpoint_benchmark.v1";
export { CHECKPOINT_BENCHMARK_OUTPUT_DIR } from "./benchmark_checkpoint_paths.js";
export const CHECKPOINT_BENCHMARK_DEFAULT_RUNS = 20;
export const CHECKPOINT_BENCHMARK_DEFAULT_ROUNDS = 3;
export const CHECKPOINT_BENCHMARK_DEFAULT_FINGERPRINT_FILES = 10_000;
export const CHECKPOINT_BENCHMARK_DEFAULT_FINGERPRINT_RUNS = 10;

export interface CheckpointBenchmarkResult {
	schemaVersion: typeof CHECKPOINT_BENCHMARK_SCHEMA_VERSION;
	generatedAt: string;
	environment: CheckpointBenchmarkEnvironment;
	hookCost: HookCostResult;
	cumulativeLatency: CumulativeLatency;
	fingerprintCost: FingerprintCostResult;
	simulation: CheckpointSimulationResult;
	tokenEstimate: CheckpointTokenEstimate;
	externalBaseline: typeof EXTERNAL_MANUAL_CHECKPOINT_BASELINE;
	ok: boolean;
	artifacts: {
		outputDir?: string;
		json?: string;
		markdown?: string;
		charts?: string[];
	};
}

export interface CheckpointBenchmarkOptions {
	projectRoot: string;
	runs?: number;
	rounds?: number;
	fingerprintFiles?: number;
	fingerprintRuns?: number;
	fingerprintWorktrees?: number;
	write?: boolean;
	outputPath?: string;
	cliEntry?: string;
	libraryRoot?: string;
	simulationModel?: CheckpointSimulationModel;
	measurers?: CheckpointBenchmarkMeasurers;
	now?: () => Date;
}

export interface CheckpointBenchmarkMeasurers {
	hookCost?: (options: HookCostOptions) => HookCostResult;
	fingerprintCost?: (options: FingerprintCostOptions) => FingerprintCostResult;
}

export class CheckpointBenchmarkError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CheckpointBenchmarkError";
	}
}

function positiveInteger(value: number, flag: string): number {
	if (!Number.isInteger(value) || value < 1) {
		throw new CheckpointBenchmarkError(`${flag} requires a positive integer`);
	}
	return value;
}

export async function checkpointBenchmark(
	opts: CheckpointBenchmarkOptions,
): Promise<CheckpointBenchmarkResult> {
	const runs = positiveInteger(
		opts.runs ?? CHECKPOINT_BENCHMARK_DEFAULT_RUNS,
		"--runs",
	);
	const rounds = positiveInteger(
		opts.rounds ?? CHECKPOINT_BENCHMARK_DEFAULT_ROUNDS,
		"--rounds",
	);
	const fingerprintFiles = positiveInteger(
		opts.fingerprintFiles ?? CHECKPOINT_BENCHMARK_DEFAULT_FINGERPRINT_FILES,
		"--fingerprint-files",
	);
	const fingerprintRuns = positiveInteger(
		opts.fingerprintRuns ?? CHECKPOINT_BENCHMARK_DEFAULT_FINGERPRINT_RUNS,
		"--fingerprint-runs",
	);
	const libraryRoot = opts.libraryRoot ?? resolveLibraryRoot();
	const cliEntry =
		opts.cliEntry ?? path.join(libraryRoot, "cli", "dist", "index.js");
	const measureHooks = opts.measurers?.hookCost ?? measureCheckpointHookCost;
	const measureFingerprint =
		opts.measurers?.fingerprintCost ?? measureFingerprintCost;
	let hookCost: HookCostResult;
	try {
		hookCost = measureHooks({
			library_root: libraryRoot,
			cli_entry: cliEntry,
			runs,
			rounds,
		});
	} catch (error) {
		throw new CheckpointBenchmarkError((error as Error).message);
	}
	const fingerprintCost = measureFingerprint({
		runs: fingerprintRuns,
		tracked_files: fingerprintFiles,
		linked_worktrees: positiveInteger(
			opts.fingerprintWorktrees ?? CHECKPOINT_MAX_WORKTREES,
			"--fingerprint-worktrees",
		),
	});
	const simulation = await runCheckpointSimulation(opts.simulationModel);
	const result: CheckpointBenchmarkResult = {
		schemaVersion: CHECKPOINT_BENCHMARK_SCHEMA_VERSION,
		generatedAt: (opts.now?.() ?? new Date()).toISOString(),
		environment: checkpointBenchmarkEnvironment(libraryRoot),
		hookCost,
		cumulativeLatency: cumulativeLatency(hookCost, simulation),
		fingerprintCost,
		simulation,
		tokenEstimate: estimateTokens(simulation),
		externalBaseline: EXTERNAL_MANUAL_CHECKPOINT_BASELINE,
		ok:
			hookCost.cases.every((item) => item.ok) &&
			simulation.scenarios.every((item) => item.within_bound),
		artifacts: {},
	};
	if (opts.write) writeArtifacts(opts.projectRoot, opts.outputPath, result);
	return result;
}

function writeArtifacts(
	projectRoot: string,
	outputPath: string | undefined,
	result: CheckpointBenchmarkResult,
): void {
	const outputDir = path.resolve(
		projectRoot,
		outputPath ?? CHECKPOINT_BENCHMARK_OUTPUT_DIR,
	);
	fs.mkdirSync(outputDir, { recursive: true });
	const jsonPath = path.join(outputDir, CHECKPOINT_BENCHMARK_JSON_FILE);
	const markdownPath = path.join(outputDir, CHECKPOINT_BENCHMARK_MARKDOWN_FILE);
	const { artifacts: _artifacts, ...stored } = result;
	fs.writeFileSync(jsonPath, `${JSON.stringify(stored, null, 2)}\n`, "utf8");
	fs.writeFileSync(
		markdownPath,
		renderCheckpointBenchmarkMarkdown(result),
		"utf8",
	);
	const charts = writeCheckpointBenchmarkCharts(outputDir, result);
	result.artifacts = {
		outputDir: displayPath(projectRoot, outputDir),
		json: displayPath(projectRoot, jsonPath),
		markdown: displayPath(projectRoot, markdownPath),
		charts: charts.map((chart) => displayPath(projectRoot, chart)),
	};
}

export interface CheckpointChartsFromJsonOptions {
	projectRoot: string;
	jsonPath: string;
	outputPath?: string;
}

export function checkpointChartsFromJson(
	opts: CheckpointChartsFromJsonOptions,
): string[] {
	const jsonPath = path.resolve(opts.projectRoot, opts.jsonPath);
	const outputDir = opts.outputPath
		? path.resolve(opts.projectRoot, opts.outputPath)
		: path.dirname(jsonPath);
	let input: CheckpointChartInput;
	try {
		input = readCheckpointChartInput(jsonPath);
	} catch (error) {
		if (error instanceof CheckpointChartError) {
			throw new CheckpointBenchmarkError(error.message);
		}
		throw error;
	}
	return writeCheckpointBenchmarkCharts(outputDir, input).map((chart) =>
		displayPath(opts.projectRoot, chart),
	);
}

function displayPath(projectRoot: string, target: string): string {
	const relative = path.relative(path.resolve(projectRoot), target);
	return relative.startsWith("..") ? target : relative;
}
