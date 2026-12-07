import { spawnSync } from "node:child_process";
import { sha256 } from "../util/hash.js";

const GIT_TIMEOUT_MS = 2_000;
export const CHECKPOINT_MAX_WORKTREES = 16;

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

export function checkpointWorktreeRoots(projectRoot: string): string[] {
	const listed = gitOutput(projectRoot, ["worktree", "list", "--porcelain", "-z"]);
	if (listed === "unavailable") return [projectRoot];
	const roots = listed
		.split("\0")
		.filter((entry) => entry.startsWith("worktree "))
		.map((entry) => entry.slice("worktree ".length));
	return roots.length === 0 ? [projectRoot] : roots.slice(0, CHECKPOINT_MAX_WORKTREES);
}

export function checkpointProgressFingerprint(input: {
	project_root: string;
	ledger_head: string | null;
}): string {
	// comment: teammates edit and commit in linked worktrees, so their activity counts as progress too.
	const worktrees = checkpointWorktreeRoots(input.project_root).map(
		(root) => `worktree:${root}:${worktreeState(root)}`,
	);
	return sha256(
		[
			`ledger:${input.ledger_head ?? "none"}`,
			`project:${worktreeState(input.project_root)}`,
			...worktrees,
		].join("\0"),
	);
}
