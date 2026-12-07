import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { sha256 } from "../util/hash.js";

const GIT_TIMEOUT_MS = 2_000;
export const CHECKPOINT_MAX_WORKTREES = 16;
export const CHECKPOINT_PROGRESS_BUDGET_MS = 5_000;

function gitOutput(projectRoot: string, args: readonly string[]): string {
	const result = spawnSync("git", ["-C", projectRoot, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: 16 * 1024 * 1024,
	});
	if (result.error || result.status !== 0) return "unavailable";
	return result.stdout;
}

function worktreeState(root: string): string {
	const head = gitOutput(root, ["rev-parse", "HEAD"]).trim();
	const status = gitOutput(root, [
		"status",
		"--porcelain=v1",
		"--untracked-files=all",
	]);
	return `${head}:${sha256(status)}`;
}

function canonical(target: string): string {
	try {
		return fs.realpathSync(path.resolve(target));
	} catch {
		return path.resolve(target);
	}
}

export function checkpointWorktreeRoots(projectRoot: string): string[] {
	const listed = gitOutput(projectRoot, ["worktree", "list", "--porcelain", "-z"]);
	if (listed === "unavailable") return [];
	const self = canonical(projectRoot);
	return listed
		.split("\0")
		.filter((entry) => entry.startsWith("worktree "))
		.map((entry) => entry.slice("worktree ".length))
		.filter((root) => canonical(root) !== self)
		.slice(0, CHECKPOINT_MAX_WORKTREES);
}

export function checkpointProgressFingerprint(input: {
	project_root: string;
	ledger_head: string | null;
	budget_ms?: number;
	clock?: () => number;
}): string {
	const clock = input.clock ?? Date.now;
	const deadline = clock() + (input.budget_ms ?? CHECKPOINT_PROGRESS_BUDGET_MS);
	const parts = [
		`ledger:${input.ledger_head ?? "none"}`,
		`project:${worktreeState(input.project_root)}`,
	];
	// comment: teammates edit and commit in linked worktrees, so their activity counts as progress too.
	for (const root of checkpointWorktreeRoots(input.project_root)) {
		if (clock() >= deadline) break;
		parts.push(`worktree:${root}:${worktreeState(root)}`);
	}
	return sha256(parts.join("\0"));
}
