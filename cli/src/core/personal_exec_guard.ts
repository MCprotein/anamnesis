import { execFileSync } from "node:child_process";
import { isExecAdapterPath } from "./applier.js";
import { pathsNotIgnoredByGit } from "./git_ignore_check.js";
import type { RenderAction } from "./render.js";

export const PERSONAL_EXEC_BLOCK_REASON = {
  notGit:
    "personal path mode writes executable adapters only inside a git repository, so git can keep them out of commits",
  tracked:
    "personal path mode does not change files that git tracks; this path is shared with the team",
  notIgnored:
    "personal path mode writes only paths that git ignores; add the path (or .claude/) to .git/info/exclude and re-run apply",
} as const;

export function isGitWorkTree(projectRoot: string): boolean {
  try {
    execFileSync("git", ["-C", projectRoot, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

export function gitTrackedPaths(
  projectRoot: string,
  relPaths: readonly string[],
): Set<string> {
  if (relPaths.length === 0) return new Set();
  try {
    const output = execFileSync(
      "git",
      [
        "-C",
        projectRoot,
        "--literal-pathspecs",
        "ls-files",
        "-z",
        "--",
        ...relPaths,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return new Set(output.split("\0").filter((value) => value.length > 0));
  } catch {
    return new Set(relPaths);
  }
}

export function personalExecBlockReasons(
  projectRoot: string,
  actions: readonly RenderAction[],
  mode: { personal: boolean; allowExecAdapters: boolean },
): Map<string, string> | undefined {
  if (!mode.personal || !mode.allowExecAdapters) return undefined;
  const paths = actions.flatMap((action) =>
    action.kind === "file" &&
    !action.path.startsWith(".git/") &&
    (isExecAdapterPath(action.path) || action.mode !== undefined)
      ? [action.path]
      : [],
  );
  return personalPathBlockReasons(projectRoot, paths);
}

export function personalPathBlockReasons(
  projectRoot: string,
  relPaths: readonly string[],
): Map<string, string> {
  const reasons = new Map<string, string>();
  const unique = [...new Set(relPaths)];
  if (unique.length === 0) return reasons;
  if (!isGitWorkTree(projectRoot)) {
    for (const relPath of unique) {
      reasons.set(relPath, PERSONAL_EXEC_BLOCK_REASON.notGit);
    }
    return reasons;
  }
  const tracked = gitTrackedPaths(projectRoot, unique);
  for (const relPath of tracked) {
    reasons.set(relPath, PERSONAL_EXEC_BLOCK_REASON.tracked);
  }
  for (const relPath of pathsNotIgnoredByGit(projectRoot, unique, {
    failClosed: true,
  })) {
    if (!reasons.has(relPath)) {
      reasons.set(relPath, PERSONAL_EXEC_BLOCK_REASON.notIgnored);
    }
  }
  return reasons;
}
