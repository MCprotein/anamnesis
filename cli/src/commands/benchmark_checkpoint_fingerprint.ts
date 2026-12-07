import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	CHECKPOINT_MAX_WORKTREES,
	CHECKPOINT_PROGRESS_BUDGET_MS,
	checkpointProgress,
} from "../core/checkpoint_progress.js";
import { percentile } from "./benchmark_checkpoint_hooks.js";

export interface FingerprintShape {
	id: string;
	label: string;
	tracked_files: number;
	dirty_files: number;
	linked_worktrees: number;
}

export interface FingerprintCase extends FingerprintShape {
	runs: number;
	p50_ms: number;
	p95_ms: number;
	max_ms: number;
	partial_runs: number;
}

export interface FingerprintCostResult {
	budget_ms: number;
	max_worktrees: number;
	cases: FingerprintCase[];
}

export interface FingerprintCostOptions {
	runs: number;
	tracked_files: number;
	linked_worktrees: number;
}

export function fingerprintShapes(
	trackedFiles: number,
	linkedWorktrees: number,
): FingerprintShape[] {
	const dirty = Math.max(1, Math.round(trackedFiles / 100));
	return [
		{
			id: "small_no_worktrees",
			label: "1 file, no linked worktree",
			tracked_files: 1,
			dirty_files: 0,
			linked_worktrees: 0,
		},
		{
			id: "large_no_worktrees",
			label: `${trackedFiles} files, no linked worktree`,
			tracked_files: trackedFiles,
			dirty_files: dirty,
			linked_worktrees: 0,
		},
		{
			id: "large_max_worktrees",
			label: `${trackedFiles} files, ${linkedWorktrees} linked worktrees`,
			tracked_files: trackedFiles,
			dirty_files: dirty,
			linked_worktrees: linkedWorktrees,
		},
	];
}

export function measureFingerprintCost(
	options: FingerprintCostOptions,
): FingerprintCostResult {
	return {
		budget_ms: CHECKPOINT_PROGRESS_BUDGET_MS,
		max_worktrees: CHECKPOINT_MAX_WORKTREES,
		cases: fingerprintShapes(
			options.tracked_files,
			Math.min(options.linked_worktrees, CHECKPOINT_MAX_WORKTREES),
		).map((shape) => measureShape(shape, options.runs)),
	};
}

function measureShape(shape: FingerprintShape, runs: number): FingerprintCase {
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-cp-fp-"));
	try {
		const root = buildRepository(scratch, shape);
		const samples: number[] = [];
		let partial = 0;
		for (let run = -1; run < runs; run += 1) {
			const started = process.hrtime.bigint();
			const progress = checkpointProgress({
				project_root: root,
				ledger_head: null,
			});
			const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
			if (run < 0) continue;
			samples.push(elapsed);
			if (progress.partial) partial += 1;
		}
		const sorted = samples.sort((a, b) => a - b);
		return {
			...shape,
			runs,
			p50_ms: round(percentile(sorted, 0.5)),
			p95_ms: round(percentile(sorted, 0.95)),
			max_ms: round(sorted.at(-1) ?? 0),
			partial_runs: partial,
		};
	} finally {
		fs.rmSync(scratch, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 200,
		});
	}
}

function buildRepository(scratch: string, shape: FingerprintShape): string {
	const root = path.join(scratch, "repo");
	fs.mkdirSync(root);
	for (let index = 0; index < shape.tracked_files; index += 1) {
		const dir = path.join(root, `d${Math.floor(index / 100)}`);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, `f${index}.txt`), `file ${index}\n`);
	}
	git(root, ["init", "-q"]);
	git(root, ["add", "-A"]);
	git(root, [
		"-c",
		"user.name=bench",
		"-c",
		"user.email=bench@example.invalid",
		"commit",
		"-q",
		"-m",
		"fixture",
	]);
	for (let index = 0; index < shape.linked_worktrees; index += 1) {
		const worktree = path.join(scratch, `wt${index}`);
		git(root, ["worktree", "add", "-q", "-b", `wt${index}`, worktree]);
		dirty(worktree, shape.dirty_files);
	}
	dirty(root, shape.dirty_files);
	return fs.realpathSync(root);
}

function dirty(root: string, files: number): void {
	for (let index = 0; index < files; index += 1) {
		fs.appendFileSync(
			path.join(root, `d${Math.floor(index / 100)}`, `f${index}.txt`),
			"changed\n",
		);
	}
}

function git(root: string, args: readonly string[]): void {
	const result = spawnSync("git", ["-C", root, ...args], {
		stdio: ["ignore", "ignore", "pipe"],
		encoding: "utf8",
	});
	if (result.status !== 0) {
		throw new Error(
			`git ${args[0]} failed in the fingerprint fixture: ${result.stderr}`,
		);
	}
}

function round(value: number): number {
	return Math.round(value * 10) / 10;
}
