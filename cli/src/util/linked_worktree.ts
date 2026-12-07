import * as fs from "node:fs";
import * as path from "node:path";

const MAX_GIT_FILE_BYTES = 4_096;
const GITDIR_LINE = /^gitdir:[ \t]*(.*?)[ \t\r]*$/mu;
const LINKED_WORKTREE_GITDIR = /(?:^|[\\/])worktrees[\\/][^\\/]+[\\/]?$/u;

export function isLinkedGitWorktreeRoot(dir: string): boolean {
  const marker = path.join(dir, ".git");
  let content: string;
  try {
    const stat = fs.lstatSync(marker);
    if (!stat.isFile() || stat.size > MAX_GIT_FILE_BYTES) return false;
    content = fs.readFileSync(marker, "utf8");
  } catch {
    return false;
  }
  const target = GITDIR_LINE.exec(content)?.[1];
  if (!target) return false;
  const gitdir = path.resolve(dir, target);
  if (!LINKED_WORKTREE_GITDIR.test(gitdir)) return false;
  // comment: a submodule gitdir under modules/ can also end in worktrees/<name>, but only a linked worktree gitdir has commondir.
  return (
    fs
      .statSync(path.join(gitdir, "commondir"), { throwIfNoEntry: false })
      ?.isFile() === true
  );
}
