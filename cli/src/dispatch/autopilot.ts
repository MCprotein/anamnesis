import fs from "node:fs";
import { optionalWorkFlag, type ParsedArgs } from "../cli/args.js";
import { linkedWork } from "../commands/checkpoint_night.js";
import { runCheckpoint } from "./checkpoint.js";
export const AUTOPILOT_USAGE =
	"usage: anamnesis autopilot <on [--work ID] [--for PT8H] [--terminal TARGET]|plan --ready ID,... [--approval ID,...] [--waiting ID,...] [--external-approval WORK:ITEM,...] [--external-waiting WORK:ITEM,...]|watch [--terminal TARGET]|off|status|hooks> [--session THREAD_ID] [--project-root PATH]";
export async function runAutopilot(args: ParsedArgs) {
	const [action, ...extra] = args.positional;
	const sub =
		action === "on" || action === "watch" || action === "plan"
			? "night"
			: action === "off"
				? "night-off"
				: action === "status"
					? "night-show"
					: action === "hooks"
						? "night-hooks"
						: undefined;
	if (
		!sub ||
		extra.length ||
		(action !== "plan" &&
			(args.flags.ready !== undefined ||
				args.flags.approval !== undefined ||
				args.flags["external-approval"] !== undefined ||
				args.flags["external-waiting"] !== undefined ||
				args.flags.waiting !== undefined))
	) {
		console.error(AUTOPILOT_USAGE);
		return action === undefined ? 0 : 1;
	}
	const flags = { ...args.flags };
	if (
		action !== "on" &&
		((action !== "watch" && flags.terminal !== undefined) ||
			flags.work !== undefined ||
			flags.for !== undefined)
	) {
		console.error(AUTOPILOT_USAGE);
		return 1;
	}
	try {
		if (action === "plan") {
			const { setNightPlan } = await import("../commands/checkpoint_night.js");
			const labels = setNightPlan(flags);
			if (labels.length) console.log(labels.join("\n"));
			return 0;
		}
		if (action === "watch") {
			const session =
				optionalWorkFlag(flags, "session") ?? process.env.CODEX_THREAD_ID;
			if (!session) throw new Error("provide --session");
			const { readNight, nightPath, nightHealth, accountHome } = await import(
				"../core/night_state.js"
			);
			const file = nightPath(session);
			const requested = optionalWorkFlag(flags, "terminal");
			let state = readNight(file);
			if (
				!state ||
				(!state.terminal && !requested) ||
				(state.terminal &&
					(!state.binding || (requested && requested !== state.terminal))) ||
				state.accountHome !== accountHome() ||
				state.reason ||
				state.until <= Date.now() ||
				state.root !==
					fs.realpathSync(
						optionalWorkFlag(flags, "project-root") ?? process.cwd(),
					) ||
				state.pending ||
				state.expecting !== undefined ||
				nightHealth(file, state).watch
			)
				throw new Error("No unattended active terminal guard");
			const { bindNightTerminal } = await import("../core/night_orca.js");
			const { watchNight, attachNightTerminal } = await import(
				"../commands/checkpoint_night.js"
			);
			const target = bindNightTerminal(
				state.root,
				state.terminal ?? requested!,
			);
			if (!state.terminal)
				state = attachNightTerminal(session, state.id, target);
			await watchNight(session, state, target);
			return 0;
		}
		if (action === "on") {
			const session =
				optionalWorkFlag(flags, "session") ?? process.env.CODEX_THREAD_ID;
			if (!session)
				throw new Error("provide --session with the target Codex thread id");
			flags.work ??= linkedWork(
				fs.realpathSync(
					optionalWorkFlag(flags, "project-root") ?? process.cwd(),
				),
				session,
			);
			flags.for ??= "PT8H";
		}
		return await runCheckpoint({ ...args, positional: [sub], flags });
	} catch (e) {
		console.error(e instanceof Error ? e.message : String(e));
		return 1;
	}
}
