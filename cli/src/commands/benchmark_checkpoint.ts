import * as fs from "node:fs";
import * as path from "node:path";
import { resolveLibraryRoot } from "../library_root.js";
import {
	type HookCostResult,
	measureCheckpointHookCost,
} from "./benchmark_checkpoint_hooks.js";
import { renderCheckpointBenchmarkMarkdown } from "./benchmark_checkpoint_markdown.js";
import {
	type CheckpointScenarioId,
	type CheckpointSimulationModel,
	type CheckpointSimulationResult,
	runCheckpointSimulation,
} from "./benchmark_checkpoint_scenarios.js";

export const CHECKPOINT_BENCHMARK_SCHEMA_VERSION =
	"anamnesis.checkpoint_benchmark.v1";
export const CHECKPOINT_BENCHMARK_OUTPUT_DIR =
	"docs/benchmark-evidence/checkpoint";
export const CHECKPOINT_BENCHMARK_DEFAULT_RUNS = 20;

export const EXTERNAL_MANUAL_CHECKPOINT_BASELINE = Object.freeze({
	source:
		"External measurement from one private multi-agent session. The raw records are not published.",
	session_hours: 178,
	manual_check_prompts: 180,
	gap_minutes: { p25: 8.7, p50: 20, p75: 20 },
	gaps_over_60_minutes: 3,
	max_gap_hours: 44,
	per_check: {
		model_calls_p50: 3,
		input_tokens_p50: 850_000,
		cache_read_tokens_p50: 800_000,
		output_tokens_p50: 2_800,
		share_of_session_input_pct: 2.5,
		share_sample_checks: 64,
	},
	ordinary_user_turn: {
		input_tokens_p50: 730_000,
		output_tokens_p50: 1_400,
	},
	values_are_approximate: true,
});

export interface CheckpointTokenScenario {
	id: CheckpointScenarioId;
	lead_activations: number;
	input_tokens: number;
	output_tokens: number;
}

export interface CheckpointTokenReference {
	label: string;
	checks: number;
	input_tokens: number;
	output_tokens: number;
}

export interface CheckpointTokenEstimate {
	basis: string;
	per_activation_input_tokens: number;
	per_activation_output_tokens: number;
	manual_references: CheckpointTokenReference[];
	scenarios: CheckpointTokenScenario[];
}

export interface CheckpointBenchmarkResult {
	schemaVersion: typeof CHECKPOINT_BENCHMARK_SCHEMA_VERSION;
	generatedAt: string;
	environment: { node: string; platform: string; arch: string };
	hookCost: HookCostResult;
	simulation: CheckpointSimulationResult;
	tokenEstimate: CheckpointTokenEstimate;
	externalBaseline: typeof EXTERNAL_MANUAL_CHECKPOINT_BASELINE;
	ok: boolean;
	artifacts: { outputDir?: string; json?: string; markdown?: string };
}

export interface CheckpointBenchmarkOptions {
	projectRoot: string;
	runs?: number;
	write?: boolean;
	outputPath?: string;
	cliEntry?: string;
	libraryRoot?: string;
	simulationModel?: CheckpointSimulationModel;
	now?: () => Date;
}

export class CheckpointBenchmarkError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CheckpointBenchmarkError";
	}
}

export async function checkpointBenchmark(
	opts: CheckpointBenchmarkOptions,
): Promise<CheckpointBenchmarkResult> {
	const runs = opts.runs ?? CHECKPOINT_BENCHMARK_DEFAULT_RUNS;
	if (!Number.isInteger(runs) || runs < 1) {
		throw new CheckpointBenchmarkError("--runs requires a positive integer");
	}
	const libraryRoot = opts.libraryRoot ?? resolveLibraryRoot();
	const cliEntry =
		opts.cliEntry ?? path.join(libraryRoot, "cli", "dist", "index.js");
	let hookCost: HookCostResult;
	try {
		hookCost = measureCheckpointHookCost({
			library_root: libraryRoot,
			cli_entry: cliEntry,
			runs,
		});
	} catch (error) {
		throw new CheckpointBenchmarkError((error as Error).message);
	}
	const simulation = await runCheckpointSimulation(opts.simulationModel);
	const result: CheckpointBenchmarkResult = {
		schemaVersion: CHECKPOINT_BENCHMARK_SCHEMA_VERSION,
		generatedAt: (opts.now?.() ?? new Date()).toISOString(),
		environment: {
			node: process.version,
			platform: process.platform,
			arch: process.arch,
		},
		hookCost,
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

export function estimateTokens(
	simulation: CheckpointSimulationResult,
): CheckpointTokenEstimate {
	const perCheck = EXTERNAL_MANUAL_CHECKPOINT_BASELINE.per_check;
	const hours = simulation.model.session_minutes / 60;
	const observedRate =
		EXTERNAL_MANUAL_CHECKPOINT_BASELINE.manual_check_prompts /
		EXTERNAL_MANUAL_CHECKPOINT_BASELINE.session_hours;
	const reference = (
		label: string,
		checks: number,
	): CheckpointTokenReference => ({
		label,
		checks: Math.round(checks * 10) / 10,
		input_tokens: Math.round(checks * perCheck.input_tokens_p50),
		output_tokens: Math.round(checks * perCheck.output_tokens_p50),
	});
	return {
		basis:
			"Upper estimate: every lead activation (wake, held Stop, or injected context) costs one median manual check.",
		per_activation_input_tokens: perCheck.input_tokens_p50,
		per_activation_output_tokens: perCheck.output_tokens_p50,
		manual_references: [
			reference(
				`Observed manual rate (180 prompts / 178 h) over ${hours} h`,
				observedRate * hours,
			),
			reference(
				`One manual check per median gap (${EXTERNAL_MANUAL_CHECKPOINT_BASELINE.gap_minutes.p50} min) over ${hours} h`,
				(hours * 60) / EXTERNAL_MANUAL_CHECKPOINT_BASELINE.gap_minutes.p50,
			),
		],
		scenarios: simulation.scenarios.map((scenario) => ({
			id: scenario.id,
			lead_activations: scenario.lead_activations,
			input_tokens: scenario.lead_activations * perCheck.input_tokens_p50,
			output_tokens: scenario.lead_activations * perCheck.output_tokens_p50,
		})),
	};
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
	const jsonPath = path.join(outputDir, "checkpoint.json");
	const markdownPath = path.join(outputDir, "checkpoint.md");
	const { artifacts: _artifacts, ...stored } = result;
	fs.writeFileSync(jsonPath, `${JSON.stringify(stored, null, 2)}\n`, "utf8");
	fs.writeFileSync(
		markdownPath,
		renderCheckpointBenchmarkMarkdown(result),
		"utf8",
	);
	result.artifacts = {
		outputDir: displayPath(projectRoot, outputDir),
		json: displayPath(projectRoot, jsonPath),
		markdown: displayPath(projectRoot, markdownPath),
	};
}

function displayPath(projectRoot: string, target: string): string {
	const relative = path.relative(path.resolve(projectRoot), target);
	return relative.startsWith("..") ? target : relative;
}
