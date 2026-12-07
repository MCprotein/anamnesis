import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveLibraryRoot } from "../library_root.js";
import {
	CheckpointHookCaseId,
	measureCheckpointHookCost,
} from "./benchmark_checkpoint_hooks.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function fakeCli(): string {
	const dir = fs.mkdtempSync(
		path.join(os.tmpdir(), "anamnesis-cp-hooks-test-"),
	);
	roots.push(dir);
	const entry = path.join(dir, "fake-cli.mjs");
	fs.writeFileSync(
		entry,
		[
			"const [group, sub] = process.argv.slice(2);",
			'if (group === "checkpoint" && sub === "hook-post-tool-batch") process.stdout.write("anamnesis checkpoint (every PT20M): fake");',
			'if (group === "checkpoint" && sub === "hook-stop") process.stdout.write("fake hold");',
		].join("\n"),
	);
	return entry;
}

describe("checkpoint hook cost", () => {
	it("counts CLI launches per hook case without leaking scratch paths", () => {
		const cliEntry = fakeCli();
		const result = measureCheckpointHookCost({
			library_root: resolveLibraryRoot(),
			cli_entry: cliEntry,
			runs: 1,
			rounds: 2,
		});
		const cases = new Map(result.cases.map((item) => [item.id, item]));
		expect(result.cases.every((item) => item.ok)).toBe(true);
		expect(
			cases.get(CheckpointHookCaseId.BatchNoCheckpoint)?.cli_launches,
		).toBe(0);
		expect(cases.get(CheckpointHookCaseId.BatchNotDue)?.cli_launches).toBe(0);
		expect(cases.get(CheckpointHookCaseId.BatchDue)?.cli_launches).toBe(2);
		expect(cases.get(CheckpointHookCaseId.StopContinueOff)?.cli_launches).toBe(
			0,
		);
		expect(cases.get(CheckpointHookCaseId.StopQuestion)?.cli_launches).toBe(0);
		expect(cases.get(CheckpointHookCaseId.StopBlocks)?.cli_launches).toBe(2);
		expect(
			cases.get(CheckpointHookCaseId.StopBlocks)?.round_p50_ms,
		).toHaveLength(2);
		const text = JSON.stringify(result);
		expect(text).not.toContain(os.tmpdir());
		expect(text).not.toContain(path.dirname(cliEntry));
	});

	it("rejects a missing CLI entry", () => {
		expect(() =>
			measureCheckpointHookCost({
				library_root: resolveLibraryRoot(),
				cli_entry: path.join(os.tmpdir(), "anamnesis-missing-cli.js"),
				runs: 1,
				rounds: 1,
			}),
		).toThrow("CLI entry not found");
	});
});
