import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeCodexHookOwnership,
  codexHookProjectPrefix,
  codexNativeNodeCommand,
  mergeCodexHookRegistration,
} from "./codex_native.js";

const WRAPPER = ".anamnesis/codex-native-hooks/session-start.mjs";
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tmpDir(): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-codex-prefix-")),
  );
  tempDirs.push(dir);
  return dir;
}

function cleanEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = path.join(home, "gitconfig");
  return env;
}

function git(cwd: string, home: string, args: string[]): string {
  const result = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd, env: cleanEnv(home), encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout;
}

function writeWrapper(projectRoot: string, label: string): void {
  const file = path.join(projectRoot, WRAPPER);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `process.stdout.write(${JSON.stringify(label)});\n`);
}

function runHookCommand(command: string, cwd: string, home: string): string {
  const result = spawnSync("/bin/sh", ["-c", command], {
    cwd,
    env: cleanEnv(home),
    encoding: "utf8",
  });
  return `${result.stdout}${result.status === 0 ? "" : `!exit ${result.status}`}`;
}

describe("codexNativeNodeCommand project prefix", () => {
  it("keeps the existing command string when the project is the git root", () => {
    const expected = `sh -lc 'root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; exec node "$root/${WRAPPER}"'`;
    expect(codexNativeNodeCommand(WRAPPER)).toBe(expected);
    expect(codexNativeNodeCommand(WRAPPER, "")).toBe(expected);
  });

  it("puts the prefix between the git root and the wrapper path", () => {
    expect(codexNativeNodeCommand(WRAPPER, "apps/web/")).toContain(
      `exec node "$root/apps/web/${WRAPPER}"`,
    );
  });
});

