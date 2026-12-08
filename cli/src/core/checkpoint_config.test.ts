import { describe, expect, it } from "vitest";
import { DEFAULT_CHECKPOINT_PROMPT } from "./checkpoint_config.js";

describe("DEFAULT_CHECKPOINT_PROMPT", () => {
	it("asks for a report per item instead of a brief one", () => {
		expect(DEFAULT_CHECKPOINT_PROMPT).not.toContain("briefly");
		expect(DEFAULT_CHECKPOINT_PROMPT).toContain("report each drift and fix");
		expect(DEFAULT_CHECKPOINT_PROMPT).toContain("item by item");
	});
});
