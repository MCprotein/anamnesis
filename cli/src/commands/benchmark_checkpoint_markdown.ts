import type { CheckpointBenchmarkResult } from "./benchmark_checkpoint.js";
import {
	type CheckpointScenarioResult,
	SimEventKind,
	WakeBoundScope,
} from "./benchmark_checkpoint_scenarios.js";

const EVENT_LABELS: Readonly<Record<SimEventKind, string>> = {
	[SimEventKind.Injected]: "inject",
	[SimEventKind.StopBlocked]: "hold",
	[SimEventKind.StopAllowed]: "allow",
	[SimEventKind.WaitStarted]: "wait",
	[SimEventKind.WaitRefused]: "no-wait",
	[SimEventKind.Woke]: "WAKE",
	[SimEventKind.WokeSilent]: "silent-end",
	[SimEventKind.Paused]: "PAUSE",
	[SimEventKind.Quiet]: "QUIET",
};

export function renderCheckpointBenchmarkMarkdown(
	result: CheckpointBenchmarkResult,
): string {
	const model = result.simulation.model;
	const policy = result.simulation.policy;
	return [
		"# Checkpoint benchmark",
		"",
		`Generated: ${result.generatedAt}`,
		`Schema: \`${result.schemaVersion}\``,
		`Environment: Node ${result.environment.node}, ${result.environment.platform}/${result.environment.arch}`,
		`Status: ${result.ok ? "all hook checks and wake bounds pass" : "at least one check failed"}`,
		"",
		"This benchmark makes no model calls. Hook timings come from real hook processes.",
		"Scenario counts come from the real checkpoint hook and wait code with a simulated clock.",
		"",
		"## Hook cost",
		"",
		`Each case runs ${result.hookCost.runs} times after ${result.hookCost.warmup_runs} warm-up run in a temporary git project with a temporary \`ANAMNESIS_HOME\`.`,
		"A shim on `PATH` counts CLI launches. Time is the wall time of the whole hook process.",
		"",
		"| Case | Hook | CLI launches | p50 ms | p95 ms | Check |",
		"|---|---|---:|---:|---:|---|",
		...result.hookCost.cases.map(
			(item) =>
				`| ${item.label} | \`${item.hook}\` | ${item.cli_launches}/${item.runs} | ${item.p50_ms} | ${item.p95_ms} | ${item.ok ? "pass" : `fail (${item.output_mismatches})`} |`,
		),
		"",
		"## Scenario simulation",
		"",
		`Policy: interval \`${policy.interval}\`, \`stop_continue: ${policy.stop_continue}\`, \`wake_timer: ${policy.wake_timer}\`, \`max_unproductive: ${policy.max_unproductive}\`, \`max_idle_wakes: ${policy.max_idle_wakes}\`.`,
		`Session: ${model.session_minutes / 60} h. First lead turn ${model.first_turn_minutes} min, wake turn ${model.wake_turn_minutes} min, turn after a held Stop ${model.block_turn_minutes} min, one tool batch per ${model.batch_every_minutes} min.`,
		`Teammate progress changes every ${model.teammate_change_minutes} min. The scenario event (quiet or pause) is at ${model.event_at_minutes} min.`,
		"",
		"| Scenario | Injections | Held Stops | Wakes | Wakes after event | Lead activations | Last activation | Wake bound | End |",
		"|---|---:|---:|---:|---:|---:|---:|---|---|",
		...result.simulation.scenarios.map(scenarioRow),
		"",
		"A lead activation is one injected context, one held Stop, or one wake.",
		"",
		"Assumptions:",
		"",
		...result.simulation.assumptions.map((line) => `- ${line}`),
		"",
		"<details>",
		"<summary>Event timelines (minute: event)</summary>",
		"",
		...result.simulation.scenarios.flatMap((scenario) => [
			`- \`${scenario.id}\`: ${timeline(scenario)}`,
		]),
		"",
		"</details>",
		"",
		"## Token estimate",
		"",
		result.tokenEstimate.basis,
		`One activation = ${formatTokens(result.tokenEstimate.per_activation_input_tokens)} input and ${formatTokens(result.tokenEstimate.per_activation_output_tokens)} output tokens (external median, see below).`,
		"",
		"| Scenario or reference | Activations or checks | Input tokens | Output tokens |",
		"|---|---:|---:|---:|",
		...result.tokenEstimate.scenarios.map(
			(item) =>
				`| \`${item.id}\` (simulated) | ${item.lead_activations} | ${formatTokens(item.input_tokens)} | ${formatTokens(item.output_tokens)} |`,
		),
		...result.tokenEstimate.manual_references.map(
			(item) =>
				`| ${item.label} (manual reference) | ${item.checks} | ${formatTokens(item.input_tokens)} | ${formatTokens(item.output_tokens)} |`,
		),
		"",
		"## External baseline (not simulated)",
		"",
		externalBaselineText(result),
		"",
		"## Limits",
		"",
		"- Real model compliance is not measured. The simulated lead follows every checkpoint text.",
		"- Whether Claude Code gives a wake turn a new `prompt_id` is not confirmed. If it reuses the id, fewer Stops are held.",
		"- Hook timings come from one machine and a one-commit repository. Larger repositories and more worktrees make the git progress check slower.",
		"- The token estimate multiplies external medians by simulated counts. It is not a measured cost and not a billing claim.",
		"- Codex and Cursor are not measured.",
		"",
		"## Reproduce",
		"",
		"```bash",
		"npm run build",
		`npx tsx cli/src/index.ts benchmark checkpoint --runs ${result.hookCost.runs} --write`,
		"```",
		"",
		"`npm run benchmark:checkpoint` runs both steps with 20 runs.",
		"",
	].join("\n");
}

