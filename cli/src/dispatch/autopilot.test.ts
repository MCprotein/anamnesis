import { afterEach, expect, it, vi } from "vitest";
import { parseArgs } from "../cli/args.js";
import { validateCommandFlags } from "../cli/flag_spec.js";
import { setNightPlan } from "../commands/checkpoint_night.js";
import { runAutopilot } from "./autopilot.js";

vi.mock("../commands/checkpoint_night.js", () => ({
	setNightPlan: vi.fn(() => []),
}));
afterEach(() => {
	vi.clearAllMocks();
	vi.restoreAllMocks();
});

it("accepts the plan flags through the CLI parser and routes them only to plan", async () => {
	const args = parseArgs([
		"node",
		"anamnesis",
		"autopilot",
		"plan",
		"--ready",
		"r1,r2",
		"--approval",
		"r3",
		"--waiting",
		"r4,r5",
		"--external-approval",
		"other:r1",
		"--external-waiting",
		"other:r2",
		"--session",
		"thread",
		"--project-root",
		".",
	]);
	expect(validateCommandFlags("autopilot", args.flags, "plan")).toEqual([]);
	expect(await runAutopilot(args)).toBe(0);
	expect(setNightPlan).toHaveBeenCalledWith({
		ready: "r1,r2",
		approval: "r3",
		waiting: "r4,r5",
		"external-approval": "other:r1",
		"external-waiting": "other:r2",
		session: "thread",
		"project-root": ".",
	});
	vi.spyOn(console, "error").mockImplementation(() => {});
	expect(await runAutopilot({ ...args, positional: ["on"] })).toBe(1);
	expect(
		await runAutopilot({
			...args,
			flags: { ...args.flags, terminal: "unknown" },
		}),
	).toBe(1);
	expect(setNightPlan).toHaveBeenCalledTimes(1);
});
