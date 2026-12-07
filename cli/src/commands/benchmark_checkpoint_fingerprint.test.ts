import * as os from "node:os";
import { describe, expect, it } from "vitest";
import { measureFingerprintCost } from "./benchmark_checkpoint_fingerprint.js";

describe("checkpoint fingerprint cost", () => {
	it("measures each repository shape with linked worktrees", () => {
		const result = measureFingerprintCost({
			runs: 1,
			tracked_files: 2,
			linked_worktrees: 2,
		});
		expect(result.cases.map((item) => item.linked_worktrees)).toEqual([
			0, 0, 2,
		]);
		expect(result.cases.every((item) => item.runs === 1)).toBe(true);
		expect(JSON.stringify(result)).not.toContain(os.tmpdir());
	});
});
