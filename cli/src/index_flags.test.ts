import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const indexPath = path.join(repoRoot, "cli/src/index.ts");
const tsxCli = path.join(repoRoot, "node_modules/tsx/dist/cli.mjs");
const CLI_TIMEOUT_MS = 60_000;

let root: string;
let stateHome: string;

beforeEach(() => {
	root = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-flags-")),
	);
	stateHome = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-flags-state-"));
});
afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
	fs.rmSync(stateHome, { recursive: true, force: true });
});

function run(
	cwd: string,
	args: readonly string[],
): ReturnType<typeof spawnSync> {
	return spawnSync(process.execPath, [tsxCli, indexPath, ...args], {
		cwd,
		encoding: "utf8",
		input: "",
		timeout: CLI_TIMEOUT_MS,
		killSignal: "SIGKILL",
		env: { ...process.env, ANAMNESIS_STATE_HOME: stateHome, HOME: stateHome },
	});
}

function snapshot(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const visit = (current: string): void => {
		for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) visit(full);
			else out[path.relative(dir, full)] = fs.readFileSync(full, "utf8");
		}
	};
	visit(dir);
	return out;
}

function writeAgentfile(project: string): void {
	fs.writeFileSync(
		path.join(project, "Agentfile"),
		"version: 2\nproject:\n  name: fixture\ntools:\n  - claude-code\nfragments:\n  - id: base\n    version: 1\n",
	);
}

describe("CLI option validation", () => {
	it(
		"rejects an unknown option with exit 2",
		() => {
			const result = run(root, ["status", "--no-such-flag"]);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain(
				"error: unknown option --no-such-flag for `anamnesis status`",
			);
			expect(result.stdout).toBe("");
		},
		CLI_TIMEOUT_MS,
	);

	it(
		"stops apply with a mistyped project option before writing anything",
		() => {
			const project = path.join(root, "project");
			const other = path.join(root, "other");
			fs.mkdirSync(project);
			fs.mkdirSync(other);
			writeAgentfile(project);
			writeAgentfile(other);
			const before = snapshot(root);
			for (const args of [
				["apply", "--project", other],
				["apply", "--dry-run=false"],
				["apply", "--project-root"],
				["init", "--project", other, "--tools", "claude-code"],
			]) {
				const result = run(project, args);
				expect(result.status, args.join(" ")).toBe(2);
				expect(result.stdout).toBe("");
			}
			const mistyped = run(project, ["apply", "--project", other]);
			expect(mistyped.stderr).toContain("did you mean --project-root?");
			expect(snapshot(root)).toEqual(before);
		},
		CLI_TIMEOUT_MS * 4,
	);

	it(
		"keeps option sets that installed hooks pass",
		() => {
			for (const args of [
				["work", "hook-policy-probe", "--project-root", root],
				["checkpoint", "show", "--project-root", root, "--json"],
			]) {
				const result = run(root, args);
				expect(result.status, `${args.join(" ")}\n${result.stderr}`).not.toBe(
					2,
				);
				expect(result.stderr).not.toContain("unknown option");
			}
		},
		CLI_TIMEOUT_MS * 2,
	);
});
