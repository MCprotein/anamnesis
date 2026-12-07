import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { sha256 } from "../util/hash.js";

const GIT_TIMEOUT_MS = 2_000;
export const CHECKPOINT_MAX_WORKTREES = 16;
export const CHECKPOINT_PROGRESS_BUDGET_MS = 5_000;

export interface CheckpointProgress {
	fingerprint: string;
	partial: boolean;
}

interface GitRead {
	output: string;
	timed_out: boolean;
}

function gitOutput(projectRoot: string, args: readonly string[]): GitRead {
	const result = spawnSync("git", ["-C", projectRoot, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: 16 * 1024 * 1024,
	});
	const timedOut =
		(result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" ||
		result.signal !== null;
	if (result.error || result.status !== 0) {
		return { output: "unavailable", timed_out: timedOut };
	}
	return { output: result.stdout, timed_out: false };
}

function worktreeState(root: string): GitRead {
	const head = gitOutput(root, ["rev-parse", "HEAD"]);
	const status = gitOutput(root, [
		"status",
		"--porcelain=v1",
		"--untracked-files=all",
		"--",
		":(top)",
		// comment: hooks write anamnesis state on every turn, so those files would look like progress.
		":(top,exclude,glob)**/.anamnesis/**",
	]);
	return {
		output: `${head.output.trim()}:${sha256(status.output)}`,
		timed_out: head.timed_out || status.timed_out,
	};
}

function canonical(target: string): string {
	try {
		return fs.realpathSync(path.resolve(target));
	} catch {
		return path.resolve(target);
	}
}

export function checkpointWorktreeRoots(projectRoot: string): string[] {
	const listed = gitOutput(projectRoot, [
		"worktree",
		"list",
		"--porcelain",
		"-z",
	]).output;
	if (listed === "unavailable") return [];
	const self = canonical(projectRoot);
	return listed
		.split("\0")
		.filter((entry) => entry.startsWith("worktree "))
		.map((entry) => entry.slice("worktree ".length))
		.filter((root) => canonical(root) !== self)
		.slice(0, CHECKPOINT_MAX_WORKTREES);
}

const UNTRACKED_WORKTREE = `unavailable:${sha256("unavailable")}`;

export function checkpointProgress(input: {
	project_root: string;
	ledger_head: string | null;
	git?: boolean;
	budget_ms?: number;
	clock?: () => number;
}): CheckpointProgress {
	const ledger = `ledger:${input.ledger_head ?? "none"}`;
	if (input.git === false) {
		return {
			fingerprint: sha256([ledger, `project:${UNTRACKED_WORKTREE}`].join("\0")),
			partial: false,
		};
	}
	const clock = input.clock ?? Date.now;
	const deadline = clock() + (input.budget_ms ?? CHECKPOINT_PROGRESS_BUDGET_MS);
	const project = worktreeState(input.project_root);
	let partial = project.timed_out;
	const parts = [ledger, `project:${project.output}`];
	// comment: teammates edit and commit in linked worktrees, so their activity counts as progress too.
	for (const root of checkpointWorktreeRoots(input.project_root)) {
		if (clock() >= deadline) {
			partial = true;
			break;
		}
		const state = worktreeState(root);
		partial ||= state.timed_out;
		parts.push(`worktree:${root}:${state.output}`);
	}
	return { fingerprint: sha256(parts.join("\0")), partial };
}
