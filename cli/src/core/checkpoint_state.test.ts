import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	ensureCheckpointStateDir,
	pruneBriefingPending,
} from "./checkpoint_state.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

describe("pruneBriefingPending scratch files", () => {
	it("ages .tmp and .take files by the later of mtime and ctime", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-ckpt-"));
		roots.push(root);
		const dir = ensureCheckpointStateDir(root);
		const hour = 60 * 60_000;
		const created = Date.now();
		const oldTake = path.join(dir, `briefing-${"a".repeat(64)}.json.1.take`);
		const newerTmp = path.join(dir, `briefing-${"b".repeat(64)}.json.2.tmp`);
		const scratchDir = path.join(dir, `briefing-${"c".repeat(64)}.json.3.take`);
		fs.writeFileSync(oldTake, "{}");
		fs.writeFileSync(newerTmp, "{}");
		fs.mkdirSync(path.join(scratchDir, "inner"), { recursive: true });
		const old = new Date(created - 48 * hour);
		fs.utimesSync(oldTake, old, old);
		pruneBriefingPending(root, created, 24 * hour);
		expect(fs.existsSync(oldTake)).toBe(true);
		const later = new Date(created + 2 * hour - 10 * 60_000);
		fs.utimesSync(newerTmp, later, later);
		pruneBriefingPending(root, created + 2 * hour, 24 * hour);
		expect(fs.existsSync(oldTake)).toBe(false);
		expect(fs.existsSync(newerTmp)).toBe(true);
		expect(fs.existsSync(scratchDir)).toBe(true);
	});
});
