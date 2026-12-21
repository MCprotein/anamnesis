import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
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
		projectFive: 50,
		projectFifteen: 50,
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

it("shares incremental speed windows, warns once and restricts only excessive rates", async () => {
	const { home, file } = fixture();
	vi.stubEnv("HOME", home);
	vi.stubEnv("CODEX_HOME", home);
	try {
		const { speedHook, sampleSpeed, pressure, speedLimited } = await import(
			"./checkpoint_speed.js"
		);
		const { nightPath, changeNight, accountHome } = await import(
			"./night_state.js"
		);
		const ev = { cwd: fs.realpathSync(home), session_id: "leader" };
		const state = {
			root: ev.cwd,
			accountHome: accountHome(),
			work: "active",
			until: now + 7200000,
			id: "00000000-0000-4000-8000-000000000001",
			holds: 0,
			wakes: 0,
			progress: "a",
			stalled: 0,
		};
		changeNight(nightPath(ev.session_id), () => [state, null]);
		fs.writeFileSync(
			file,
			meta(home) +
				count(-3600001, 10) +
				count(-1000000, 500010) +
				count(-420000, 1500010) +
				count(-20000, 6500010),
		);
		expect(await speedHook({ ...ev, agent_id: "sub" }, now)).toBeUndefined();
		const warning = (await speedHook(ev, now))!.hookSpecificOutput
			.additionalContext;
		expect(warning).toContain("서로의 대안과 반례");
		expect(warning).toContain("합의·미결점");
		expect(warning).toContain("단순 작업은 생략");
		expect(await speedHook(ev, now)).toBeUndefined();
		const { observeTool } = await import("./efficiency.js");
		for (const output of ["first", "second"]) {
			for (let i = 0; i < 3; i++)
				observeTool(
					{
						...ev,
						tool_use_id: output + i,
						tool_input: { cmd: "npm test" },
						tool_response: { exit_code: 1, output },
					},
					now,
				);
			expect(
				(await speedHook(ev, now))?.hookSpecificOutput.additionalContext,
			).toContain("3회 실패");
			expect(await speedHook(ev, now)).toBeUndefined();
		}
		const r = (await sampleSpeed(now))!;
		expect(r).toMatchObject({ five: 5000000, fifteen: 6000000, hour: 6500000 });
		expect(pressure(r)).toBe(1);
		const { projectWindow, limitsExtension } = await import(
			"./checkpoint_speed.js"
		);
		expect(projectWindow(r, home)).toEqual({
			five: 5000000,
			fifteen: 6000000,
			hour: 6500000,
		});
		const shared = { ...r, fifteen: 31000000 };
		expect(limitsExtension(shared, false, home)).toBe(true);
		expect(limitsExtension(shared, false, home + "-other")).toBe(false);
		expect(
			limitsExtension({ ...shared, partial: true }, false, home + "-other"),
		).toBe(true);
		expect(
			limitsExtension({ ...shared, fifteen: 60000000 }, true, home + "-other"),
		).toBe(true);
		fs.appendFileSync(file, count(-1, 16500010) + count(-1, 16500010));
		expect(await speedLimited()).toBe(false);
		expect(await speedHook(ev, now + 61000)).toBeTruthy();
		expect(pressure((await sampleSpeed(now + 61000))!)).toBe(2);
		expect(await speedHook(ev, now + 62000)).toBeUndefined();
		expect(pressure((await sampleSpeed(now + 3700000))!)).toBe(0);
		expect(
			(await speedHook(ev, now + 3700000))?.hookSpecificOutput
				.additionalContext,
		).toContain("시니어");
		expect(await speedHook(ev, now + 3700001)).toBeUndefined();
	} finally {
		vi.unstubAllEnvs();
	}
});

