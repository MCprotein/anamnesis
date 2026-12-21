import { fork } from "node:child_process";
import type { NightTarget } from "./night_orca.js";
import { restartAllowed } from "./night_delivery.js";
import {
	changeNight,
	nightPath,
	readNight,
	type Night,
} from "./night_state.js";

type WatchInput = { session: string; initial: Night; target: NightTarget };

function runWorker(input: WatchInput): Promise<boolean> {
	return new Promise((resolve, reject) => {
		const worker = fork(new URL("./night_worker.js", import.meta.url), [], {
			stdio: ["ignore", "inherit", "inherit", "ipc"],
		});
		let stopping = false;
		function stop() {
			stopping = true;
			worker.kill("SIGTERM");
		}
		process.once("SIGTERM", stop);
		process.once("SIGINT", stop);
		worker.once("error", reject);
		worker.once("close", (code, signal) => {
			process.off("SIGTERM", stop);
			process.off("SIGINT", stop);
			resolve(
				stopping || code === 0 || signal === "SIGTERM" || signal === "SIGINT",
			);
		});
		worker.send(input);
	});
}

// Only the supervisor's own child's confirmed exit is a recovery signal.
// A missing heartbeat never warrants a restart or a model call.
export async function supervise(input: WatchInput, run = runWorker) {
	const file = nightPath(input.session);
	let restarted: number | undefined;
	while (!(await run(input))) {
		const now = Date.now(),
			current = readNight(file);
		if (!restartAllowed(input.initial, current, now, restarted)) {
			if (
				current &&
				current.id === input.initial.id &&
				!current.reason &&
				current.until > now
			) {
				changeNight(file, (s) => {
					if (!s) throw new Error("missing guard");
					if (s.id === input.initial.id && !s.reason)
						s.reason =
							s.expecting !== undefined
								? "delivery_unconfirmed"
								: "recovery_limit";
					return [s, null];
				});
			}
			throw new Error(
				"Watch stopped; verify the guard and delivery state before restarting",
			);
		}
		restarted = now;
		console.error("Watch exited unexpectedly; restarting observation once");
	}
}