describe("codexHookProjectPrefix", () => {
  it("returns an empty prefix at the git root and outside git", () => {
    const home = tmpDir();
    const repo = tmpDir();
    git(repo, home, ["init", "-q"]);
    expect(codexHookProjectPrefix(repo)).toBe("");
    expect(codexHookProjectPrefix(tmpDir())).toBe("");
  });

  it("returns the folder path below the git root with a trailing slash", () => {
    const home = tmpDir();
    const repo = tmpDir();
    git(repo, home, ["init", "-q"]);
    const sub = path.join(repo, "apps", "web app");
    fs.mkdirSync(sub, { recursive: true });
    expect(codexHookProjectPrefix(sub)).toBe("apps/web app/");
  });

  it("gives the same prefix through a symlinked path", () => {
    const home = tmpDir();
    const repo = tmpDir();
    git(repo, home, ["init", "-q"]);
    fs.mkdirSync(path.join(repo, "pkg"));
    const linkParent = tmpDir();
    const link = path.join(linkParent, "link");
    fs.symlinkSync(repo, link);
    expect(codexHookProjectPrefix(path.join(link, "pkg"))).toBe("pkg/");
  });

  it("ignores inherited git location variables", () => {
    const home = tmpDir();
    const repo = tmpDir();
    const other = tmpDir();
    git(repo, home, ["init", "-q"]);
    git(other, home, ["init", "-q"]);
    const sub = path.join(repo, "pkg");
    fs.mkdirSync(sub);
    const saved = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
    };
    process.env.GIT_DIR = path.join(other, ".git");
    process.env.GIT_WORK_TREE = other;
    try {
      expect(codexHookProjectPrefix(sub)).toBe("pkg/");
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it.each(["한글 (a)", " leading", "a;b&c#d"])(
    "keeps a folder name that is safe inside the quoted command (%s)",
    (name) => {
      const home = tmpDir();
      const repo = tmpDir();
      git(repo, home, ["init", "-q"]);
      fs.mkdirSync(path.join(repo, name));
      const prefix = codexHookProjectPrefix(path.join(repo, name));
      expect(prefix).toBe(`${name}/`);
      writeWrapper(path.join(repo, name), "safe-wrapper");
      expect(
        runHookCommand(
          codexNativeNodeCommand(WRAPPER, prefix),
          path.join(repo, name),
          home,
        ),
      ).toBe("safe-wrapper");
    },
  );

  it.each(["a'b", 'a"b', "a$b", "a`b", "a\\b", "a\nb"])(
    "refuses a folder name that is not safe in the shell command (%s)",
    (name) => {
      const home = tmpDir();
      const repo = tmpDir();
      git(repo, home, ["init", "-q"]);
      const sub = path.join(repo, name);
      fs.mkdirSync(sub);
      expect(() => codexHookProjectPrefix(sub)).toThrow(/not safe/);
    },
  );
});

describe("Codex hook command resolution", () => {
  it("runs the wrapper of the project below the git root, not the root install", () => {
    const home = tmpDir();
    const repo = tmpDir();
    git(repo, home, ["init", "-q"]);
    const sub = path.join(repo, "apps", "api");
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    writeWrapper(repo, "root-wrapper");
    writeWrapper(sub, "sub-wrapper");

    const subCommand = codexNativeNodeCommand(
      WRAPPER,
      codexHookProjectPrefix(sub),
    );
    const rootCommand = codexNativeNodeCommand(
      WRAPPER,
      codexHookProjectPrefix(repo),
    );

    expect(runHookCommand(subCommand, path.join(sub, "src"), home)).toBe(
      "sub-wrapper",
    );
    expect(runHookCommand(rootCommand, path.join(sub, "src"), home)).toBe(
      "root-wrapper",
    );
    expect(runHookCommand(codexNativeNodeCommand(WRAPPER), sub, home)).toBe(
      "root-wrapper",
    );
  });

  it("runs the wrapper of the linked worktree that holds the session", () => {
    const home = tmpDir();
    const repo = tmpDir();
    git(repo, home, ["init", "-q"]);
    writeWrapper(repo, "main-wrapper");
    git(repo, home, ["add", "."]);
    git(repo, home, ["commit", "-q", "-m", "init"]);
    const worktree = path.join(tmpDir(), "wt");
    git(repo, home, ["worktree", "add", "-q", "-b", "wt", worktree]);
    writeWrapper(worktree, "worktree-wrapper");

    expect(
      runHookCommand(codexNativeNodeCommand(WRAPPER), worktree, home),
    ).toBe("worktree-wrapper");
  });
});

describe("Codex hook registration with a project prefix", () => {
  it("replaces an old unprefixed managed command without duplicates", () => {
    const oldCommand = codexNativeNodeCommand(WRAPPER);
    const newCommand = codexNativeNodeCommand(WRAPPER, "apps/api/");
    const existing = JSON.stringify({
      hooks: {
        SessionStart: [
          { matcher: "startup", hooks: [{ type: "command", command: oldCommand }] },
          { hooks: [{ type: "command", command: "echo user" }] },
        ],
      },
    });

    const merged = mergeCodexHookRegistration(existing, {
      event: "SessionStart",
      matcher: "startup",
      command: newCommand,
    });

    expect(merged.status).toBe("create");
    const commands = (
      JSON.parse(merged.content) as {
        hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> };
      }
    ).hooks.SessionStart.flatMap((entry) => entry.hooks.map((h) => h.command));
    expect(commands).toEqual(["echo user", newCommand]);
  });

  it("warns when the command prefix does not match the project location", () => {
    const home = tmpDir();
    const repo = tmpDir();
    git(repo, home, ["init", "-q"]);
    const sub = path.join(repo, "apps", "api");
    fs.mkdirSync(sub, { recursive: true });
    writeWrapper(sub, "sub-wrapper");
    const hooks = (command: string): string =>
      JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command }] }],
        },
      });

    const stale = analyzeCodexHookOwnership(
      hooks(codexNativeNodeCommand(WRAPPER)),
      { projectRoot: sub },
    );
    expect(stale.warnings).toEqual([
      expect.objectContaining({
        kind: "stale-managed-command",
        detail: expect.stringContaining('"apps/api/"'),
      }),
    ]);

    const current = analyzeCodexHookOwnership(
      hooks(codexNativeNodeCommand(WRAPPER, "apps/api/")),
      { projectRoot: sub },
    );
    expect(current.warnings).toEqual([]);

    writeWrapper(repo, "root-wrapper");
    const movedWithWrapper = analyzeCodexHookOwnership(
      hooks(codexNativeNodeCommand(WRAPPER, "apps/api/")),
      { projectRoot: repo },
    );
    expect(movedWithWrapper.warnings).toEqual([
      expect.objectContaining({
        kind: "stale-managed-command",
        detail: expect.stringContaining('resolves "apps/api/"'),
      }),
    ]);
  });
});
