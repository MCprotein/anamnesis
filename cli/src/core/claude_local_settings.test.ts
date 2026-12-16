import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CLAUDE_LOCAL_HOOK_RECORD_PATH,
  CLAUDE_LOCAL_SETTINGS_PATH,
  clearLocalHookRegistrations,
  syncClaudeHookRegistrations,
  syncLocalHookRegistrations,
} from "./claude_local_settings.js";
import {
  PERSONAL_EXEC_BLOCK_REASON,
  personalPathBlockReasons,
} from "./personal_exec_guard.js";
import type { HookRegistration } from "./settings.js";
import { pathsNotIgnoredByGit } from "./git_ignore_check.js";

const START: HookRegistration = {
  event: "SessionStart",
  command: ".claude/hooks/start.sh",
};
const EDIT: HookRegistration = {
  event: "PostToolUse",
  matcher: "Edit",
  command: ".claude/hooks/edit.sh",
};
const START_CMD = '"$CLAUDE_PROJECT_DIR"/.claude/hooks/start.sh';
const EDIT_CMD = '"$CLAUDE_PROJECT_DIR"/.claude/hooks/edit.sh';

const GIT_ENV_KEYS = [
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "XDG_CONFIG_HOME",
] as const;
const savedGitEnv = new Map<string, string | undefined>();

// comment: the developer's global git excludes often ignore .claude/settings.local.json, which would hide the not-ignored case.
beforeAll(() => {
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-gitenv-"));
  const emptyConfig = path.join(isolated, "gitconfig");
  fs.writeFileSync(emptyConfig, "");
  for (const key of GIT_ENV_KEYS) savedGitEnv.set(key, process.env[key]);
  process.env["GIT_CONFIG_GLOBAL"] = emptyConfig;
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  process.env["XDG_CONFIG_HOME"] = isolated;
});

