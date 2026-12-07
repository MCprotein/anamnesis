import { describe, expect, it } from "vitest";
import {
	cumulativeLatency,
	EXTERNAL_MANUAL_CHECKPOINT_BASELINE,
	estimateTokens,
} from "./benchmark_checkpoint_estimates.js";
import {
	CheckpointHookCaseId,
	type HookCostCase,
	HookOutputExpectation,
	HookRole,
} from "./benchmark_checkpoint_hooks.js";
import {
	CheckpointScenarioId,
	type CheckpointScenarioResult,
	type CheckpointSimulationResult,
	DEFAULT_CHECKPOINT_SIMULATION_MODEL,
	WakeBoundScope,
} from "./benchmark_checkpoint_scenarios.js";

function scenario(
	id: CheckpointScenarioId,
	overrides: Partial<CheckpointScenarioResult>,
): CheckpointScenarioResult {
	return {
		id,
		label: id,
		session_minutes: 480,
		event_at_minutes: 60,
		injections: 1,
		stop_blocks: 2,
		stop_blocks_after_event: 0,
		wakes: 3,
		wakes_after_event: 0,
		lead_activations: 6,
		wake_bound: { scope: WakeBoundScope.Session, limit: 24, rule: "" },
		within_bound: true,
		last_activation_minute: 60,
		end_state: "lead stopped; no wait running",
		events: [],
		...overrides,
	};
}

function simulation(
	scenarios: CheckpointScenarioResult[],
): CheckpointSimulationResult {
	return {
		policy: {
			interval: "PT20M",
			stop_continue: true,
			wake_timer: true,
			max_unproductive: 3,
			max_idle_wakes: 6,
		},
		model: { ...DEFAULT_CHECKPOINT_SIMULATION_MODEL },
		assumptions: [],
		scenarios,
	};
}

function hookCase(id: CheckpointHookCaseId, p50: number): HookCostCase {
	return {
		id,
		label: id,
		role: HookRole.Checkpoint,
		hook: "hook",
		expected_cli_launches_per_run: 0,
		expected_output: HookOutputExpectation.Empty,
		runs: 1,
		cli_launches: 0,
		output_mismatches: 0,
		ok: true,
		p50_ms: p50,
		p95_ms: p50,
		mean_ms: p50,
		min_ms: p50,
		max_ms: p50,
		round_p50_ms: [p50],
		round_p50_spread_ms: 0,
	};
}

describe("checkpoint benchmark estimates", () => {
	it("prices new turns and injections apart and projects only unstopped scenarios", () => {
		const estimate = estimateTokens(
			simulation([
				scenario(CheckpointScenarioId.QuietAfterOneHour, {}),
				scenario(CheckpointScenarioId.NightWithProgress, {
					session_minutes: 720,
					wakes: 30,
					stop_blocks: 30,
					end_state: "session ended while a wait ran",
				}),
			]),
		);
		const perCheck = EXTERNAL_MANUAL_CHECKPOINT_BASELINE.per_check;
		const [quiet, night] = estimate.scenarios;
		expect(quiet?.new_turn_input_tokens).toBe(5 * perCheck.input_tokens_p50);
		expect(quiet?.injection_input_tokens_full_price).toBe(
			perCheck.input_tokens_p50,
		);
		expect(quiet?.new_turns_over_max_gap).toBe(5);
		expect(night?.stopped_by_itself).toBe(false);
		expect(night?.new_turns_over_max_gap).toBe(Math.round((60 * 44) / 12));
		expect(estimate.framing).toContain("not savings");
	});

	it("adds the per-batch delay over the assumed tool batches", () => {
		const latency = cumulativeLatency(
			{
				runs: 1,
				rounds: 1,
				warmup_runs: 1,
				cases: [
					hookCase(CheckpointHookCaseId.BatchNoCheckpoint, 30),
					hookCase(CheckpointHookCaseId.BatchNotDue, 40),
					hookCase(CheckpointHookCaseId.BatchDue, 130),
					hookCase(CheckpointHookCaseId.StopNoCheckpoint, 20),
					hookCase(CheckpointHookCaseId.StopBlocks, 170),
				],
			},
			simulation([scenario(CheckpointScenarioId.SteadyProgress, {})]),
		);
		expect(latency.tool_batches).toBe(480);
		expect(latency.not_due_extra_seconds).toBe(4.8);
		expect(latency.due_extra_seconds).toBe(2.4);
		expect(latency.held_stop_extra_seconds).toBe(0.3);
		expect(latency.total_extra_seconds).toBe(7.5);
	});
});
