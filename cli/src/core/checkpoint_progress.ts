import { spawnSync } from "node:child_process";
import { sha256 } from "../util/hash.js";

const GIT_TIMEOUT_MS = 2_000;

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

export function checkpointProgressFingerprint(input: {
	project_root: string;
	ledger_head: string | null;
}): string {
	const head = gitOutput(input.project_root, ["rev-parse", "HEAD"]).trim();
	const status = gitOutput(input.project_root, [
		"status",
		"--porcelain=v1",
		"--untracked-files=all",
	]);
	return sha256(
		[
			`ledger:${input.ledger_head ?? "none"}`,
			`head:${head}`,
			`status:${sha256(status)}`,
		].join("\0"),
	);
}
