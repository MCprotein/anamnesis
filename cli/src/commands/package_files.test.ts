import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";

it("keeps local reference material out of the npm package and git", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "package-files-"));
	const run = (command: string, args: string[]) =>
		execFileSync(command, args, { cwd: root, encoding: "utf8" });
	try {
		for (const file of ["package.json", ".gitignore"]) {
			fs.copyFileSync(path.resolve(file), path.join(root, file));
		}
		fs.mkdirSync(path.join(root, "docs/references/nested"), {
			recursive: true,
		});
		for (const file of [
			"docs/DESIGN.md",
			"docs/references/source.md",
			"docs/references/nested/source.md",
		]) {
			fs.writeFileSync(path.join(root, file), "fixture");
		}

		const [pack] = JSON.parse(
			run("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"]),
		) as [{ files: { path: string }[] }];
		const docs = pack.files
			.map((file) => file.path)
			.filter((file) => file.startsWith("docs/"));
		expect(docs).toEqual(["docs/DESIGN.md"]);

		run("git", ["init", "-q"]);
		const candidates = run("git", [
			"ls-files",
			"--others",
			"--exclude-standard",
			"docs",
		]);
		expect(candidates.trim().split("\n")).toEqual(["docs/DESIGN.md"]);
	} finally {
		fs.rmSync(root, { force: true, recursive: true });
	}
});
