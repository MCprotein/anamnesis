import fs from "node:fs";
import { isWorkCommand, nightPath } from "./core/night_state.js";

try {
	const event = JSON.parse(fs.readFileSync(0, "utf8"));
	if (
		typeof event.session_id === "string" &&
		!event.agent_id &&
		!event.agent_type
	) {
		const file = nightPath(event.session_id);
		if (event.hook_event_name === "PostToolUse") {
			if (
				isWorkCommand(event.tool_input) &&
				!fs.existsSync(file) &&
				!fs.existsSync(file + ".off")
			) {
				const { runNightHook } = await import("./commands/checkpoint_night.js");
				await runNightHook(event);
			}
			const { speedHook } = await import("./core/checkpoint_speed.js");
			const { observeTool } = await import("./core/efficiency.js");
			observeTool(event);
			const result = await speedHook(event);
			if (result) console.log(JSON.stringify(result));
		} else if (event.hook_event_name === "Interrupt" || fs.existsSync(file)) {
			const { runNightHook } = await import("./commands/checkpoint_night.js");
			const result = await runNightHook(event);
			if (result) console.log(JSON.stringify(result));
		}
	}
} catch {
	// A broken or locked guard must never trap the user in a turn.
}
