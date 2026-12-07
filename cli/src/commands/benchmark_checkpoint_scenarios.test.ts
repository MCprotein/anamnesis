import { describe, expect, it } from "vitest";
import {
	CheckpointScenarioId,
	runCheckpointSimulation,
	SimEventKind,
} from "./benchmark_checkpoint_scenarios.js";

describe("checkpoint scenario simulation", () => {
	it("stops waking when progress stops, git is partial, the user pauses, or the lead asks", async () => {
		const result = await runCheckpointSimulation();
		const byId = new Map(result.scenarios.map((item) => [item.id, item]));
		const steady = byId.get(CheckpointScenarioId.SteadyProgress);
		const quiet = byId.get(CheckpointScenarioId.QuietAfterOneHour);
		const partial = byId.get(CheckpointScenarioId.SlowGit);
		const paused = byId.get(CheckpointScenarioId.PausedAfterOneHour);
		const asks = byId.get(CheckpointScenarioId.LeadAsksQuestion);

		expect(result.scenarios.every((item) => item.within_bound)).toBe(true);
		expect(steady?.wakes).toBeGreaterThan(result.policy.max_idle_wakes);
		expect(quiet?.wakes_after_event).toBe(result.policy.max_idle_wakes + 1);
		expect(quiet?.events.at(-2)?.detail).toBe("woke_idle_paused");
		expect(partial?.wakes).toBe(result.policy.max_idle_wakes);
		expect(paused?.wakes_after_event).toBe(0);
		expect(paused?.events.at(-1)?.kind).toBe(SimEventKind.WokeSilent);
		expect(asks?.wakes).toBe(0);
		expect(asks?.stop_blocks).toBe(0);
		const nightBusy = byId.get(CheckpointScenarioId.NightWithProgress);
		const nightQuiet = byId.get(CheckpointScenarioId.NightQuiet);
		expect(nightBusy?.session_minutes).toBe(12 * 60);
		expect(nightBusy?.wakes).toBeGreaterThan(steady?.wakes ?? 0);
		expect(nightQuiet?.wakes_after_event).toBeLessThanOrEqual(
			result.policy.max_idle_wakes + 1,
		);
		expect(nightQuiet?.end_state).toBe("lead stopped; no wait running");
		expect(nightQuiet?.last_activation_minute).toBeLessThan(4 * 60);
	});
});
