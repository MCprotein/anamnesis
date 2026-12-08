import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { contextSubagentPreamble } from "../commands/context_resume.js";
import { sessionContextBudget } from "../commands/session_context_budget.js";
import { isLinkedGitWorktreeRoot } from "./linked_worktree.js";
import { repoPath } from "./repo_root.test-support.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const EXPECTED_ONTOLOGY = [
  ".anamnesis/ontology/base.yaml",
  "packages/sub/.anamnesis/ontology/sub.yaml",
  "worktrees/lib/.anamnesis/ontology/lib.yaml",
];

function write(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function fixture(): string {
  const projectRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-linked-worktree-")),
  );
  roots.push(projectRoot);
  write(projectRoot, ".anamnesis/ontology/base.yaml", "rules:\n  - root\n");
  write(
    projectRoot,
    ".claude/worktrees/agent-1/.git",
    `gitdir: ${projectRoot}/.git/worktrees/agent-1\n`,
  );
  write(projectRoot, ".git/worktrees/agent-1/commondir", "../..\n");
  write(
    projectRoot,
    ".claude/worktrees/agent-1/.anamnesis/ontology/base.yaml",
    "rules:\n  - copy\n",
  );
  write(
    projectRoot,
    ".claude/worktrees/agent-2/.git",
    "gitdir: ../../../.git/worktrees/agent-2/  \r\n",
  );
  write(projectRoot, ".git/worktrees/agent-2/commondir", "../..\n");
  write(
    projectRoot,
    ".claude/worktrees/agent-2/.anamnesis/ontology/base.yaml",
    "rules:\n  - copy\n",
  );
  write(projectRoot, "packages/sub/.git", "gitdir: ../../.git/modules/sub\n");
  write(projectRoot, ".git/modules/sub/HEAD", "ref: refs/heads/main\n");
  write(
    projectRoot,
    "packages/sub/.anamnesis/ontology/sub.yaml",
    "rules:\n  - sub\n",
  );
  write(
    projectRoot,
    "worktrees/lib/.git",
    "gitdir: ../../.git/modules/worktrees/lib\n",
  );
  write(projectRoot, ".git/modules/worktrees/lib/HEAD", "ref: refs/heads/main\n");
  write(
    projectRoot,
    "worktrees/lib/.anamnesis/ontology/lib.yaml",
    "rules:\n  - lib\n",
  );
  return projectRoot;
}

function runClaudeHook(projectRoot: string): string {
  const result = spawnSync(
    "bash",
    [repoPath("base/adapters/claude-code/hooks/inject-ontology.sh")],
    {
      cwd: projectRoot,
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectRoot },
      encoding: "utf8",
    },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

function runCodexHook(projectRoot: string): string {
  const result = spawnSync(
    process.execPath,
    [repoPath("base/adapters/codex/hooks/session-start.mjs")],
    {
      cwd: projectRoot,
      env: { ...process.env, ANAMNESIS_BIN: "/nonexistent-anamnesis" },
      input: JSON.stringify({ cwd: projectRoot, source: "startup" }),
      encoding: "utf8",
    },
  );
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
}

describe("isLinkedGitWorktreeRoot", () => {
  it("accepts linked worktrees with absolute or relative gitdir lines", () => {
    const projectRoot = fixture();
    expect(
      isLinkedGitWorktreeRoot(path.join(projectRoot, ".claude/worktrees/agent-1")),
    ).toBe(true);
    expect(
      isLinkedGitWorktreeRoot(path.join(projectRoot, ".claude/worktrees/agent-2")),
    ).toBe(true);
  });

  it("rejects submodules, normal directories, and a missing commondir", () => {
    const projectRoot = fixture();
    expect(isLinkedGitWorktreeRoot(path.join(projectRoot, "packages/sub"))).toBe(
      false,
    );
    expect(isLinkedGitWorktreeRoot(path.join(projectRoot, "worktrees/lib"))).toBe(
      false,
    );
    expect(isLinkedGitWorktreeRoot(projectRoot)).toBe(false);
    write(projectRoot, "stale/.git", "gitdir: ../.git/worktrees/gone\n");
    expect(isLinkedGitWorktreeRoot(path.join(projectRoot, "stale"))).toBe(false);
  });
});

describe("ontology walkers skip linked worktrees", () => {
  it("keeps worktree copies out of startup and preamble pointers", () => {
    const projectRoot = fixture();
    const budget = sessionContextBudget({ projectRoot });
    expect(budget.sources.map((source) => source.path).sort()).toEqual(
      EXPECTED_ONTOLOGY,
    );
    const preamble = contextSubagentPreamble({ projectRoot });
    expect(preamble.preamble).not.toContain(".claude/worktrees/");
    expect(preamble.summary.startupSourcePointers).toBe(3);
  });

  it("keeps worktree copies out of the Claude SessionStart hook", () => {
    if (process.platform === "win32") return;
    const stdout = runClaudeHook(fixture());
    for (const rel of EXPECTED_ONTOLOGY) expect(stdout).toContain(rel);
    expect(stdout).not.toContain(".claude/worktrees/");
  });

  it("keeps worktree copies out of the Codex SessionStart hook", () => {
    const context = runCodexHook(fixture());
    for (const rel of EXPECTED_ONTOLOGY) expect(context).toContain(rel);
    expect(context).not.toContain(".claude/worktrees/");
  });

  it("still reads the ontology when the session runs inside a real linked worktree", () => {
    if (process.platform === "win32") return;
    const projectRoot = fixture();
    const git = (...args: string[]): void => {
      const result = spawnSync(
        "git",
        [
          "-c",
          "user.name=test",
          "-c",
          "user.email=test@example.invalid",
          ...args,
        ],
        { cwd: projectRoot, encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);
    };
    fs.rmSync(path.join(projectRoot, ".git"), { recursive: true, force: true });
    fs.rmSync(path.join(projectRoot, ".claude"), { recursive: true, force: true });
    git("init", "-q");
    git("add", ".anamnesis");
    git("commit", "-q", "-m", "init");
    git("worktree", "add", "-q", ".claude/worktrees/agent-3");
    const linked = path.join(projectRoot, ".claude/worktrees/agent-3");

    expect(isLinkedGitWorktreeRoot(linked)).toBe(true);
    expect(
      sessionContextBudget({ projectRoot })
        .sources.map((s) => s.path)
        .sort(),
    ).toEqual(EXPECTED_ONTOLOGY);
    expect(sessionContextBudget({ projectRoot: linked }).sources.map((s) => s.path)).toEqual(
      [".anamnesis/ontology/base.yaml"],
    );
    expect(runClaudeHook(projectRoot)).not.toContain(".claude/worktrees/");
    expect(runClaudeHook(linked)).toContain(".anamnesis/ontology/base.yaml");
    expect(runCodexHook(linked)).toContain(".anamnesis/ontology/base.yaml");
  });
});
