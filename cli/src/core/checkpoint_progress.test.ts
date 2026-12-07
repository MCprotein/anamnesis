import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	checkpointProgressFingerprint,
	checkpointWorktreeRoots,
} from "./checkpoint_progress.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function git(cwd: string, ...args: string[]): void {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		},
	});
	if (result.status !== 0) throw new Error(result.stderr);
}

function repoWithWorktree(): { main: string; teammate: string } {
	const base = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-checkpoint-progress-")),
	);
	roots.push(base);
	const main = path.join(base, "main");
	fs.mkdirSync(main);
	git(main, "init", "-q", "-b", "main");
	git(main, "config", "user.email", "test@example.invalid");
	git(main, "config", "user.name", "Test");
	fs.writeFileSync(path.join(main, "a.txt"), "a\n");
	git(main, "add", "a.txt");
	git(main, "commit", "-q", "-m", "init");
	const teammate = path.join(base, "teammate");
	git(main, "worktree", "add", "-q", "-b", "teammate", teammate);
	return { main, teammate };
}

describe("checkpoint progress fingerprint", () => {
	it("lists the other worktrees without the project itself", () => {
		const { main, teammate } = repoWithWorktree();
		expect(checkpointWorktreeRoots(main)).toEqual([teammate]);
		expect(checkpointWorktreeRoots(teammate)).toEqual([main]);
	});

	it("stops reading worktrees when the time budget runs out", () => {
		const { main, teammate } = repoWithWorktree();
		const fingerprint = (): string =>
			checkpointProgressFingerprint({
				project_root: main,
				ledger_head: null,
				budget_ms: 0,
			});
		const start = fingerprint();
		fs.writeFileSync(path.join(teammate, "b.txt"), "b\n");
		expect(fingerprint()).toBe(start);
		fs.writeFileSync(path.join(main, "c.txt"), "c\n");
		expect(fingerprint()).not.toBe(start);
	});

	it("changes when a teammate edits or commits in a linked worktree", () => {
		const { main, teammate } = repoWithWorktree();
		const fingerprint = (): string =>
			checkpointProgressFingerprint({ project_root: main, ledger_head: null });
		const start = fingerprint();
		expect(fingerprint()).toBe(start);
		fs.writeFileSync(path.join(teammate, "b.txt"), "b\n");
		const edited = fingerprint();
		expect(edited).not.toBe(start);
		git(teammate, "add", "b.txt");
		git(teammate, "commit", "-q", "-m", "teammate");
		const committed = fingerprint();
		expect(committed).not.toBe(edited);
		expect(committed).not.toBe(start);
	});
});
