import { spawnSync } from "node:child_process";
import * as os from "node:os";

export interface CheckpointBenchmarkEnvironment {
	node: string;
	platform: string;
	arch: string;
	os_release: string;
	cpu_model: string;
	cpu_count: number;
	memory_gib: number;
	git_version: string;
	commit: string;
	worktree_dirty: boolean;
}

export function checkpointBenchmarkEnvironment(
	libraryRoot: string,
): CheckpointBenchmarkEnvironment {
	const cpus = os.cpus();
	return {
		node: process.version,
		platform: process.platform,
		arch: process.arch,
		os_release: os.release(),
		cpu_model: cpus[0]?.model.trim() ?? "unknown",
		cpu_count: cpus.length,
		memory_gib: Math.round(os.totalmem() / 1024 ** 3),
		git_version: command("git", ["--version"]) ?? "unknown",
		commit:
			command("git", ["-C", libraryRoot, "rev-parse", "HEAD"]) ?? "unknown",
		worktree_dirty:
			(command("git", [
				"-C",
				libraryRoot,
				"status",
				"--porcelain",
				"--",
				"cli",
				"base",
			]) ?? "") !== "",
	};
}

function command(name: string, args: readonly string[]): string | null {
	const result = spawnSync(name, args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 5_000,
	});
	return result.status === 0 ? result.stdout.trim() : null;
}
