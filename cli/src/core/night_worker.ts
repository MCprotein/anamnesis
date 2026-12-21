import { watchLoop } from "../commands/checkpoint_night.js";
import { bindNightTerminal, type NightTarget } from "./night_orca.js";
import type { Night } from "./night_state.js";
import { isDeepStrictEqual } from "node:util";

if (process.send) {
	process.once("disconnect", () => process.exit(0));
	process.once(
		"message",
		async ({
			session,
			initial,
			target,
		}: {
			session: string;
			initial: Night;
			target: NightTarget;
		}) => {
			try {
				if (
					!isDeepStrictEqual(
						bindNightTerminal(initial.root, target.handle),
						target,
					)
				)
					throw new Error("Watch binding changed");
				await watchLoop(session, initial, target);
			} catch (error) {
				console.error(error instanceof Error ? error.message : "Watch failed");
				process.exitCode = 1;
			} finally {
				process.removeAllListeners("disconnect");
				process.disconnect();
			}
		},
	);
}
