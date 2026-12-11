import { describe, expect, it } from "vitest";
import {
	CheckpointScenarioId,
	DEFAULT_CHECKPOINT_SIMULATION_MODEL,
	runCheckpointSimulation,
	SimEventKind,
} from "./benchmark_checkpoint_scenarios.js";

const SMALL_MODEL = {
	...DEFAULT_CHECKPOINT_SIMULATION_MODEL,
	session_minutes: 5 * 60,
	night_session_minutes: 6 * 60,
	batch_every_minutes: 5,
	wake_turn_minutes: 5,
	block_turn_minutes: 5,
};

describe("checkpoint scenario simulation", () => {
	it("stops waking when progress stops, git is partial, the user pauses, or the lead asks", async () => {
		const result = await runCheckpointSimulation(SMALL_MODEL);
		const byId = new Map(result.scenarios.map((item) => [item.id, item]));
		const steady = byId.get(CheckpointScenarioId.SteadyProgress);
		const quiet = byId.get(CheckpointScenarioId.QuietAfterOneHour);
		const partial = byId.get(CheckpointScenarioId.SlowGit);
		const paused = byId.get(CheckpointScenarioId.PausedAfterOneHour);
		const asks = byId.get(CheckpointScenarioId.LeadAsksQuestion);
		const nightBusy = byId.get(CheckpointScenarioId.NightWithProgress);
		const nightQuiet = byId.get(CheckpointScenarioId.NightQuiet);

		expect(result.scenarios.every((item) => item.within_bound)).toBe(true);
		expect(steady?.wakes).toBeGreaterThan(result.policy.max_idle_wakes);
		expect(steady?.end_state).toBe("session ended while a wait ran");
		expect(steady?.stop_blocks).toBe(1);
		expect(nightBusy?.stop_blocks).toBe(1);
		expect(quiet?.wakes_after_event).toBe(result.policy.max_idle_wakes + 1);
		expect(eventsAfterIdlePause(quiet?.events ?? [])).toEqual([
			SimEventKind.Injected,
			SimEventKind.StopAllowed,
		]);
		expect(partial?.wakes).toBe(result.policy.max_idle_wakes);
		expect(paused?.wakes_after_event).toBe(0);
		expect(
			paused?.events.some((event) => event.kind === SimEventKind.Paused),
		).toBe(true);
		expect(paused?.stop_blocks_after_event).toBe(0);
		expect(asks?.wakes).toBe(0);
		expect(asks?.stop_blocks).toBe(0);
		expect(nightBusy?.session_minutes).toBe(6 * 60);
		expect(nightBusy?.wakes).toBeGreaterThan(steady?.wakes ?? 0);
		expect(nightQuiet?.wakes_after_event).toBe(result.policy.max_idle_wakes);
		expect(nightQuiet?.end_state).toBe("lead stopped; no wait running");
		expect(eventsAfterIdlePause(nightQuiet?.events ?? [])).toEqual([
			SimEventKind.Injected,
			SimEventKind.StopAllowed,
		]);
	});
});

function eventsAfterIdlePause(
	events: readonly { kind: SimEventKind; detail: string }[],
): SimEventKind[] | null {
	const at = events.findIndex((event) => event.detail === "woke_idle_paused");
	if (at === -1) return null;
	return events.slice(at + 1).map((event) => event.kind);
}
