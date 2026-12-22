import fs from "node:fs";
import path from "node:path";
import { emitKeypressEvents, type Key } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type { ParsedArgs } from "../cli/args.js";
import { plain, type Snapshot, snapshot } from "../commands/monitor.js";
import { claudeConfigDir } from "../core/checkpoint_transcript_locate.js";
import { claudeUsage } from "../core/claude_usage.js";
import { codexUsage } from "../core/codex_usage.js";
import { folder } from "../core/monitor_events.js";
import {
	blinks,
	click,
	initial,
	navigate,
	phase,
	render,
} from "../report/monitor_view.js";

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
// Split SGR reports before readline turns their numeric coordinates into shortcuts.
export function terminalInput(
	keys: (s: string) => void,
	mouse: (button: number, x: number, y: number) => void,
) {
	let pending = "",
		timer: NodeJS.Timeout | undefined;
	function flush() {
		const value = pending;
		pending = "";
		if (value === "\x1b" || value === "\x1b[") keys(value);
	}
	return {
		stop() {
			clearTimeout(timer);
		},
		feed(chunk: Buffer) {
			clearTimeout(timer);
			const text = pending + chunk.toString("utf8");
			pending = "";
			let pos = 0;
			for (const m of text.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)) {
				if (m.index > pos) keys(text.slice(pos, m.index));
				if (m[4] === "M") mouse(Number(m[1]), Number(m[2]), Number(m[3]));
				pos = m.index + m[0].length;
			}
			const rest = text.slice(pos);
			pending = rest.match(/\x1b(?:\[(?:<[0-9;]*)?)?$/)?.[0] ?? "";
			if (rest.length > pending.length)
				keys(rest.slice(0, rest.length - pending.length));
			if (pending) timer = setTimeout(flush, pending.length <= 2 ? 45 : 500);
		},
	};
}
// A plain report reads once, so it cannot continue a cut read later.
const onceBytes = 4 * 1024 ** 3;
// Three missed updates. After that a blink would show work that nobody checked.
const lateAfter = 15000;
export async function runMonitor({ flags }: ParsedArgs) {
	if (flags["codex-hooks"]) {
		console.log(JSON.stringify(hookConfig(), null, 2));
		return 0;
	}
	const root = fs.realpathSync(String(flags["project-root"] ?? process.cwd()));
	const cache = new Map();
	const usage = flags["codex-usage"] === true ? codexUsage() : undefined;
	const input = process.stdin,
		out = process.stdout;
	const once = !!flags.once || !input.isTTY || !out.isTTY;
	const claude =
		flags["no-claude-usage"] !== true &&
		fs.existsSync(path.join(claudeConfigDir(process.env), "projects"))
			? claudeUsage(undefined, once ? onceBytes : undefined, !once)
			: undefined;
	if (once) {
		console.log(plain(await snapshot(root, cache, usage, undefined, claude)));
		return 0;
	}
	const view = initial();
	let closed = false,
		busy = false,
		pending = false;
	let data: Snapshot | undefined,
		time = "불러오는 중…",
		updated = 0,
		drawn: string[] = [],
		size = "",
		state: "lit" | "dim" | "late" = "lit";
	const late = () =>
		Date.now() - updated > lateAfter || data?.claude?.available === false;
	const screen = () => out.columns + "x" + out.rows;
	function draw() {
		if (closed) return;
		if (late()) state = "late";
		else if (state === "late") state = "lit";
		drawn = data
			? render(data, view, path.basename(root), out.columns, out.rows, time)
			: [time];
		size = screen();
		out.write(
			"\x1b[H" +
				drawn.map((s) => phase(s, state) + "\x1b[K").join("\r\n") +
				"\x1b[J",
		);
	}
	// Write only the rows with a running dot. A resize draws all rows itself.
	function blink() {
		if (closed || out.writableNeedDrain || size !== screen()) return;
		const next = late() ? "late" : state === "lit" ? "dim" : "lit";
		if (next === state) return;
		state = next;
		const text = drawn
			.map((s, i) =>
				blinks(s) ? `\x1b[${i + 1};1H` + phase(s, state) + "\x1b[K" : "",
			)
			.join("");
		if (text) out.write(text);
	}
	const watched = new Set<string>();
	const changed = () => {
		if (!closed) void update();
	};
	function watchRoots(paths: string[]) {
		if (closed) return;
		const dirs = new Set(paths.map(folder));
		for (const dir of watched)
			if (!dirs.has(dir)) {
				fs.unwatchFile(dir, changed);
				watched.delete(dir);
			}
		for (const dir of dirs)
			if (!watched.has(dir)) {
				fs.watchFile(dir, { interval: 500 }, changed);
				watched.add(dir);
			}
	}
	async function update() {
		if (busy) {
			pending = true;
			return;
		}
		busy = true;
		try {
			data = await snapshot(root, cache, usage, watchRoots, claude);
			time = new Date().toTimeString().slice(0, 8);
			updated = Date.now();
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
		const blinking = setInterval(blink, 500);
		function finish() {
			watchRoots([]);
			if (closed) return;
			closed = true;
			clearInterval(timer);
			clearInterval(blinking);
			input.setRawMode(false);
			input.pause();
			input.off("data", parser.feed);
			parser.stop();
			keys.off("keypress", key);
			keys.destroy();
			out.off("resize", draw);
			for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"])
				process.off(sig, finish);
			out.write("\x1b[?1006l\x1b[?1000l\x1b[0m\x1b[?25h\x1b[?1049l");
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
					["[", "]", "1", "2", "3"].includes(k.sequence ?? "")
						? k.sequence!
						: name,
					out.rows,
				);
			draw();
		}
		const keys = new PassThrough();
		const parser = terminalInput(
			(s) => {
				if (!closed) keys.write(s);
			},
			(button, x, y) => {
				if (!data || closed) return;
				if (button === 0) click(view, data, x, y, out.rows);
				else if (button === 64 || button === 65)
					navigate(
						view,
						data,
						view.page === 1
							? button === 64
								? "wheelup"
								: "wheeldown"
							: button === 64
								? "up"
								: "down",
						out.rows,
					);
				else return;
				draw();
			},
		);
		emitKeypressEvents(keys);
		input.setRawMode(true);
		keys.on("keypress", key);
		input.on("data", parser.feed);
		out.on("resize", draw);
		for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"])
			process.once(sig, finish);
		out.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h");
		draw();
		void update();
	});
}
