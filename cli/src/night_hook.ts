// Fast path for ordinary sessions: no CLI initialization, git, ledger or network.
import fs from "node:fs";
import { nightPath } from "./core/night_state.js";

try {
	const event = JSON.parse(fs.readFileSync(0, "utf8"));
	if (
		typeof event.session_id === "string" &&
		fs.existsSync(nightPath(event.session_id))
	) {
		const { runNightHook } = await import("./commands/checkpoint_night.js");
		const result = await runNightHook(event);
		if (result) console.log(JSON.stringify(result));
	}
} catch {
	// A broken or locked opt-in record must never trap the user in a turn.
}
