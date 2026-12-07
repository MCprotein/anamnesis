import { CheckpointHookCaseId } from "./benchmark_checkpoint_hooks.js";
import { CheckpointScenarioId } from "./benchmark_checkpoint_scenarios.js";

// comment: README tables and the SVG charts share these names; measured JSON keeps its own labels so old results stay readable.
export const HOOK_CASE_DISPLAY_LABEL: Readonly<Record<CheckpointHookCaseId, string>> =
	{
		[CheckpointHookCaseId.NodeFloor]: "Empty Node process (floor)",
		[CheckpointHookCaseId.BriefingFastPath]:
			"Work briefing, Work off (reference)",
		[CheckpointHookCaseId.BriefingCli]: "Work briefing, CLI launched (reference)",
		[CheckpointHookCaseId.BatchNoCheckpoint]:
			"PostToolBatch, no checkpoint setting",
		[CheckpointHookCaseId.BatchNotDue]: "PostToolBatch, on, before the interval",
		[CheckpointHookCaseId.BatchDue]: "PostToolBatch, interval passed (injects)",
		[CheckpointHookCaseId.StopNoCheckpoint]: "Stop, no checkpoint setting",
		[CheckpointHookCaseId.StopContinueOff]: "Stop, on, `stop_continue: false`",
		[CheckpointHookCaseId.StopQuestion]:
			"Stop, on, last paragraph asks a question",
		[CheckpointHookCaseId.StopBlocks]: "Stop, held once",
	};

export const SCENARIO_DISPLAY_LABEL: Readonly<
	Record<CheckpointScenarioId, string>
> = {
	[CheckpointScenarioId.SteadyProgress]: "8 h, teammates keep changing",
	[CheckpointScenarioId.QuietAfterOneHour]: "8 h, teammates quiet after 1 h",
	[CheckpointScenarioId.SlowGit]: "8 h, git always slow (partial fingerprint)",
	[CheckpointScenarioId.PausedAfterOneHour]: "8 h, `checkpoint pause` at 1 h",
	[CheckpointScenarioId.LeadAsksQuestion]: "8 h, lead ends with a question",
	[CheckpointScenarioId.NightWithProgress]:
		"12 h night, teammates keep changing",
	[CheckpointScenarioId.NightQuiet]: "12 h night, teammates quiet",
};

export function hookCaseDisplayLabel(item: {
	id: string;
	label: string;
}): string {
	return displayLabel(HOOK_CASE_DISPLAY_LABEL, item);
}

export function scenarioDisplayLabel(item: {
	id: string;
	label: string;
}): string {
	return displayLabel(SCENARIO_DISPLAY_LABEL, item);
}

function displayLabel(
	labels: Readonly<Record<string, string>>,
	item: { id: string; label: string },
): string {
	return Object.hasOwn(labels, item.id) ? (labels[item.id] as string) : item.label;
}
