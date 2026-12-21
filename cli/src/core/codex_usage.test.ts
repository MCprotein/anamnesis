import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, it, expect, vi } from "vitest";
import { codexUsage } from "./codex_usage.js";

const now = Date.now() - 10000;
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		fs.rmSync(dir, { recursive: true, force: true });
});
function fixture() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "usage-"));
	dirs.push(home);
	const dir = path.join(home, "sessions", "2020", "01", "01");
	fs.mkdirSync(dir, { recursive: true });
	return { home, file: path.join(dir, "rollout-main.jsonl") };
}
const meta = (cwd: string, forked_from_id?: string) =>
	JSON.stringify({
		type: "session_meta",
		timestamp: new Date(now - 5000),
		payload: { cwd, forked_from_id },
	}) + "\n";
const count = (ms: number, total: number) =>
	JSON.stringify({
		type: "event_msg",
		timestamp: new Date(now + ms),
		payload: {
			type: "token_count",
			info: { total_token_usage: { total_tokens: total } },
		},
	}) + "\n";
it("counts only new local deltas including resumed sessions and excludes copied fork events", async () => {
	const { home, file } = fixture();
	fs.writeFileSync(
		file,
		meta(path.join(home, "src")) +
			count(-3700000, 400) +
			count(-6000, 450) +
			count(-6000, 450),
	);
	fs.writeFileSync(
		file.replace("main", "child"),
		meta(home + "-other", "parent") + count(-6000, 450) + count(-2000, 470),
	);
	const read = codexUsage(home, async () => null);
	expect(await read([home], now)).toMatchObject({
		totalTokens: 70,
		projectTokens: 50,
		partial: false,
	});
	fs.appendFileSync(file, count(-500, 500).trimEnd());
	expect(await read([home], now)).toMatchObject({
		partial: true,
		totalTokens: 70,
	});
	fs.appendFileSync(file, "\n");
	expect((await read([home], now)).totalTokens).toBe(120);
	expect((await read([home], now + 3599000)).totalTokens).toBe(50);
	fs.appendFileSync(file, count(0, 1));
	expect((await read([home], now)).partial).toBe(true);
});
it("refreshes only weekly windows and drops stale results after failures", async () => {
	const { home } = fixture();
	const query = vi
		.fn()
		.mockResolvedValueOnce({
			rateLimits: {
				primary: { windowDurationMins: 300, usedPercent: 10 },
				secondary: { windowDurationMins: 10080, usedPercent: 60 },
			},
		})
		.mockRejectedValueOnce(new Error("offline"));
	const read = codexUsage(home, query);
	expect((await read([], now)).weeklyRemaining).toBe(40);
	expect((await read([], now + 179999)).weeklyRemaining).toBe(40);
	expect(query).toHaveBeenCalledTimes(1);
	expect((await read([], now + 180000)).weeklyRemaining).toBeUndefined();
	expect(query).toHaveBeenCalledTimes(2);
});