afterAll(() => {
  for (const key of GIT_ENV_KEYS) {
    const value = savedGitEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function makeRepo(exclude: string[]): string {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-local-"));
  execFileSync("git", ["-C", project, "init", "-q"]);
  fs.appendFileSync(
    path.join(project, ".git/info/exclude"),
    exclude.map((line) => `${line}\n`).join(""),
  );
  return project;
}

function localPath(project: string): string {
  return path.join(project, CLAUDE_LOCAL_SETTINGS_PATH);
}

function writeLocal(project: string, value: unknown, indent = 2): void {
  fs.mkdirSync(path.dirname(localPath(project)), { recursive: true });
  fs.writeFileSync(localPath(project), `${JSON.stringify(value, null, indent)}\n`);
}

function readLocal(project: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(localPath(project), "utf8")) as Record<
    string,
    unknown
  >;
}

function recordCommands(project: string): string[] {
  const record = JSON.parse(
    fs.readFileSync(path.join(project, CLAUDE_LOCAL_HOOK_RECORD_PATH), "utf8"),
  ) as { registrations: Array<{ command: string }> };
  return record.registrations.map((entry) => entry.command).sort();
}

describe("settings.local.json hook registration", () => {
  let project: string;

  beforeEach(() => {
    project = makeRepo([".claude/", ".anamnesis/"]);
  });

  it("adds hooks, keeps user keys and indent, and records only its own entries", () => {
    writeLocal(
      project,
      {
        permissions: { allow: ["Bash(ls)"] },
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: "echo mine" }] }],
        },
      },
      4,
    );

    const result = syncLocalHookRegistrations(project, [START, EDIT]);

    expect(result.warnings).toEqual([]);
    expect(result.results.map((r) => r.status)).toEqual(["create", "create"]);
    const text = fs.readFileSync(localPath(project), "utf8");
    expect(text).toContain('\n    "permissions"');
    const local = readLocal(project);
    expect(local["permissions"]).toEqual({ allow: ["Bash(ls)"] });
    expect(JSON.stringify(local["hooks"])).toContain("echo mine");
    expect(recordCommands(project)).toEqual([EDIT_CMD, START_CMD].sort());
  });

  it("does not rewrite files on a second run", () => {
    syncLocalHookRegistrations(project, [START, EDIT]);
    const before = fs.readFileSync(localPath(project), "utf8");
    const recordBefore = fs.statSync(
      path.join(project, CLAUDE_LOCAL_HOOK_RECORD_PATH),
    ).mtimeMs;

    const result = syncLocalHookRegistrations(project, [START, EDIT]);

    expect(result.results.map((r) => r.status)).toEqual(["noop", "noop"]);
    expect(fs.readFileSync(localPath(project), "utf8")).toBe(before);
    expect(
      fs.statSync(path.join(project, CLAUDE_LOCAL_HOOK_RECORD_PATH)).mtimeMs,
    ).toBe(recordBefore);
  });

  it("removes only recorded entries that are no longer wanted", () => {
    syncLocalHookRegistrations(project, [START, EDIT]);
    const local = readLocal(project);
    const hooks = local["hooks"] as Record<string, unknown[]>;
    hooks["PostToolUse"]!.push({
      matcher: "Write",
      hooks: [{ type: "command", command: EDIT_CMD }],
    });
    writeLocal(project, local);

    const result = syncLocalHookRegistrations(project, [START]);

    expect(result.removed.map((e) => e.command)).toEqual([EDIT_CMD]);
    const after = readLocal(project)["hooks"] as Record<
      string,
      Array<{ matcher?: string }>
    >;
    expect(after["PostToolUse"]).toEqual([
      { matcher: "Write", hooks: [{ type: "command", command: EDIT_CMD }] },
    ]);
    expect(recordCommands(project)).toEqual([START_CMD]);
  });

  it("drops the hooks key it emptied but keeps other keys", () => {
    writeLocal(project, { permissions: { allow: [] } });
    syncLocalHookRegistrations(project, [START]);

    syncLocalHookRegistrations(project, []);

    expect(readLocal(project)).toEqual({ permissions: { allow: [] } });
  });

  it("does not take over a matching entry the user wrote before", () => {
    writeLocal(project, {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: START_CMD }] }],
      },
    });

    syncLocalHookRegistrations(project, [START]);
    syncLocalHookRegistrations(project, []);

    expect(JSON.stringify(readLocal(project))).toContain("start.sh");
  });

  it("keeps the recorded entry of a user-modified hook", () => {
    syncLocalHookRegistrations(project, [START]);

    syncLocalHookRegistrations(project, [{ ...START, migrateOnly: true }]);

    expect(JSON.stringify(readLocal(project))).toContain("start.sh");
    expect(recordCommands(project)).toEqual([START_CMD]);
  });

  it("skips hooks the shared settings.json already registers", () => {
    fs.mkdirSync(path.join(project, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(project, ".claude/settings.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: START_CMD }] }],
        },
      }),
    );

    const result = syncLocalHookRegistrations(project, [START, EDIT]);

    expect(result.warnings.join("\n")).toContain(".claude/hooks/start.sh");
    expect(JSON.stringify(readLocal(project))).not.toContain("start.sh");
    expect(recordCommands(project)).toEqual([EDIT_CMD]);
  });

  it("changes nothing when the record cannot be read", () => {
    syncLocalHookRegistrations(project, [START, EDIT]);
    fs.writeFileSync(path.join(project, CLAUDE_LOCAL_HOOK_RECORD_PATH), "{");
    const before = fs.readFileSync(localPath(project), "utf8");

    const result = syncLocalHookRegistrations(project, []);

    expect(result.warnings.join("\n")).toContain(CLAUDE_LOCAL_HOOK_RECORD_PATH);
    expect(fs.readFileSync(localPath(project), "utf8")).toBe(before);
  });

  it("changes nothing when settings.local.json is not valid JSON", () => {
    fs.mkdirSync(path.join(project, ".claude"), { recursive: true });
    fs.writeFileSync(localPath(project), "{ broken");

    const result = syncLocalHookRegistrations(project, [START]);

    expect(result.warnings.join("\n")).toContain("could not be parsed");
    expect(fs.readFileSync(localPath(project), "utf8")).toBe("{ broken");
    expect(fs.existsSync(path.join(project, CLAUDE_LOCAL_HOOK_RECORD_PATH))).toBe(
      false,
    );
  });

  it("refuses to write settings.local.json that git does not ignore", () => {
    const loose = makeRepo([".anamnesis/"]);

    const result = syncLocalHookRegistrations(loose, [START]);

    expect(result.warnings.join("\n")).toContain(
      PERSONAL_EXEC_BLOCK_REASON.notIgnored,
    );
    expect(fs.existsSync(localPath(loose))).toBe(false);
  });

  it("clears its own entries when the project leaves personal path mode", () => {
    writeLocal(project, { permissions: { allow: ["Bash(ls)"] } });
    syncLocalHookRegistrations(project, [START, EDIT]);

    const result = clearLocalHookRegistrations(project);

    expect(result.removed).toHaveLength(2);
    expect(readLocal(project)).toEqual({ permissions: { allow: ["Bash(ls)"] } });
    expect(fs.existsSync(path.join(project, CLAUDE_LOCAL_HOOK_RECORD_PATH))).toBe(
      false,
    );
  });

  it("does not touch settings.local.json in personal mode without the exec flag", () => {
    syncLocalHookRegistrations(project, [START]);
    const before = fs.readFileSync(localPath(project), "utf8");

    syncClaudeHookRegistrations(project, [], {
      personal: true,
      allowExecAdapters: false,
    });

    expect(fs.readFileSync(localPath(project), "utf8")).toBe(before);
  });

  it("uses the shared settings.json in default mode", () => {
    const result = syncClaudeHookRegistrations(project, [START], {
      personal: false,
      allowExecAdapters: true,
    });

    expect(result.results.map((r) => r.status)).toEqual(["create"]);
    expect(
      fs.readFileSync(path.join(project, ".claude/settings.json"), "utf8"),
    ).toContain("start.sh");
    expect(fs.existsSync(localPath(project))).toBe(false);
  });
});

describe("personal path block reasons", () => {
  it("blocks every path outside a git repository", () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-nogit-"));
    expect(personalPathBlockReasons(plain, [".claude/hooks/x.sh"])).toEqual(
      new Map([[".claude/hooks/x.sh", PERSONAL_EXEC_BLOCK_REASON.notGit]]),
    );
  });

  it("blocks paths when the git ignore check fails, such as a symlinked .claude", () => {
    if (process.platform === "win32") return;
    const project = makeRepo([".claude/"]);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-dotclaude-"));
    fs.symlinkSync(outside, path.join(project, ".claude"));
    const rel = CLAUDE_LOCAL_SETTINGS_PATH;

    expect(pathsNotIgnoredByGit(project, [rel])).toEqual([]);
    expect(pathsNotIgnoredByGit(project, [rel], { failClosed: true })).toEqual([
      rel,
    ]);
    expect(personalPathBlockReasons(project, [rel]).has(rel)).toBe(true);
    const result = syncLocalHookRegistrations(project, [START]);
    expect(result.warnings.join("\n")).toContain("hooks were not registered");
    expect(fs.existsSync(path.join(outside, "settings.local.json"))).toBe(false);
  });

  it("does not block an ignored, untracked path", () => {
    const project = makeRepo([".claude/"]);
    expect(
      personalPathBlockReasons(project, [CLAUDE_LOCAL_SETTINGS_PATH]).size,
    ).toBe(0);
  });
});
