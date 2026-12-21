import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { codexUsage } from "./codex_usage.js";
import { currentRepeat, observeTool } from "./efficiency.js";
import { accountHome, changeNight, nightPath } from "./night_state.js";

const now = Date.now();
let home: string;
afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(home, { recursive: true, force: true });
});
function setup() {
	home = fs.mkdtempSync(path.join(os.tmpdir(), "eff-"));
	vi.stubEnv("HOME", home);
	vi.stubEnv("CODEX_HOME", home);
	fs.mkdirSync(path.join(home, "sessions"));
	const file = path.join(home, "sessions", "rollout-main.jsonl");
	fs.writeFileSync(
		file,
		JSON.stringify({
			type: "session_meta",
			payload: { cwd: home, id: "main" },
		}) + "\n",
	);
	const add = (age: number, total: number) =>
		fs.appendFileSync(
			file,
			JSON.stringify({
				timestamp: new Date(now - age),
				type: "event_msg",
				payload: {
					type: "token_count",
					info: { total_token_usage: { total_tokens: total } },
				},
			}) + "\n",
		);
	const read = codexUsage(home, async () => null);
	return { add, read: () => read([home], now), file };
}
it("keeps adjacent baselines outside the current hour and suppresses incomplete comparisons", async () => {
	const { add, read, file } = setup();
	add(3600000, 600);
	add(900000, 750);
	add(300000, 850);
	add(0, 900);
	const r = await read();
	expect(r.totalTokens).toBe(300);
	expect(r.efficiency?.windows).toEqual([
		{
			minutes: 5,
			events: 1,
			average: 50,
			perMinute: 10,
			previousPerMinute: 20,
		},
		{
			minutes: 15,
			events: 2,
			average: 75,
			perMinute: 10,
			previousPerMinute: 10,
		},
		{
			minutes: 60,
			events: 3,
			average: 100,
			perMinute: 5,
			previousPerMinute: 10,
		},
	]);
	fs.copyFileSync(file, file.replace("main.jsonl", "duplicate.jsonl"));
	expect(await read()).toMatchObject({ partial: true, totalTokens: 300 });
	fs.unlinkSync(file.replace("main.jsonl", "duplicate.jsonl"));
	fs.appendFileSync(file, "{");
	expect(
		(await read()).efficiency?.windows[0].previousPerMinute,
	).toBeUndefined();
});
it("compares private tool results once and excludes deltas straddling Work changes", async () => {
	const { add, read } = setup();
	let binding = "";
	const bind = (work: string) =>
		changeNight(nightPath("main"), () => [
			{
				accountHome: accountHome(),
				id: (binding = randomUUID()),
				root: home,
				work,
				until: now + 1000,
				holds: 0,
				wakes: 0,
				progress: "a",
				stalled: 0,
			},
			null,
		]);
	bind("private-work");
	const tool = (age: number, fail = false) =>
		observeTool(
			{
				session_id: "main",
				cwd: home,
				tool_use_id: String(age),
				tool_input: { cmd: fail ? "npm test" : "git status" },
				tool_response: { exit_code: fail ? 1 : 0, output: "private-output" },
			},
			now - age,
		);
	tool(90);
	tool(90);
	tool(80);
	add(75, 10);
	add(71, 25);
	expect((await read()).efficiency?.repeatedQueries).toBe(0);
	tool(70);
	expect(currentRepeat("main", binding, now)?.kind).toBe("query");
	bind("other");
	expect(currentRepeat("main", binding, now)).toBeUndefined();
	tool(60, true);
	add(55, 50);
	tool(50, true);
	add(45, 60);
	tool(40, true);
	expect((await read()).efficiency).toMatchObject({
		repeatedQueries: 1,
		repeatedFailures: 1,
		attributedTokens: 25,
		unattributedTokens: 35,
	});
	expect(Object.values((await read()).efficiency!.byBinding!).sort()).toEqual([
		10, 15,
	]);
	const dir = path.join(home, ".anamnesis", "codex-observation");
	const account = path.join(dir, fs.readdirSync(dir)[0]);
	const raw = fs.readFileSync(
		path.join(
			account,
			fs.readdirSync(account).find((n) => n.endsWith(".json"))!,
		),
		"utf8",
	);
	expect(raw).not.toMatch(/private|git status|npm test/);
});
