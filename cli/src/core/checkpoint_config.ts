import { z } from "zod";
import { parseIsoDurationMilliseconds } from "./work_reconciliation.js";
import { supportedIsoDuration } from "./work_policy.js";

export const CHECKPOINT_PROMPT_MAX_CHARACTERS = 4_000;
export const CHECKPOINT_MIN_INTERVAL_MS = 60_000;
export const CHECKPOINT_MAX_UNPRODUCTIVE = 100;
export const CHECKPOINT_MAX_IDLE_WAKES = 1_000;

export const CheckpointField = {
	Enabled: "enabled",
	Interval: "interval",
	Prompt: "prompt",
	StopContinue: "stop_continue",
	WakeTimer: "wake_timer",
	MaxUnproductive: "max_unproductive",
	MaxIdleWakes: "max_idle_wakes",
} as const;
export type CheckpointField =
	(typeof CheckpointField)[keyof typeof CheckpointField];
export const CHECKPOINT_FIELDS: readonly CheckpointField[] =
	Object.values(CheckpointField);

export const checkpointIntervalSchema = supportedIsoDuration.refine(
	(value) => {
		try {
			return parseIsoDurationMilliseconds(value) >= CHECKPOINT_MIN_INTERVAL_MS;
		} catch {
			return false;
		}
	},
	"interval must be an ISO duration of at least PT1M",
);

export const checkpointConfigSchema = z
	.object({
		enabled: z.boolean().optional(),
		interval: checkpointIntervalSchema.optional(),
		prompt: z
			.string()
			.max(CHECKPOINT_PROMPT_MAX_CHARACTERS)
			.refine(
				(value) => value.trim().length > 0,
				"prompt must contain non-whitespace text",
			)
			.optional(),
		stop_continue: z.boolean().optional(),
		wake_timer: z.boolean().optional(),
		max_unproductive: z
			.number()
			.int()
			.positive()
			.max(CHECKPOINT_MAX_UNPRODUCTIVE)
			.optional(),
		max_idle_wakes: z
			.number()
			.int()
			.positive()
			.max(CHECKPOINT_MAX_IDLE_WAKES)
			.optional(),
	})
	.strict();

export type CheckpointConfig = z.infer<typeof checkpointConfigSchema>;

export interface CheckpointPolicy {
	enabled: boolean;
	interval: string;
	prompt: string;
	stop_continue: boolean;
	wake_timer: boolean;
	max_unproductive: number;
	max_idle_wakes: number;
}

export const DEFAULT_CHECKPOINT_PROMPT = [
	"1. Re-check the instructions you are following, fix any drift now, and report each drift and fix.",
	"2. Re-check the work status and the remaining tasks, report them to the user item by item, and run the next action now.",
].join("\n");

export const PRODUCT_CHECKPOINT_POLICY: Readonly<CheckpointPolicy> =
	Object.freeze({
		enabled: false,
		interval: "PT20M",
		prompt: DEFAULT_CHECKPOINT_PROMPT,
		stop_continue: false,
		wake_timer: true,
		max_unproductive: 3,
		max_idle_wakes: 6,
	});

export function checkpointIntervalMs(policy: CheckpointPolicy): number {
	return parseIsoDurationMilliseconds(policy.interval);
}
