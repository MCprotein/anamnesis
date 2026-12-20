import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { userInstructions } from "./user_instructions.js";

const roots: string[] = [];
afterEach(() => {
	for (const dir of roots.splice(0))
		fs.rmSync(dir, { recursive: true, force: true });
});
function fixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "instruction-home-"));
	roots.push(root);
	for (const dir of [".claude", ".codex", ".anamnesis/instructions", "team"])
		fs.mkdirSync(path.join(root, dir), { recursive: true });
	const common = path.join(root, ".anamnesis/instructions/common.md");
	const claude = path.join(root, ".claude/CLAUDE.md");
	const codex = path.join(root, ".codex/AGENTS.md");
	const project = path.join(root, "team");
	const shared = path.join(project, "AGENTS.md");
	const rule = "Always preserve the team approval procedure.";
	fs.writeFileSync(common, rule + "\nprivate note");
	fs.writeFileSync(shared, "# Team\n" + rule);
	fs.writeFileSync(claude, "Claude local\n");
	fs.writeFileSync(codex, "Codex local\n");
	return {
		run: (apply = false) => userInstructions(project, apply, root),
		shared,
		common,
		claude,
		codex,
	};
}
it("keeps personal text out of shared files and reports duplicate lines without their contents", () => {
	const { run, shared, common, claude, codex } = fixture();
	const before = fs.readFileSync(shared);
	expect(run().duplicateProjectLines).toEqual([2]);
	expect(fs.readFileSync(codex, "utf8")).toBe("Codex local\n");
	expect(JSON.stringify(run(true))).not.toContain("private note");
	expect(run(true).changed).toEqual([]);
	expect(fs.readFileSync(claude, "utf8")).toContain("Claude local\n\n<!--");
	expect(fs.readFileSync(claude, "utf8")).toContain(
		"@~/.anamnesis/instructions/common.md",
	);
	fs.writeFileSync(common, "replacement");
	expect(run(true).changed).toEqual(["AGENTS.md"]);
	expect(fs.readFileSync(codex, "utf8")).toContain("Codex local");
	expect(fs.readFileSync(codex, "utf8")).not.toContain("private note");
	expect(fs.readFileSync(shared)).toEqual(before);
});
it("rejects edited regions, overrides and links into a team repository before writing", () => {
	const { run, shared, claude, codex } = fixture();
	const override = path.join(path.dirname(codex), "AGENTS.override.md");
	fs.writeFileSync(override, "override");
	expect(() => run(true)).toThrow(/override/);
	fs.unlinkSync(override);
	fs.unlinkSync(codex);
	fs.symlinkSync(shared, codex);
	expect(() => run(true)).toThrow(/regular private/);
	expect(fs.readFileSync(claude, "utf8")).toBe("Claude local\n");
	fs.unlinkSync(codex);
	run(true);
	fs.writeFileSync(
		codex,
		fs.readFileSync(codex, "utf8").replace("private note", "edited"),
	);
	expect(() => run(true)).toThrow(/Reconcile/);
});

it("skips absent clients and detects a separate Codex account before any write", () => {
	const { codex, claude, shared } = fixture();
	const home = path.dirname(path.dirname(codex));
	const project = path.dirname(shared);
	expect(() =>
		userInstructions(project, true, home, { CODEX_HOME: project }),
	).toThrow(/CODEX_HOME/);
	expect(fs.readFileSync(claude, "utf8")).toBe("Claude local\n");
	fs.rmSync(path.dirname(claude), { recursive: true });
	expect(userInstructions(project, true, home, {}).missing).toEqual([
		".claude",
	]);
	expect(fs.readFileSync(codex, "utf8")).toContain("private note");
});
