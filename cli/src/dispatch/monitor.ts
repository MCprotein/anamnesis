import fs from "node:fs";
import path from "node:path";
import { emitKeypressEvents, type Key } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ParsedArgs } from "../cli/args.js";
import { plain, type Snapshot, snapshot } from "../commands/monitor.js";
import { initial, navigate, render } from "../report/monitor_view.js";

export { fit } from "../report/monitor_view.js";
export function hookConfig() {
	const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
	const command =
		quote(process.execPath) +
		" " +
		quote(fileURLToPath(new URL("../monitor_hook.js", import.meta.url)));
	return {
		hooks: Object.fromEntries(
			["SubagentStart", "SubagentStop", "PreToolUse", "PostToolUse"].map(
				(name) => [
					name,
					[
						{
							...(name.endsWith("ToolUse") ? { matcher: "Bash" } : {}),
							hooks: [{ type: "command", command, timeout: 3 }],
						},
					],
				],
			),
		),
	};
}
export async function runMonitor({ flags }: ParsedArgs) {
	if (flags["codex-hooks"]) {
		console.log(JSON.stringify(hookConfig(), null, 2));
		return 0;
	}
	const root = fs.realpathSync(String(flags["project-root"] ?? process.cwd()));
	const cache = new Map();
	const input = process.stdin,
		out = process.stdout;
	if (flags.once || !input.isTTY || !out.isTTY) {
		console.log(plain(await snapshot(root, cache)));
		return 0;
	}
	const view = initial();
	let closed = false,
		busy = false,
		pending = false;
	let data: Snapshot | undefined,
		time = "불러오는 중…";
	function draw() {
		if (closed) return;
		const rows = data
			? render(data, view, path.basename(root), out.columns, out.rows, time)
			: [time];
		out.write("\x1b[H" + rows.map((s) => s + "\x1b[K").join("\r\n") + "\x1b[J");
	}
	async function update() {
		if (busy) {
			pending = true;
			return;
		}
		busy = true;
		try {
			data = await snapshot(root, cache);
			time = new Date().toTimeString().slice(0, 8);
		} catch {
			time = "갱신 실패";
		}
		busy = false;
		draw();
		if (pending && !closed) {
			pending = false;
			void update();
		}
	}
	return new Promise<number>((resolve) => {
		const timer = setInterval(() => void update(), 5000);
		function finish() {
			if (closed) return;
			closed = true;
			clearInterval(timer);
			input.setRawMode(false);
			input.pause();
			input.off("keypress", key);
			out.off("resize", draw);
			for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"])
				process.off(sig, finish);
			out.write("\x1b[0m\x1b[?25h\x1b[?1049l");
			resolve(0);
		}
		function key(_: string, k: Key) {
			const name = k.name ?? "";
			if (name === "q" || (k.ctrl && name === "c")) return finish();
			if (name === "r") {
				cache.clear();
				void update();
			}
			if (data)
				navigate(
					view,
					data,
					/^[0-3]$/.test(k.sequence ?? "") ? k.sequence! : name,
					out.rows,
				);
			draw();
		}
		emitKeypressEvents(input);
		input.setRawMode(true);
		input.on("keypress", key);
		out.on("resize", draw);
		for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"])
			process.once(sig, finish);
		out.write("\x1b[?1049h\x1b[?25l");
		draw();
		void update();
	});
}
