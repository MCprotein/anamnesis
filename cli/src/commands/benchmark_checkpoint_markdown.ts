import type { CheckpointBenchmarkResult } from "./benchmark_checkpoint.js";
import { CheckpointChartFile } from "./benchmark_checkpoint_charts.js";
import {
	CHECKPOINT_BENCHMARK_JSON_FILE,
	CHECKPOINT_BENCHMARK_OUTPUT_DIR,
} from "./benchmark_checkpoint_paths.js";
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
	return [
		"# Checkpoint benchmark",
		"",
		`Generated: ${result.generatedAt}`,
		`Schema: \`${result.schemaVersion}\``,
		`Status: ${result.ok ? "all hook checks and wake bounds pass" : "at least one check failed"}`,
		"",
		"This benchmark makes no model calls. Hook timings come from real hook processes.",
		"Scenario counts come from the real checkpoint hook and wait code with a simulated clock.",
		"",
		...chartSection(),
		...environmentSection(result),
		...hookSection(result),
		...latencySection(result),
		...fingerprintSection(result),
		...scenarioSection(result),
		...tokenSection(result),
		"## External baseline (not simulated)",
		"",
		externalBaselineText(result),
		"",
		"## Limits",
		"",
		"- Real model compliance is not measured. The simulated lead follows every checkpoint text.",
		"- Whether Claude Code gives a wake turn a new `prompt_id` is not confirmed. If it reuses the id, fewer Stops are held.",
		"- All timings come from one machine. Compare p50/p95 values only with each other on the same machine.",
		"- The external baseline is one private session. Its values are approximate.",
		"- While teammates keep making progress, nothing limits the number of wakes; only `checkpoint pause` or turning the checkpoint off stops them.",
		"- The token figures multiply an external median by simulated counts. They are not measured costs and not billing claims.",
		"- Codex and Cursor are not measured.",
		"",
		"## Reproduce",
		"",
		"```bash",
		"npm run build",
		`npx tsx cli/src/index.ts benchmark checkpoint --runs ${result.hookCost.runs} --rounds ${result.hookCost.rounds} --write`,
		"```",
		"",
		"`npm run benchmark:checkpoint` runs both steps with the default values.",
		"",
		"Render only the SVG charts from this JSON (no measurement):",
		"",
		"```bash",
		`npx tsx cli/src/index.ts benchmark checkpoint --charts-from ${CHECKPOINT_BENCHMARK_OUTPUT_DIR}/${CHECKPOINT_BENCHMARK_JSON_FILE}`,
		"```",
		"",
	].join("\n");
}

function chartSection(): string[] {
	return [
		"## Charts",
		"",
		`![Hook p50 and p95 per case; only the cases that launch the CLI are far above the Node floor](${CheckpointChartFile.HookCost})`,
		"",
		`![Simulated scenarios: wakes continue while teammates make progress; they stop by themselves when no progress is seen (teammates quiet or git slow), stop after checkpoint pause, and never start when the lead ends with a question](${CheckpointChartFile.ScenarioTimeline})`,
		"",
	];
}

function environmentSection(result: CheckpointBenchmarkResult): string[] {
	const env = result.environment;
	return [
		"## Environment",
		"",
		`- Commit: \`${env.commit}\`${env.worktree_dirty ? " (with uncommitted changes under cli/ or base/)" : ""}`,
		`- ${env.git_version}; Node ${env.node}`,
		`- ${env.platform}/${env.arch} ${env.os_release}; ${env.cpu_model}, ${env.cpu_count} CPUs, ${env.memory_gib} GiB`,
		"",
	];
}

function hookSection(result: CheckpointBenchmarkResult): string[] {
	const hooks = result.hookCost;
	return [
		"## Hook cost",
		"",
		`Each case runs ${hooks.runs} times in each of ${hooks.rounds} rounds, after ${hooks.warmup_runs} warm-up run per round. Every round uses a new temporary git project and a new temporary \`ANAMNESIS_HOME\`.`,
		"A shim on `PATH` counts CLI launches. Time is the wall time of the whole hook process. p50/p95 pool all rounds; the spread is max minus min of the round p50 values.",
		"",
		"| Case | Hook | CLI launches | p50 ms | p95 ms | Round p50 spread ms | Check |",
		"|---|---|---:|---:|---:|---:|---|",
		...hooks.cases.map(
			(item) =>
				`| ${item.label} | \`${item.hook}\` | ${item.cli_launches}/${item.runs} | ${item.p50_ms} | ${item.p95_ms} | ${item.round_p50_spread_ms} | ${item.ok ? "pass" : `fail (${item.output_mismatches})`} |`,
		),
		"",
	];
}

function latencySection(result: CheckpointBenchmarkResult): string[] {
	const latency = result.cumulativeLatency;
	return [
		"## Cumulative hook delay",
		"",
		`Assumption: ${latency.assumption}`,
		"",
		"| Source | Count | Extra ms each | Extra seconds |",
		"|---|---:|---:|---:|",
		`| PostToolBatch, on, before the interval | ${latency.tool_batches} | ${latency.not_due_extra_ms_per_batch} | ${latency.not_due_extra_seconds} |`,
		`| PostToolBatch, interval passed | ${latency.max_injections} | ${latency.due_extra_ms_per_injection} | ${latency.due_extra_seconds} |`,
		`| Stop, held once | ${latency.held_stops} | ${latency.held_stop_extra_ms} | ${latency.held_stop_extra_seconds} |`,
		`| Total over ${latency.session_hours} h | | | ${latency.total_extra_seconds} |`,
		"",
	];
}

