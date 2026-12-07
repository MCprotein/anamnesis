import {
	CheckpointHookCaseId,
	type HookCostResult,
} from "./benchmark_checkpoint_hooks.js";
import type {
	CheckpointScenarioId,
	CheckpointSimulationResult,
} from "./benchmark_checkpoint_scenarios.js";

export const EXTERNAL_MANUAL_CHECKPOINT_BASELINE = Object.freeze({
	source:
		"External measurement from one private multi-agent session. The raw records are not published.",
	session_hours: 178,
	manual_check_prompts: 180,
	gap_minutes: { p25: 8.7, p50: 20, p75: 20 },
	gaps_over_60_minutes: 3,
	max_gap_hours: 44,
	per_check: {
		sample_note:
			"Per-check cost and share were measured on a subset of 64 checks, not on all 180.",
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

const SESSION_ENDED_WHILE_WAITING = "session ended while a wait ran";

export interface CheckpointTokenScenario {
	id: CheckpointScenarioId;
	session_hours: number;
	wakes: number;
	held_stops: number;
	injections: number;
	new_turn_input_tokens: number;
	new_turn_output_tokens: number;
	injection_input_tokens_full_price: number;
	stopped_by_itself: boolean;
	new_turns_over_max_gap: number;
	new_turn_input_tokens_over_max_gap: number;
}

export interface CheckpointTokenReference {
	label: string;
	checks: number;
	input_tokens: number;
	output_tokens: number;
}

export interface CheckpointTokenEstimate {
	framing: string;
	new_turn_basis: string;
	injection_basis: string;
	max_gap_basis: string;
	per_check_input_tokens: number;
	per_check_output_tokens: number;
	max_gap_hours: number;
	manual_references: CheckpointTokenReference[];
	scenarios: CheckpointTokenScenario[];
}

export function estimateTokens(
	simulation: CheckpointSimulationResult,
): CheckpointTokenEstimate {
	const base = EXTERNAL_MANUAL_CHECKPOINT_BASELINE;
	const perCheck = base.per_check;
	const hours = simulation.model.session_minutes / 60;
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
		framing:
			"These figures are the price of letting the lead continue without a human. They are not savings: with no human, hand-typed checks do not happen at all.",
		new_turn_basis:
			"Rough estimate: a wake or a held Stop starts a new model turn, and each is priced at the median cost of one hand-typed check. A median is not an upper bound, and a held Stop that follows a check in the same turn may cost less; neither was measured.",
		injection_basis:
			"An injection rides on a turn that is already running, so it adds the extra tool calls of the check, not a new turn. The injection column still uses the full median check price, so it is likely too high.",
		max_gap_basis: `Projection to the longest observed gap without hand input (${base.max_gap_hours} h). A scenario that stopped by itself keeps its count; a scenario that was still waking at the end is scaled linearly.`,
		per_check_input_tokens: perCheck.input_tokens_p50,
		per_check_output_tokens: perCheck.output_tokens_p50,
		max_gap_hours: base.max_gap_hours,
		manual_references: [
			reference(
				`Hand-typed checks at the observed rate (180 / 178 h) over ${hours} h`,
				(base.manual_check_prompts / base.session_hours) * hours,
			),
			reference(
				`One hand-typed check per median gap (${base.gap_minutes.p50} min) over ${hours} h`,
				(hours * 60) / base.gap_minutes.p50,
			),
			reference(
				`Hand-typed checks during the longest gap (${base.max_gap_hours} h, nobody present)`,
				0,
			),
		],
		scenarios: simulation.scenarios.map((scenario) => {
			const newTurns = scenario.wakes + scenario.stop_blocks;
			const sessionHours = scenario.session_minutes / 60;
			const stopped = scenario.end_state !== SESSION_ENDED_WHILE_WAITING;
			const overGap = stopped
				? newTurns
				: Math.round((newTurns * base.max_gap_hours) / sessionHours);
			return {
				id: scenario.id,
				session_hours: sessionHours,
				wakes: scenario.wakes,
				held_stops: scenario.stop_blocks,
				injections: scenario.injections,
				new_turn_input_tokens: newTurns * perCheck.input_tokens_p50,
				new_turn_output_tokens: newTurns * perCheck.output_tokens_p50,
				injection_input_tokens_full_price:
					scenario.injections * perCheck.input_tokens_p50,
				stopped_by_itself: stopped,
				new_turns_over_max_gap: overGap,
				new_turn_input_tokens_over_max_gap: overGap * perCheck.input_tokens_p50,
			};
		}),
	};
}

export interface CumulativeLatency {
	assumption: string;
	session_hours: number;
	tool_batches: number;
	not_due_extra_ms_per_batch: number;
	not_due_extra_seconds: number;
	due_extra_ms_per_injection: number;
	max_injections: number;
	due_extra_seconds: number;
	held_stop_extra_ms: number;
	held_stops: number;
	held_stop_extra_seconds: number;
	total_extra_seconds: number;
}

export const ASSUMED_TOOL_BATCHES_PER_HOUR = 60;

export function cumulativeLatency(
	hookCost: HookCostResult,
	simulation: CheckpointSimulationResult,
): CumulativeLatency {
	const p50 = (id: CheckpointHookCaseId): number =>
		hookCost.cases.find((item) => item.id === id)?.p50_ms ?? 0;
	const hours = simulation.model.session_minutes / 60;
	const batches = ASSUMED_TOOL_BATCHES_PER_HOUR * hours;
	const notDue = Math.max(
		0,
		p50(CheckpointHookCaseId.BatchNotDue) -
			p50(CheckpointHookCaseId.BatchNoCheckpoint),
	);
	const due = Math.max(
		0,
		p50(CheckpointHookCaseId.BatchDue) -
			p50(CheckpointHookCaseId.BatchNoCheckpoint),
	);
	const held = Math.max(
		0,
		p50(CheckpointHookCaseId.StopBlocks) -
			p50(CheckpointHookCaseId.StopNoCheckpoint),
	);
	const injections = Math.floor(
		simulation.model.session_minutes / simulation.model.interval_minutes,
	);
	const heldStops = Math.max(
		0,
		...simulation.scenarios
			.filter(
				(item) => item.session_minutes === simulation.model.session_minutes,
			)
			.map((item) => item.stop_blocks),
	);
	const seconds = (ms: number): number => Math.round(ms / 100) / 10;
	const notDueBatches = Math.max(0, batches - injections);
	return {
		assumption: `${ASSUMED_TOOL_BATCHES_PER_HOUR} tool batches per hour for ${hours} h (one per minute, a busy lead). One injection per interval is an upper bound; the simulation injected once. The held-Stop count is the largest of the ${hours}-hour scenarios. Extra time is the p50 difference from the same hook without a checkpoint setting, measured in a one-commit repository; a large repository adds the fingerprint time (see below) to every held Stop and wake.`,
		session_hours: hours,
		tool_batches: notDueBatches,
		not_due_extra_ms_per_batch: round(notDue),
		not_due_extra_seconds: seconds(notDue * notDueBatches),
		due_extra_ms_per_injection: round(due),
		max_injections: injections,
		due_extra_seconds: seconds(due * injections),
		held_stop_extra_ms: round(held),
		held_stops: heldStops,
		held_stop_extra_seconds: seconds(held * heldStops),
		total_extra_seconds: seconds(
			notDue * notDueBatches + due * injections + held * heldStops,
		),
	};
}

function round(value: number): number {
	return Math.round(value * 10) / 10;
}
