import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readAgentfile } from "../core/agentfile.js";
import {
  CLAUDE_LOCAL_HOOK_RECORD_PATH,
  CLAUDE_LOCAL_SETTINGS_PATH,
} from "../core/claude_local_settings.js";
import { CODEX_PERSONAL_MODE_WARNING } from "../core/codex_native.js";
import { readManifest } from "../core/manifest.js";
import { PERSONAL_EXEC_BLOCK_REASON } from "../core/personal_exec_guard.js";
import { SYSTEM_GRAPH_PATH } from "../core/system_graph_path.js";
import { doctor } from "./doctor.js";
import { init } from "./init.js";
import { update } from "./update.js";

const LIBRARY = process.cwd();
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

function git(project: string, ...args: string[]): string {
  return execFileSync("git", ["-C", project, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function makeGitProject(exclude: string[]): string {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-personal-"));
  git(project, "init", "-q");
  fs.writeFileSync(path.join(project, "AGENTS.md"), "# Shared agents\n");
  fs.writeFileSync(path.join(project, "CLAUDE.md"), "# Shared claude\n");
  fs.appendFileSync(
    path.join(project, ".git", "info", "exclude"),
    exclude.map((line) => `${line}\n`).join(""),
  );
  return project;
}

function readJson(project: string, rel: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(project, rel), "utf8")) as Record<
    string,
    unknown
  >;
}

function hookCommands(settings: Record<string, unknown>): string[] {
  const hooks = (settings["hooks"] ?? {}) as Record<
    string,
    Array<{ hooks?: Array<{ command?: string }> }>
  >;
  return Object.values(hooks).flatMap((groups) =>
    groups.flatMap((group) => (group.hooks ?? []).map((h) => h.command ?? "")),
  );
}

function personalInit(project: string, allowExecAdapters: boolean): ReturnType<typeof init> {
  return init({
    projectRoot: project,
    libraryRoot: LIBRARY,
    dryRun: false,
    allowExecAdapters,
    tools: ["claude-code"],
    noBootstrap: true,
    agentsMdPath: ".anamnesis/AGENTS.md",
    claudeMdPath: "CLAUDE.local.md",
  });
}

const PERSONAL_EXCLUDE = [
  "Agentfile",
  ".anamnesis/",
  "CLAUDE.local.md",
  ".claude/",
];

describe("personal path mode", () => {
  let project: string;

  beforeEach(() => {
    project = makeGitProject(PERSONAL_EXCLUDE);
  });

  it("keeps the system graph under .anamnesis and records it in the Agentfile", () => {
    const result = personalInit(project, false);

    expect(readAgentfile(project).settings?.ontology_file).toBe(
      SYSTEM_GRAPH_PATH.personal,
    );
    expect(result.contextBootstrap).toMatchObject({
      outcome: "written",
      path: SYSTEM_GRAPH_PATH.personal,
    });
    expect(fs.existsSync(path.join(project, SYSTEM_GRAPH_PATH.personal))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(project, SYSTEM_GRAPH_PATH.root))).toBe(false);
    const agents = fs.readFileSync(
      path.join(project, ".anamnesis/AGENTS.md"),
      "utf8",
    );
    expect(agents).toContain("`.anamnesis/system_graph.yaml`(있을 경우)");
    expect(agents).not.toContain("`system_graph.yaml`(있을 경우)");
  });

  it("writes no executable adapters and no Claude settings without --allow-exec-adapters", () => {
    const result = personalInit(project, false);

    expect(fs.existsSync(path.join(project, ".claude"))).toBe(false);
    expect(result.hookRegistrations).toEqual([]);
    expect(result.hookWarnings).toEqual([]);
  });

  it("registers hooks in settings.local.json and leaves settings.json alone", () => {
    const result = personalInit(project, true);

    expect(fs.existsSync(path.join(project, ".claude/settings.json"))).toBe(false);
    const local = readJson(project, CLAUDE_LOCAL_SETTINGS_PATH);
    expect(hookCommands(local)).toContain(
      '"$CLAUDE_PROJECT_DIR"/.claude/hooks/inject-ontology.sh',
    );
    expect(result.hookRegistrations.length).toBeGreaterThan(0);
    const record = readJson(project, CLAUDE_LOCAL_HOOK_RECORD_PATH);
    expect(
      (record["registrations"] as unknown[]).length,
    ).toBe(hookCommands(local).length);
    expect(git(project, "status", "--porcelain")).toBe(
      "?? AGENTS.md\n?? CLAUDE.md\n",
    );
  });

  it("re-applies without changing settings.local.json and keeps user entries", () => {
    personalInit(project, true);
    const localPath = path.join(project, CLAUDE_LOCAL_SETTINGS_PATH);
    const local = readJson(project, CLAUDE_LOCAL_SETTINGS_PATH);
    local["permissions"] = { allow: ["Bash(ls)"] };
    (local["hooks"] as Record<string, unknown[]>)["SessionStart"]!.push({
      hooks: [{ type: "command", command: "echo mine" }],
    });
    fs.writeFileSync(localPath, `${JSON.stringify(local, null, 4)}\n`);
    const before = fs.readFileSync(localPath, "utf8");

    update({
      projectRoot: project,
      libraryRoot: LIBRARY,
      apply: true,
      allowExecAdapters: true,
    });

    expect(fs.readFileSync(localPath, "utf8")).toBe(before);
  });

  it("blocks executable adapters that git does not ignore", () => {
    const loose = makeGitProject(["Agentfile", ".anamnesis/", "CLAUDE.local.md"]);
    const result = personalInit(loose, true);

    const blocked = result.changes.filter(
      (change) =>
        change.target === "file" && change.path.startsWith(".claude/"),
    );
    expect(blocked.length).toBeGreaterThan(0);
    expect(blocked.every((change) => change.status === "blocked")).toBe(true);
    expect(
      blocked.every(
        (change) => change.reason === PERSONAL_EXEC_BLOCK_REASON.notIgnored,
      ),
    ).toBe(true);
    expect(fs.existsSync(path.join(loose, ".claude"))).toBe(false);
    expect(
      readManifest(loose).files.some((file) => file.path.startsWith(".claude/")),
    ).toBe(false);
    expect(result.hookWarnings.join("\n")).toContain(CLAUDE_LOCAL_SETTINGS_PATH);
  });

  it("does not adopt or overwrite git-tracked team files under .claude", () => {
    const team = makeGitProject(["Agentfile", ".anamnesis/", "CLAUDE.local.md"]);
    const differs = ".claude/commands/load-context.md";
    const same = ".claude/commands/handoff-prepare.md";
    const sameContent = fs.readFileSync(
      path.join(LIBRARY, "base/adapters/claude-code/commands/handoff-prepare.md"),
      "utf8",
    );
    fs.mkdirSync(path.join(team, ".claude/commands"), { recursive: true });
    fs.writeFileSync(path.join(team, differs), "team command\n");
    fs.writeFileSync(path.join(team, same), sameContent);
    git(team, "add", differs, same);
    fs.appendFileSync(path.join(team, ".git/info/exclude"), ".claude/\n");

    const result = personalInit(team, true);

    const byPath = new Map(
      result.changes.flatMap((c) => (c.target === "file" ? [[c.path, c]] : [])),
    );
    expect(byPath.get(same)).toMatchObject({
      status: "blocked",
      reason: PERSONAL_EXEC_BLOCK_REASON.tracked,
    });
    expect(byPath.get(differs)?.status).toBe("user-modified");
    expect(fs.readFileSync(path.join(team, differs), "utf8")).toBe(
      "team command\n",
    );
    expect(readManifest(team).files.some((f) => f.path === same)).toBe(false);
    expect(git(team, "status", "--porcelain")).toBe(
      "A  .claude/commands/handoff-prepare.md\nA  .claude/commands/load-context.md\n?? AGENTS.md\n?? CLAUDE.md\n",
    );
  });

  it("skips local registration when the shared settings.json already registers the hook", () => {
    const sharedPath = path.join(project, ".claude/settings.json");
    fs.mkdirSync(path.dirname(sharedPath), { recursive: true });
    const sharedText = `${JSON.stringify(
      {
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: "command",
                  command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/inject-ontology.sh',
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(sharedPath, sharedText);

    const result = personalInit(project, true);

    expect(fs.readFileSync(sharedPath, "utf8")).toBe(sharedText);
    expect(hookCommands(readJson(project, CLAUDE_LOCAL_SETTINGS_PATH))).not.toContain(
      '"$CLAUDE_PROJECT_DIR"/.claude/hooks/inject-ontology.sh',
    );
    expect(result.hookWarnings.join("\n")).toContain(
      ".claude/hooks/inject-ontology.sh",
    );
  });

  it("doctor checks hook registrations in settings.local.json", () => {
    personalInit(project, true);
    const codes = doctor({ projectRoot: project, libraryRoot: LIBRARY }).issues.map(
      (issue) => issue.code,
    );
    expect(codes).not.toContain("hook-registration-missing");

    fs.rmSync(path.join(project, CLAUDE_LOCAL_SETTINGS_PATH));
    const missing = doctor({ projectRoot: project, libraryRoot: LIBRARY }).issues.filter(
      (issue) => issue.code === "hook-registration-missing",
    );
    expect(missing.length).toBeGreaterThan(0);
    expect(missing[0]?.target).toBe(CLAUDE_LOCAL_SETTINGS_PATH);
  });

  it("doctor warns and checks settings.local.json when the shared settings.json is broken", () => {
    personalInit(project, true);
    const sharedPath = path.join(project, ".claude/settings.json");
    fs.writeFileSync(sharedPath, "{ broken");

    const issues = doctor({ projectRoot: project, libraryRoot: LIBRARY }).issues;
    const invalid = issues.filter((issue) => issue.code === "settings-invalid");

    expect(invalid).toEqual([
      expect.objectContaining({
        severity: "warning",
        target: ".claude/settings.json",
      }),
    ]);
    expect(issues.map((issue) => issue.code)).not.toContain(
      "hook-registration-missing",
    );
  });

  it("doctor reports a legacy registration against the file that holds it", () => {
    const sharedPath = path.join(project, ".claude/settings.json");
    fs.mkdirSync(path.dirname(sharedPath), { recursive: true });
    fs.writeFileSync(
      sharedPath,
      `${JSON.stringify({
        hooks: {
          SessionStart: [
            {
              hooks: [
                { type: "command", command: ".claude/hooks/inject-ontology.sh" },
              ],
            },
          ],
        },
      })}\n`,
    );
    personalInit(project, true);

    const legacy = doctor({ projectRoot: project, libraryRoot: LIBRARY }).issues.filter(
      (issue) => issue.code === "hook-registration-legacy",
    );

    expect(legacy).toEqual([
      expect.objectContaining({ target: ".claude/settings.json" }),
    ]);
    expect(legacy[0]?.message).toContain(".claude/settings.json");
  });

  it("does not register Codex native hooks in shared .codex files", () => {
    const result = init({
      projectRoot: project,
      libraryRoot: LIBRARY,
      dryRun: false,
      allowExecAdapters: true,
      tools: ["claude-code", "codex"],
      noBootstrap: true,
      claudeMdPath: "CLAUDE.local.md",
    });

    expect(fs.existsSync(path.join(project, ".codex/hooks.json"))).toBe(false);
    expect(fs.existsSync(path.join(project, ".codex/config.toml"))).toBe(false);
    expect(result.codexHookRegistrations).toEqual([]);
    expect(result.hookWarnings).toContain(CODEX_PERSONAL_MODE_WARNING);

    const issues = doctor({ projectRoot: project, libraryRoot: LIBRARY }).issues;
    const codes = issues.map((issue) => issue.code);
    expect(codes).toContain("codex-hooks-personal-mode");
    expect(codes).not.toContain("codex-hook-registration-missing");
    expect(codes).not.toContain("codex-config-missing");
  });
});

describe("default mode", () => {
  it("keeps the root system graph and the shared settings.json", () => {
    const project = makeGitProject([]);
    const result = init({
      projectRoot: project,
      libraryRoot: LIBRARY,
      dryRun: false,
      allowExecAdapters: true,
      tools: ["claude-code"],
      noBootstrap: true,
    });

    expect(readAgentfile(project).settings?.ontology_file).toBe(
      SYSTEM_GRAPH_PATH.root,
    );
    expect(result.contextBootstrap?.path).toBe(SYSTEM_GRAPH_PATH.root);
    expect(fs.existsSync(path.join(project, SYSTEM_GRAPH_PATH.root))).toBe(true);
    expect(hookCommands(readJson(project, ".claude/settings.json"))).toContain(
      '"$CLAUDE_PROJECT_DIR"/.claude/hooks/inject-ontology.sh',
    );
    expect(fs.existsSync(path.join(project, CLAUDE_LOCAL_SETTINGS_PATH))).toBe(false);
    expect(fs.readFileSync(path.join(project, "AGENTS.md"), "utf8")).toContain(
      "`system_graph.yaml`(있을 경우)",
    );
  });
});