function scenarioRow(scenario: CheckpointScenarioResult): string {
	const scope =
		scenario.wake_bound.scope === WakeBoundScope.Session
			? "whole session"
			: "after event";
	const last =
		scenario.last_activation_minute === null
			? "none"
			: `${scenario.last_activation_minute} min`;
	return `| ${scenario.label} | ${scenario.injections} | ${scenario.stop_blocks} | ${scenario.wakes} | ${scenario.wakes_after_event} | ${scenario.lead_activations} | ${last} | ≤ ${scenario.wake_bound.limit} (${scope}; ${scenario.wake_bound.rule}) ${scenario.within_bound ? "pass" : "FAIL"} | ${scenario.end_state} |`;
}

function timeline(scenario: CheckpointScenarioResult): string {
	return scenario.events
		.filter(
			(event) =>
				event.kind !== SimEventKind.StopAllowed &&
				event.kind !== SimEventKind.WaitStarted,
		)
		.map((event) => `${event.minute} ${EVENT_LABELS[event.kind]}`)
		.join(", ");
}

function externalBaselineText(result: CheckpointBenchmarkResult): string {
	const base = result.externalBaseline;
	return [
		`${base.source} All values are approximate.`,
		"",
		`- Hand-typed check prompts: ${base.manual_check_prompts} in ${base.session_hours} h of one session.`,
		`- Gap between check prompts: median ${base.gap_minutes.p50} min (p25 ${base.gap_minutes.p25} min, p75 ${base.gap_minutes.p75} min). ${base.gaps_over_60_minutes} gaps were longer than 60 min; the longest was about ${base.max_gap_hours} h.`,
		`- One check: median ${base.per_check.model_calls_p50} model calls, about ${formatTokens(base.per_check.input_tokens_p50)} input tokens (cache read median about ${formatTokens(base.per_check.cache_read_tokens_p50)}), about ${formatTokens(base.per_check.output_tokens_p50)} output tokens.`,
		`- Checks used ${base.per_check.share_of_session_input_pct}% of the session input (measured over ${base.per_check.share_sample_checks} checks).`,
		`- One ordinary user turn in the same session: median about ${formatTokens(base.ordinary_user_turn.input_tokens_p50)} input and ${formatTokens(base.ordinary_user_turn.output_tokens_p50)} output tokens.`,
	].join("\n");
}

export function formatTokens(value: number): string {
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
	if (value >= 1_000) return `${Math.round(value / 100) / 10}k`;
	return String(value);
}
