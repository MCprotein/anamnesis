import * as fs from "node:fs";
import { optionalWorkFlag, type ParsedArgs } from "../cli/args.js";
import { writeStdoutFully } from "../cli/stdout.js";
import { workHookClient, workTimestamp } from "../cli/work_input.js";
import {
	formatCheckpointShow,
	pauseCheckpoint,
	resumeCheckpoint,
	showCheckpoint,
	waitCheckpoint,
} from "../commands/checkpoint.js";
import {
	CheckpointStopDecision,
	handleCheckpointPostToolBatch,
	handleCheckpointStop,
} from "../commands/checkpoint_hook.js";
import { checkpointStats } from "../commands/checkpoint_stats.js";

export const CheckpointSubcommand = {
	Show: "show",
	Wait: "wait",
	Pause: "pause",
	Resume: "resume",
	Stats: "stats",
	HookPostToolBatch: "hook-post-tool-batch",
	HookStop: "hook-stop",
} as const;
export type CheckpointSubcommand =
	(typeof CheckpointSubcommand)[keyof typeof CheckpointSubcommand];

const USAGE =
	"usage: anamnesis checkpoint <show [--session <id>] [--json]|wait [--for <ISO duration>] [--session <id>]|pause [--session <id>]|resume [--session <id>]|stats [--session <id>] [--transcript <path>] [--json]>";

export async function runCheckpoint({
	positional,
	flags,
}: ParsedArgs): Promise<number> {
	const sub = positional[0];
	const subcommands = Object.values(CheckpointSubcommand) as string[];
	if (sub === undefined || !subcommands.includes(sub)) {
		console.error(
			sub === undefined
				? USAGE
				: `error: unknown 'checkpoint' subcommand: ${sub}\n${USAGE}`,
		);
		return sub === undefined ? 0 : 1;
	}
	try {
		const projectRoot =
			optionalWorkFlag(flags, "project-root") ?? process.cwd();
		if (sub === CheckpointSubcommand.Show) {
			const result = showCheckpoint(projectRoot, process.env, {
				state_root: optionalWorkFlag(flags, "state-root"),
				session_id: optionalWorkFlag(flags, "session") ?? null,
			});
			await writeStdoutFully(
				flags.json === true
					? `${JSON.stringify(result, null, 2)}\n`
					: `${formatCheckpointShow(result)}\n`,
			);
			return 0;
		}
		if (
			sub === CheckpointSubcommand.Pause ||
			sub === CheckpointSubcommand.Resume
		) {
			const target = {
				project_root: projectRoot,
				state_root: optionalWorkFlag(flags, "state-root"),
				session_id: optionalWorkFlag(flags, "session") ?? null,
			};
			const result =
				sub === CheckpointSubcommand.Pause
					? pauseCheckpoint(target)
					: resumeCheckpoint(target);
			await writeStdoutFully(
				flags.json === true
					? `${JSON.stringify(result, null, 2)}\n`
					: `${result.output}\n`,
			);
			return 0;
		}
		if (sub === CheckpointSubcommand.Stats) {
			const result = checkpointStats({
				project_root: projectRoot,
				state_root: optionalWorkFlag(flags, "state-root"),
				session_id: optionalWorkFlag(flags, "session") ?? null,
				transcript_path: optionalWorkFlag(flags, "transcript") ?? null,
				env: process.env,
				now: new Date().toISOString(),
			});
			await writeStdoutFully(
				flags.json === true
					? `${JSON.stringify(result, null, 2)}\n`
					: `${result.output}\n`,
			);
			return result.ok ? 0 : 1;
		}
		if (sub === CheckpointSubcommand.Wait) {
			const result = await waitCheckpoint({
				project_root: projectRoot,
				state_root: optionalWorkFlag(flags, "state-root"),
				session_id: optionalWorkFlag(flags, "session") ?? null,
				for_duration: optionalWorkFlag(flags, "for") ?? null,
			});
			if (flags.json === true) {
				await writeStdoutFully(`${JSON.stringify(result, null, 2)}\n`);
			} else if (result.output) {
				await writeStdoutFully(`${result.output}\n`);
			}
			return 0;
		}
		let payload: unknown;
		try {
			payload = JSON.parse(
				new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(0)),
			);
		} catch {
			return 0;
		}
		const hookInput = {
			project_root: projectRoot,
			state_root: optionalWorkFlag(flags, "state-root"),
			client: workHookClient(flags),
			payload,
			now: workTimestamp(flags, false),
		};
		if (sub === CheckpointSubcommand.HookPostToolBatch) {
			const result = handleCheckpointPostToolBatch(hookInput);
			if (flags.json === true) {
				await writeStdoutFully(`${JSON.stringify(result, null, 2)}\n`);
			} else if (result.context) {
				await writeStdoutFully(`${result.context}\n`);
			}
			return 0;
		}
		const result = handleCheckpointStop(hookInput);
		if (flags.json === true) {
			await writeStdoutFully(`${JSON.stringify(result, null, 2)}\n`);
		} else if (
			result.decision === CheckpointStopDecision.Block &&
			result.block_reason
		) {
			await writeStdoutFully(`${result.block_reason}\n`);
		}
		return 0;
	} catch (error) {
		console.error(`error: ${(error as Error).message}`);
		return 1;
	}
}
