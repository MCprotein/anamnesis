import fs from "node:fs";
import path from "node:path";
import { emitKeypressEvents, type Key } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ParsedArgs } from "../cli/args.js";
import { clean, snapshot } from "../commands/monitor.js";
export function fit(text: string, width: number) {
	let out = "";
	for (const ch of text) {
		width -= ch.codePointAt(0)! >= 0x2e80 ? 2 : 1;
		if (width < 0) break;
		out += ch;
	}
	return out;
}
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
		console.log((await snapshot(root, false, false, cache)).flat().join("\n"));
		return 0;
	}
	let page = 0,
		offset = 0,
		expanded = false,
		goals = false,
		closed = false,
		busy = false,
		pending = false;
	let sections = [["Work", "불러오는 중…"], ["Agents"], ["Shell"]];
	function draw() {
		if (closed) return;
		const h = Math.max(1, out.rows - 3),
			w = out.columns - 1;
		const rows = page
			? sections[page - 1]!.slice(1)
			: [...sections[1]!, ...sections[2]!, ...sections[0]!];
		offset = Math.min(Math.max(0, offset), Math.max(0, rows.length - h));
		const header =
			" ANAMNESIS · " +
			clean(path.basename(root)) +
			" · " +
			["All", "Work", "Agents", "Shell"][page] +
			" " +
			(offset + 1) +
			"/" +
			rows.length;
		const body = rows
			.slice(offset, offset + h)
			.map((s) => fit(s, w))
			.join("\r\n");
		out.write(
			"\x1b[H\x1b[2J\x1b[1;36m" +
				fit(header, w) +
				"\x1b[0m\r\n" +
				body +
				"\x1b[" +
				Math.max(1, out.rows - 1) +
				";1H\x1b[7m" +
				fit(" 0 All  1 Work  2 Agents  3 Shell  j/k ↕", w) +
				"\x1b[0m\r\n" +
				fit(" e 상세  g 목표  r 갱신  q 종료", w),
		);
	}
	async function update() {
		if (busy) {
			pending = true;
			return;
		}
		busy = true;
		try {
			sections = await snapshot(root, expanded, goals, cache);
		} catch {
			sections = [["Work", "조회 실패"], ["Agents"], ["Shell"]];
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
			if (/^[0-3]$/.test(k.sequence ?? "")) {
				page = Number(k.sequence);
				offset = 0;
			}
			if (name === "j" || name === "down") offset++;
			if (name === "k" || name === "up") offset--;
			if (name === "pagedown") offset += out.rows - 3;
			if (name === "pageup") offset -= out.rows - 3;
			if (name === "e") expanded = !expanded;
			if (name === "g") goals = !goals;
			if (name === "r") cache.clear();
			if (["r", "e", "g"].includes(name)) void update();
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
