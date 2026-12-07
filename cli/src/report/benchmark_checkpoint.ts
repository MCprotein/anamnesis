import type { CheckpointBenchmarkResult } from "../commands/benchmark_checkpoint.js";

export function formatCheckpointBenchmark(
	result: CheckpointBenchmarkResult,
): string[] {
	return [
		"anamnesis benchmark checkpoint",
		`  hook runs per case: ${result.hookCost.runs} (${result.hookCost.rounds} rounds)`,
		...result.hookCost.cases.map(
			(item) =>
				`  ${item.id}: p50 ${item.p50_ms} ms, p95 ${item.p95_ms} ms, round spread ${item.round_p50_spread_ms} ms, cli ${item.cli_launches}/${item.runs}, ${item.ok ? "pass" : "fail"}`,
		),
		`  cumulative delay over ${result.cumulativeLatency.session_hours} h: ${result.cumulativeLatency.total_extra_seconds} s`,
		...result.fingerprintCost.cases.map(
			(item) =>
				`  fingerprint ${item.id}: p50 ${item.p50_ms} ms, p95 ${item.p95_ms} ms, partial ${item.partial_runs}/${item.runs}`,
		),
		...result.simulation.scenarios.map(
			(item) =>
				`  ${item.id}: wakes ${item.wakes}, held stops ${item.stop_blocks}, injections ${item.injections}, bound ${item.within_bound ? "pass" : "fail"}`,
		),
		`  gate: ${result.ok ? "pass" : "fail"}`,
		...(result.artifacts.json ? [`  artifact: ${result.artifacts.json}`] : []),
		...(result.artifacts.markdown
			? [`  artifact: ${result.artifacts.markdown}`]
			: []),
		...(result.artifacts.charts ?? []).map((chart) => `  artifact: ${chart}`),
	];
}

export function reportCheckpointBenchmark(
	result: CheckpointBenchmarkResult,
): void {
	console.log(formatCheckpointBenchmark(result).join("\n"));
}
