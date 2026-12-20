import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { it, expect } from "vitest";

it("blocks private source and packed content without exposing matches", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-scan-"));
	const home = path.join(root, "home");
	const cwd = path.join(root, "repo");
	const artifact = path.join(root, "checked.tgz");
	const script = path.resolve("scripts/release-privacy.mjs");
	const run = () =>
		spawnSync(process.execPath, [script, artifact], {
			cwd,
			env: { ...process.env, HOME: home },
			encoding: "utf8",
		});
	try {
		fs.mkdirSync(path.join(home, ".anamnesis/instructions"), {
			recursive: true,
		});
		fs.mkdirSync(path.join(cwd, "dist"), { recursive: true });
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({
				name: "scan-fixture",
				version: "1.0.0",
				files: ["dist"],
			}),
		);
		fs.writeFileSync(path.join(cwd, ".gitignore"), "dist/\n");
		const source = path.join(cwd, "notes.txt");
		const output = path.join(cwd, "dist/out.txt");
		const rule = "Keep this unique personal instruction out of a package";
		fs.writeFileSync(
			path.join(home, ".anamnesis/instructions/common.md"),
			"- " + rule,
		);
		fs.writeFileSync(
			path.join(home, ".anamnesis/private-terms.txt"),
			"privateAccount42",
		);
		fs.writeFileSync(source, "safe");
		fs.writeFileSync(output, "safe");
		execFileSync("git", ["init", "-q"], { cwd });
		execFileSync("git", ["add", "notes.txt", "package.json"], { cwd });
		expect(run().status).toBe(0);
		expect(fs.existsSync(artifact)).toBe(true);
		fs.unlinkSync(artifact);
		for (const secret of [
			rule,
			"privateAccount42",
			"/Users/" + "hiddenName/notes",
			"file:///Users/" + "hiddenName/file",
			"C:\\Users\\" + "hiddenName\\file",
			"<!-- anamnesis:user:start " + "a".repeat(64) + " -->",
		]) {
			fs.writeFileSync(source, secret);
			const result = run();
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("privacy");
			expect(result.stderr + result.stdout).not.toContain(secret);
		}
		fs.writeFileSync(source, "safe");
		fs.writeFileSync(source, rule);
		execFileSync("git", ["add", "notes.txt"], { cwd });
		fs.writeFileSync(source, "safe");
		expect(run().stderr).toContain("personal instruction");
		execFileSync("git", ["add", "notes.txt"], { cwd });
		const link = path.join(cwd, "broken");
		fs.symlinkSync("/Users/" + "hiddenName/missing", link);
		expect(run().stderr).toContain("home path");
		fs.unlinkSync(link);
		fs.writeFileSync(output, "file:///home/" + "hiddenName/work");
		const result = run();
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("archive");
		expect(result.stderr).not.toContain("hiddenName");
		expect(fs.existsSync(artifact)).toBe(false);
	} finally {
		fs.rmSync(root, { force: true, recursive: true });
	}
});
