import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const begin = "<!-- anamnesis:user:start ";
const end = "<!-- anamnesis:user:end -->";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const tag = "<!-- anamnesis:user:";

function render(old: string, body: string) {
	const block = begin + digest(body) + " -->\n" + body + "\n" + end;
	const at = old.indexOf(begin);
	if (at < 0 && !old.includes(tag))
		return (
			old +
			(old && !old.endsWith("\n") ? "\n" : "") +
			(old ? "\n" : "") +
			block +
			"\n"
		);
	const stop = old.indexOf(end);
	const from = old.indexOf("\n", at) + 1;
	const previous = old.slice(from, stop - 1);
	if (
		at < 0 ||
		stop < from ||
		old.split(tag).length !== 3 ||
		old.slice(at, stop) !==
			begin + digest(previous) + " -->\n" + previous + "\n"
	)
		throw Error(
			"Local instructions changed or markers are malformed. Reconcile edits before applying.",
		);
	return old.slice(0, at) + block + old.slice(stop + end.length);
}

function read(file: string) {
	const stat = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!stat) return "";
	if (!stat.isFile() || stat.nlink !== 1)
		throw Error("Expected a regular private instruction file: " + file);
	return fs.readFileSync(file, "utf8");
}

export function userInstructions(
	project: string,
	apply = false,
	home = os.homedir(),
	env: NodeJS.ProcessEnv = home === os.homedir() ? process.env : {},
) {
	const source = path.join(home, ".anamnesis/instructions/common.md");
	const body = read(source).trim();
	if (
		body &&
		fs.realpathSync(source) !==
			path.join(fs.realpathSync(home), ".anamnesis/instructions/common.md")
	)
		throw Error("Refusing redirected personal source");
	if (!body || body.includes(tag))
		throw Error(
			"Provide non-empty personal instructions without managed markers in " +
				source,
		);
	const targets = [
		[".claude", "CLAUDE.md", "@~/.anamnesis/instructions/common.md"],
		[".codex", "AGENTS.md", body],
	] as const;
	const missing = targets
		.filter(([dir]) => !fs.existsSync(path.join(home, dir)))
		.map(([dir]) => dir);
	const plans = targets
		.filter(([dir]) => !missing.includes(dir))
		.map(([dir, name, value]) => {
			const parent = path.join(home, dir);
			if (fs.realpathSync(parent) !== path.join(fs.realpathSync(home), dir))
				throw Error("Refusing redirected home: " + parent);
			const file = path.join(parent, name);
			const old = read(file);
			return { file, old, next: render(old, value) };
		});
	// Compare locally. Do not export private prose or change team-owned files.
	const projectFile = path.resolve(project, "AGENTS.md");
	const repo = fs.existsSync(projectFile)
		? fs.readFileSync(projectFile, "utf8")
		: "";
	const normalize = (s: string) => s.trim().replace(/\s+/g, " ");
	const rules = new Set(
		body
			.split("\n")
			.map(normalize)
			.filter((s) => s.length >= 20 && !s.startsWith("#")),
	);
	const overlaps = repo
		.split("\n")
		.flatMap((s, i) => (rules.has(normalize(s)) ? [i + 1] : []));
	const active = env.CODEX_HOME || path.join(home, ".codex");
	const current = path.join(active, "AGENTS.md");
	const standard = path.join(home, ".codex/AGENTS.md");
	const differentProfile =
		path.resolve(current) !== path.resolve(standard) &&
		!(
			fs.existsSync(current) &&
			fs.existsSync(standard) &&
			fs.realpathSync(current) === fs.realpathSync(standard)
		);
	const claudeHome = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
	const profile = path.join(claudeHome, "CLAUDE.md");
	const differentClaudeProfile =
		path.resolve(profile) !== path.resolve(home, ".claude/CLAUDE.md") &&
		!(
			fs.existsSync(profile) &&
			fs
				.readFileSync(profile, "utf8")
				.split(/\r?\n/)
				.some((line) => line.trim() === "@~/.claude/CLAUDE.md")
		);
	const overrides = [active, path.join(home, ".codex")].some((dir) =>
		fs.existsSync(path.join(dir, "AGENTS.override.md")),
	);
	if (apply && (differentProfile || differentClaudeProfile || !plans.length))
		throw Error(
			"Check CODEX_HOME, CLAUDE_CONFIG_DIR and installed user directories before applying.",
		);
	if (apply && overrides)
		throw Error("AGENTS.override.md shadows the user file. Resolve it first.");
	const changed = plans.filter((p) => p.old !== p.next);
	if (apply)
		for (const { file, old, next } of changed) {
			const temp = file + "." + randomUUID();
			fs.writeFileSync(temp, next, { flag: "wx", mode: 0o600 });
			try {
				if (read(file) !== old) throw Error("Concurrent edit: " + file);
				fs.renameSync(temp, file);
			} finally {
				fs.rmSync(temp, { force: true });
			}
		}
	return {
		missing,
		differentClaudeProfile,
		differentProfile,
		apply,
		overrides,
		changed: changed.map((p) => path.basename(p.file)),
		projectBytes: Buffer.byteLength(repo),
		duplicateProjectLines: overlaps,
	};
}
