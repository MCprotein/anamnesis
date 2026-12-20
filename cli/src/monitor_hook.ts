// One-way hook: never request another turn or print the original payload.
import { collectionError, record } from "./core/monitor_events.js";

try {
	let input = "";
	process.stdin.setEncoding("utf8");
	for await (const part of process.stdin) {
		if (input.length <= 2_000_000) input += part;
	}
	if (input.length > 2_000_000) throw new Error();
	record(JSON.parse(input));
} catch {
	try {
		collectionError(process.cwd());
	} catch {
		process.stderr.write("monitor: collection_failed\n");
	}
}
process.stdout.write("{}\n");
