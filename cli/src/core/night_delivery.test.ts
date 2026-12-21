import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { tempDir } from "../commands/checkpoint_fixtures.test-support.js";
import { claimDelivery } from "./night_delivery.js";
import { supervise } from "./night_supervisor.js";
import {
	accountHome,
	nightPath,
	changeNight,
	readNight,
	type Night,
} from "./night_state.js";
import type { NightTarget } from "./night_orca.js";

it("claims active items across guards and rejects overlapping plans without consuming the rest", () => {
	const dir = tempDir("claims-"),
		ledger = path.join(dir, "work");
	fs.writeFileSync(ledger, "");
	const items = ["a", "b"].map((id) => ({
		id,
		status: "in_progress" as const,
		evidence_refs: ["x", "y"],
	}));
	const claim = (...ids: string[]) =>
		claimDelivery(dir, ledger, "work", items, ids);
	expect(claim("a")).toBe(true);
	items[0].evidence_refs.reverse();
	items[1].evidence_refs.push("unrelated");
	expect(claim("b", "a")).toBe(false);
	expect(claim("b")).toBe(true);
	expect(claim("a")).toBe(false);
	items[0].evidence_refs.push("new");
	expect(claim("a")).toBe(true);
	expect(claim("missing")).toBe(false);
});
it.each([
	["crash", 2, "recovery_limit"],
	["stop", 1, "interrupted"],
	["uncertain", 1, "delivery_unconfirmed"],
] as const)("bounds recovery on %s", async (mode, count, reason) => {
	const root = tempDir("watch-");
	vi.stubEnv("HOME", root);
	const session = "session",
		file = nightPath(session);
	try {
		const initial: Night = {
			root,
			id: "b97949c7-50c2-4806-bf72-5dfc849eee12",
			accountHome: accountHome(),
			work: "w",
			terminal: "t",
			binding: "b",
			progress: "p",
			until: Date.now() + 100000,
			holds: 1,
			wakes: 1,
			stalled: 0,
		};
		changeNight(file, () => [initial, null]);
		const run = vi.fn(async () => {
			if (mode !== "crash")
				changeNight(file, (s) => [
					{
						...s!,
						...(mode === "stop"
							? { reason: "interrupted" }
							: { expecting: Date.now() + 10000 }),
					},
					null,
				]);
			return false;
		});
		await expect(
			supervise({ session, initial, target: {} as NightTarget }, run),
		).rejects.toThrow("Watch stopped");
		expect(run).toHaveBeenCalledTimes(count);
		expect(readNight(file)).toMatchObject({ reason, holds: 1, wakes: 1 });
	} finally {
		vi.unstubAllEnvs();
	}
});