it("relaxes high rates only with progress below both hard caps", async () => {
	const { limitsExtension } = await import("./checkpoint_speed.js");
	const high = {
		at: now,
		five: 15_000_000,
		fifteen: 30_000_000,
		hour: 30_000_000,
		backlog: false,
		partial: false,
	};
	expect(limitsExtension(high, false)).toBe(true);
	expect(limitsExtension(high, true)).toBe(false);
	expect(limitsExtension({ ...high, partial: true }, true)).toBe(false);
	for (const override of [
		{ five: 30_000_000 },
		{ fifteen: 60_000_000 },
		{ backlog: true },
	])
		expect(limitsExtension({ ...high, ...override }, true)).toBe(true);
});

it("distinguishes compaction from a recovered cache dip across incremental reads", async () => {
	const { home, file } = fixture();
	const read = codexUsage(home, async () => null);
	let total = 0;
	const add = (ms: number, cache: number, compact = false) => {
		const line = (type: string, item: object) =>
			JSON.stringify({
				timestamp: new Date(now + ms),
				type: "event_msg",
				payload: { type, ...item },
			}) + "\n";
		const last = {
			input_tokens: 100000,
			cached_input_tokens: cache,
			output_tokens: 100,
			total_tokens: 100100,
		};
		total += last.total_tokens;
		const event = line("token_count", {
			info: {
				total_token_usage: { total_tokens: total },
				last_token_usage: last,
			},
		});
		fs.appendFileSync(
			file,
			(compact
				? line("item_completed", { item: { type: "ContextCompaction" } })
				: "") +
				event +
				event,
		);
	};
	fs.writeFileSync(
		file,
		JSON.stringify({
			type: "session_meta",
			payload: { cwd: home, source: { subagent: {} } },
		}) + "\n",
	);
	add(-400000, 90000);
	add(-40000, 99000);
	add(-30000, 10000);
	expect((await read([home], now)).diagnostics?.five?.cacheDip).toBe(0);
	add(-20000, 99000);
	add(-10000, 0, true);
	add(0, 99000);
	const r = await read([home], now);
	expect(r.diagnostics?.projectFive).toEqual({
		previous: 10100,
		net: 193500,
		subagent: 193500,
		output: 500,
		postCompact: 100000,
		cacheDip: 90000,
	});
	expect(r.diagnostics?.five).toEqual(r.diagnostics?.projectFive);
	expect((await read([home], now + 300000)).diagnostics?.five?.net).toBe(0);
	fs.appendFileSync(file, count(1, total + 1));
	expect((await read([home], now + 1)).diagnostics?.five).toBeUndefined();
});

it("keeps protection and repeat advice independent from cache-heavy traffic", async () => {
	const { advice, limitsExtension } = await import("./checkpoint_speed.js");
	const { home } = fixture();
	const w = { five: 6000000, fifteen: 16000000, hour: 18000000 };
	const d = {
		net: 100000,
		subagent: 0,
		output: 500,
		postCompact: 60000,
		cacheDip: 0,
		previous: 0,
	};
	const r: Parameters<typeof advice>[0] = {
		...w,
		at: now,
		partial: false,
		backlog: false,
		byDirectory: [[home, w]],
		details: [[home, d, d]],
	};
	expect(advice(r, home)).toBeUndefined();
	expect(advice({ ...r, hour: 60000000 }, home)).toBeTruthy();
	expect(advice(r, home, "failure")).toContain("3회 실패");
	expect(advice({ ...r, partial: true }, home)).toBeTruthy();
	expect(advice({ ...r, details: undefined }, home)).toBeTruthy();
	expect(advice({ ...r, five: 15000000 }, home)).toContain("압축 직후");
	expect(limitsExtension({ ...r, five: 30000000 }, true, home)).toBe(true);
});

it("does not report zero subagent usage for a legacy cursor without role metadata", async () => {
	const { breakdown } = await import("./usage_breakdown.js");
	const result = breakdown(
		[
			{
				ino: 1,
				offset: 1,
				partial: false,
				skipping: false,
				events: [[now, 10]],
				details: [{ at: now, input: 8, cached: 6, output: 2 }],
			},
		],
		now,
		5,
	);
	expect(result?.net).toBe(4);
	expect(result?.subagent).toBeUndefined();
});