function fingerprintSection(result: CheckpointBenchmarkResult): string[] {
	const fingerprint = result.fingerprintCost;
	return [
		"## Progress fingerprint cost",
		"",
		`The held-Stop and wait paths compute a progress fingerprint with git (\`HEAD\` and \`git status\` for the project and up to ${fingerprint.max_worktrees} linked worktrees, ${fingerprint.budget_ms} ms budget). Each shape below is a new repository; about 1% of the files are modified in every worktree.`,
		"",
		"| Repository shape | Runs | p50 ms | p95 ms | max ms | Partial (budget reached or git timeout) |",
		"|---|---:|---:|---:|---:|---:|",
		...fingerprint.cases.map(
			(item) =>
				`| ${item.label} | ${item.runs} | ${item.p50_ms} | ${item.p95_ms} | ${item.max_ms} | ${item.partial_runs}/${item.runs} |`,
		),
		"",
	];
}

function scenarioSection(result: CheckpointBenchmarkResult): string[] {
	const model = result.simulation.model;
	const policy = result.simulation.policy;
	return [
		"## Scenario simulation",
		"",
		`Policy (resolved from the fixture settings): interval \`${policy.interval}\`, \`stop_continue: ${policy.stop_continue}\`, \`wake_timer: ${policy.wake_timer}\`, \`max_unproductive: ${policy.max_unproductive}\`, \`max_idle_wakes: ${policy.max_idle_wakes}\`.`,
		`Day scenarios last ${model.session_minutes / 60} h; night scenarios last ${model.night_session_minutes / 60} h. First lead turn ${model.first_turn_minutes} min, wake turn ${model.wake_turn_minutes} min, turn after a held Stop ${model.block_turn_minutes} min, one tool batch per ${model.batch_every_minutes} min.`,
		`Teammate progress changes every ${model.teammate_change_minutes} min. The day scenario event (quiet or pause) is at ${model.event_at_minutes} min.`,
		"",
		"| Scenario | Hours | Injections | Held Stops | Wakes | Wakes after event | Last activation | Wake bound | End |",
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
		...result.simulation.scenarios.map(
			(scenario) => `- \`${scenario.id}\`: ${timeline(scenario)}`,
		),
		"",
		"</details>",
		"",
	];
}

function tokenSection(result: CheckpointBenchmarkResult): string[] {
	const tokens = result.tokenEstimate;
	return [
		"## Token estimate",
		"",
		tokens.framing,
		"",
		`- ${tokens.new_turn_basis}`,
		`- ${tokens.injection_basis}`,
		`- ${tokens.max_gap_basis}`,
		`- One check = ${formatTokens(tokens.per_check_input_tokens)} input and ${formatTokens(tokens.per_check_output_tokens)} output tokens (external median).`,
		"",
		`| Scenario | Hours | Wakes | Held Stops | New-turn input | New-turn output | Injections | Injection input at full price | New turns over ${tokens.max_gap_hours} h | New-turn input over ${tokens.max_gap_hours} h |`,
		"|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
		...tokens.scenarios.map(
			(item) =>
				`| \`${item.id}\` | ${item.session_hours} | ${item.wakes} | ${item.held_stops} | ${formatTokens(item.new_turn_input_tokens)} | ${formatTokens(item.new_turn_output_tokens)} | ${item.injections} | ${formatTokens(item.injection_input_tokens_full_price)} | ${item.new_turns_over_max_gap}${item.stopped_by_itself ? " (stopped)" : " (linear)"} | ${formatTokens(item.new_turn_input_tokens_over_max_gap)} |`,
		),
		"",
		"Hand-typed references:",
		"",
		"| Reference | Checks | Input | Output |",
		"|---|---:|---:|---:|",
		...tokens.manual_references.map(
			(item) =>
				`| ${item.label} | ${item.checks} | ${formatTokens(item.input_tokens)} | ${formatTokens(item.output_tokens)} |`,
		),
		"",
	];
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
	return `| ${scenario.label} | ${scenario.session_minutes / 60} | ${scenario.injections} | ${scenario.stop_blocks} | ${scenario.wakes} | ${scenario.wakes_after_event} | ${last} | ≤ ${scenario.wake_bound.limit} (${scope}; ${scenario.wake_bound.rule}) ${scenario.within_bound ? "pass" : "FAIL"} | ${scenario.end_state} |`;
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
		`- Checks used ${base.per_check.share_of_session_input_pct}% of the session input.`,
		`- ${base.per_check.sample_note}`,
		`- One ordinary user turn in the same session: median about ${formatTokens(base.ordinary_user_turn.input_tokens_p50)} input and ${formatTokens(base.ordinary_user_turn.output_tokens_p50)} output tokens.`,
	].join("\n");
}

export function formatTokens(value: number): string {
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
	if (value >= 1_000) return `${Math.round(value / 100) / 10}k`;
	return String(value);
}
