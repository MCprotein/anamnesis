import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseRegions, renderRegion } from "../../core/regions.js";
import type { RegionAction, RenderAction } from "../../core/render.js";
import { compactInstructionDelivery } from "./instruction_delivery.js";

const region: RegionAction = {
	kind: "region",
	file: "AGENTS.md",
	regionId: "codex-hook-check",
	fragmentId: "base",
	fragmentVersion: 20,
	sideEffects: ["local-write"],
	content:
		"### base hook: `check.sh`\n\n**When:** `Stop`\n\n**Declared side effects:** `local-write`.\n\n**Intent:** the script below documents the fallback.\n\n```bash\n#!/bin/bash\nprintf 'do not lose this behavior'\n```",
};

describe("Codex instruction delivery", () => {
	it("keeps the full fallback recoverable with the same declared side effects", () => {
		const original = structuredClone(region);
		const actions = compactInstructionDelivery([region]);
		const short = actions.find((a) => a.kind === "region");
		const full = actions.find((a) => a.kind === "file");
		expect(full?.kind).toBe("file");
		if (full?.kind !== "file" || short?.kind !== "region")
			throw Error("missing delivery pair");
		expect(full.content).toBe(original.content);
		expect(full.sideEffects).toEqual(original.sideEffects);
		expect(short.sideEffects).toEqual(original.sideEffects);
		expect(short.content).toContain(full.path);
		expect(short.content).toContain("Stop");

		expect(short.content).not.toContain("printf");

		expect(short.content.split("\n")).toEqual([
			"<!-- Active Codex instruction",
			"### base hook: `check.sh`",
			expect.stringContaining("When `Stop`"),
			"-->",
		]);
		expect(
			short.content.match(/Project-root manual:[^\n]*`([^`]+)`/)?.[1],
		).toBe(full.path);
		const rendered = renderRegion({ ...short, id: short.regionId });
		expect(parseRegions(rendered).map((r) => r.content.trim())).toEqual([
			short.content,
		]);
		expect(rendered.replace(/<!--[\s\S]*?-->/g, "").trim()).toBe("");
		expect(region).toEqual(original);
	});

	it("keeps shared rules in the active Codex comment", () => {
		const snippet = readFileSync(
			new URL("../../../../base/content/agents.snippet.md", import.meta.url),
			"utf8",
		);
		const rules = snippet.match(
			/<!-- Active Codex instructions([\s\S]*?)-->/,
		)?.[1];
		for (const rule of [
			"Inspect on request",
			"only at its declared trigger if this handler lacks native support",
			"Check per handler, not per event",
			"Silent native success is possible",
			"Never replay or preload",
			"Read on match or missing relevant context, not routine startup. Follow continuation rules.",
			"Read only on invocation. Follow standalone or auxiliary continuation rules.",
		])
			expect(rules).toContain(rule);
	});

	it.each(["<!--", "-->"])("avoids unsafe comments containing %s", (marker) => {
		const command = {
			...region,
			regionId: "codex-cmd-example",
			content: marker,
		};
		expect(compactInstructionDelivery([command])).toEqual([command]);
		const unsafe = { ...region, content: marker + region.content };
		expect(compactInstructionDelivery([unsafe])[0]?.content).toMatch(
			new RegExp("^" + marker),
		);
	});

	it("keeps concise command procedures inline without a second retrieval", () => {
		const command = {
			...region,
			regionId: "codex-cmd-example",
			content: "é".repeat(1024),
		};
		expect(compactInstructionDelivery([command])).toEqual([
			{
				...command,
				content: `<!-- Active Codex instruction\n${command.content}\n-->`,
			},
		]);
		const longer = { ...command, content: command.content + "x" };
		const actions = compactInstructionDelivery([longer]);
		expect(actions).toHaveLength(2);
		expect(actions.find((a) => a.kind === "file")?.content).toBe(
			longer.content,
		);
	});

	it("preserves native files and ordinary project memory", () => {
		const memory: RegionAction = { ...region, regionId: "anamnesis-base" };
		const native: RenderAction = {
			kind: "file",
			path: ".codex/hooks.json",
			fragmentId: "base",
			fragmentVersion: 20,
			content: "native",
			sideEffects: ["local-write"],
		};
		expect(compactInstructionDelivery([memory, native])).toEqual([
			memory,
			native,
		]);
	});

	it("keeps different scopes distinct and delivery stable", () => {
		const nested = { ...region, file: "apps/api/AGENTS.md" };
		const files = compactInstructionDelivery([region, nested]).filter(
			(a) => a.kind === "file",
		);
		expect(new Set(files.map((a) => a.path)).size).toBe(2);
		expect(
			files.every((a) => a.path.startsWith(".anamnesis/codex-instructions/")),
		).toBe(true);
		expect(files.map((a) => a.path)).toEqual([
			".anamnesis/codex-instructions/file-AGENTS.md/codex-hook-check.md",
			".anamnesis/codex-instructions/file-apps%2Fapi%2FAGENTS.md/codex-hook-check.md",
		]);
	});
});
