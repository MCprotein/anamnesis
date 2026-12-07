import {
	type CheckpointGlobalInput,
	GlobalHookScriptState,
	inspectCheckpointGlobal,
} from "./checkpoint_global.js";
import type { DoctorIssue } from "./doctor.js";

export const CheckpointGlobalDoctorCode = {
	Installed: "checkpoint-global-hooks",
	Stale: "checkpoint-global-hooks-stale",
	SettingsInvalid: "checkpoint-global-settings-invalid",
} as const;
export type CheckpointGlobalDoctorCode =
	(typeof CheckpointGlobalDoctorCode)[keyof typeof CheckpointGlobalDoctorCode];

const INSTALL_COMMAND =
	"anamnesis checkpoint install --global --allow-exec-adapters";

export function checkpointGlobalDoctorIssues(
	input: CheckpointGlobalInput = {},
): DoctorIssue[] {
	let status: ReturnType<typeof inspectCheckpointGlobal>;
	try {
		status = inspectCheckpointGlobal(input);
	} catch {
		return [];
	}
	const issues: DoctorIssue[] = status.targets
		.filter((target) => target.error !== null)
		.map((target) => ({
			severity: "warning",
			code: CheckpointGlobalDoctorCode.SettingsInvalid,
			message: target.error ?? "",
			target: target.settings_path,
		}));
	const registered = status.targets.filter(
		(target) => target.events.length > 0,
	);
	if (
		status.script_state === GlobalHookScriptState.Missing &&
		registered.length === 0
	) {
		return issues;
	}
	if (status.script_state !== GlobalHookScriptState.Current) {
		const detail =
			status.script_state === GlobalHookScriptState.Missing
				? "settings.json registers the global checkpoint hooks, but the script is missing"
				: status.script_state === GlobalHookScriptState.Modified
					? "the global checkpoint hook script was changed after install"
					: `the global checkpoint hook script is ${status.installed_version ?? "of an unknown version"}; this CLI is ${status.expected_version}`;
		issues.push({
			severity: "warning",
			code: CheckpointGlobalDoctorCode.Stale,
			message: detail,
			target: status.script_path,
			repair: INSTALL_COMMAND,
		});
		return issues;
	}
	issues.push({
		severity: "info",
		code: CheckpointGlobalDoctorCode.Installed,
		message:
			registered.length > 0
				? `global checkpoint hooks ${status.expected_version} are registered in ${registered.map((target) => target.settings_path).join(", ")}`
				: "the global checkpoint hook script is present, but no settings.json registers it",
		target: status.script_path,
		...(registered.length > 0 ? {} : { repair: INSTALL_COMMAND }),
	});
	return issues;
}
