import { expect, it } from "vitest";
import { observe } from "../core/monitor_events.js";
import { fit } from "../dispatch/monitor.js";
import { clean, metrics } from "./monitor.js";

it("matches Work estimates without goals, blocks and waivers", () => {
	const items = [
		"pending",
		"verified",
		"in_progress",
		"implemented_unverified",
		"blocked",
		"waived",
		"pending",
	].map((status, i) => ({ id: String(i), summary: "", status }));
	expect(metrics(items, ["0"])).toEqual({
		verified: 25,
		estimate: 50,
		blocked: 1,
		remaining: 4,
		total: 5,
	});
});
it("pairs tool observations without persisting arguments or input", () => {
	const data = {
		session_id: "private",
		tool_name: "Bash",
		tool_use_id: "token",
		tool_input: { command: "git push SECRET" },
	};
	const start = observe({ ...data, hook_event_name: "PreToolUse" }, 1);
	expect(start?.label).toBe("git");
	expect(JSON.stringify(start)).not.toMatch(/SECRET|token|private/);
	expect(observe({ ...data, hook_event_name: "PostToolUse" }, 2)).toMatchObject(
		{ id: start?.id, ended: 2 },
	);
	expect(observe({ ...data, hook_event_name: "Stop" }, 2)).toBeNull();
});
it("uses distinct sessions and strips terminal controls", () => {
	const data = {
		agent_type: "reviewer",
		agent_id: "a",
		hook_event_name: "SubagentStart",
	};
	expect(observe({ ...data, session_id: "s1" }, 0)?.id).not.toEqual(
		observe({ ...data, session_id: "s2" }, 0)?.id,
	);
	expect(fit(clean("가나다\x1b"), 4)).toBe("가나");
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import {
	collectionError,
	hadError,
	observations,
	record,
} from "../core/monitor_events.js";
import { hookConfig } from "../dispatch/monitor.js";

it("keeps unpaired starts visible beyond a day and distinguishes collection errors", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ana-monitor-"));
	const home = vi.spyOn(os, "homedir").mockReturnValue(tmp);
	try {
		const event = {
			session_id: "s",
			agent_id: "1",
			agent_type: "worker",
			cwd: tmp,
		};
		record({ ...event, hook_event_name: "SubagentStart" });
		const file = fs
			.readdirSync(path.join(tmp, ".anamnesis/monitor"), {
				recursive: true,
				encoding: "utf8",
			})
			.find((p) => p.endsWith(".json"))!;
		fs.utimesSync(path.join(tmp, ".anamnesis/monitor", file), 0, 0);
		expect(observations(tmp)).toHaveLength(1);
		record({ ...event, hook_event_name: "SubagentStop" });
		expect(observations(tmp)[0]?.ended).toBeTypeOf("number");
		expect(observations(tmp)[0]?.missingStart).toBe(false);
		const shell = {
			session_id: "s",
			tool_use_id: "cmd",
			tool_name: "Bash",
			cwd: tmp,
			hook_event_name: "PostToolUse",
		};
		record(shell);
		const orphan = observations(tmp).find((r) => r.kind === "shell");
		expect(orphan?.missingStart).toBe(true);
		record(shell);
		expect(observations(tmp).find((r) => r.kind === "shell")).toEqual(orphan);
		const lost = { ...shell, tool_use_id: "lost" };
		const shells = () => observations(tmp).filter((r) => r.kind === "shell");
		record({ ...lost, hook_event_name: "PreToolUse" });
		expect(shells()).toHaveLength(2);
		const clock = vi.spyOn(Date, "now");
		clock.mockReturnValue(Date.now() + 61 * 60000);
		expect(shells()).toEqual([orphan]);
		record(lost);
		expect(shells()).toHaveLength(2);
		clock.mockRestore();
		collectionError(tmp);
		expect(hadError(tmp)).toBeTruthy();
		expect(Object.keys(hookConfig().hooks)).toEqual([
			"SubagentStart",
			"SubagentStop",
			"PreToolUse",
			"PostToolUse",
		]);
	} finally {
		home.mockRestore();
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

it("shows KST start and end across midnight and leaves missing times explicit", async () => {
	const { activityTime } = await import("../core/monitor_events.js");
	const t = Date.parse("2026-12-21T00:00:01+09:00");
	expect(activityTime(t - 2000, t, undefined, t)).toBe(
		"12-20 23:59:59 → 00:00:01",
	);
	expect(activityTime(undefined, t, undefined, t)).toBe("미확인 → 00:00:01");
	expect(activityTime(t, undefined, "진행 중", t)).toBe("00:00:01 → 진행 중");
});
