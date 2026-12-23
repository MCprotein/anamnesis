import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionContextBudget } from "../commands/session_context_budget.js";
import { repoPath } from "../util/repo_root.test-support.js";

const BASH = fs.existsSync("/bin/bash") ? "/bin/bash" : "bash";
const ONTOLOGY = "inject-ontology.sh";
const HANDOFF = "inject-handoff.sh";
const REMINDER = "handoff-reminder.sh";
const LOCALES = ["C", "en_US.UTF-8", "ko_KR.eucKR"];
const INVALID_BYTE = Buffer.from([0xff]);

describe.skipIf(process.platform === "win32")("Claude Code hook locale and paths", () => {
  let tmp: string;
  let project: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-hook-locale-"));
    project = path.join(tmp, "project");
    fs.mkdirSync(project);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function write(rel: string, content: string | Buffer): void {
    const file = path.join(project, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  function git(...args: string[]): void {
    const result = spawnSync("git", args, { cwd: project, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
  }

  function runClaude(hook: string, env: Record<string, string> = {}): string {
    const result = spawnSync(
      BASH,
      [repoPath("base/adapters/claude-code/hooks", hook)],
      {
        cwd: project,
        env: {
          ...process.env,
          ANAMNESIS_SESSION_CONTEXT_MODE: "compact",
          CLAUDE_PROJECT_DIR: project,
          ...env,
        },
        encoding: "utf8",
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  }

  function runCodex(): string {
    const result = spawnSync(
      process.execPath,
      [repoPath("base/adapters/codex/hooks/session-start.mjs")],
      {
        cwd: project,
        env: { ...process.env, ANAMNESIS_SESSION_CONTEXT_MODE: "compact" },
        input: JSON.stringify({ cwd: project, source: "startup" }),
        encoding: "utf8",
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  }

  function section(output: string, title: string): string[] {
    const lines = output.split("\n");
    const start = lines.indexOf(title) + 1;
    expect(start).toBeGreaterThan(0);
    return lines.slice(start, lines.indexOf("", start));
  }

  // comment: a system without the locale acts as C, so this test reads the variable that each tool receives.
  it.each([
    [ONTOLOGY, ["awk", "grep", "sort", "tr"]],
    [HANDOFF, ["awk", "grep", "sort", "tr"]],
    [REMINDER, ["awk", "sed", "sort", "tr"]],
  ])("%s gives every text tool LC_ALL=C", (hook, tools) => {
    if (hook === REMINDER) git("init", "-q");
    write("Agentfile", "settings:\n  max_warm_handoff_archives: 5\n");
    write("system_graph.yaml", "rule: x\n");
    write(".anamnesis/ontology/base.yaml", "rule: y\n");
    write(".anamnesis/handoff/active.md", "## Active tasks\n- .anamnesis/handoff/a.md\n");
    write(".anamnesis/handoff/a.md", "a\n");
    const bin = path.join(tmp, "bin");
    const log = path.join(tmp, "locale.log");
    fs.mkdirSync(bin);
    const folders = (process.env.PATH ?? "").split(path.delimiter);
    for (const tool of tools) {
      const real = folders
        .map((folder) => path.join(folder, tool))
        .find((candidate) => fs.existsSync(candidate));
      expect(real, tool).toBeDefined();
      fs.writeFileSync(
        path.join(bin, tool),
        `#!/bin/sh\nprintf '%s\\n' "${tool} \${LC_ALL-unset}" >> "$LOCALE_LOG"\nexec "${real}" "$@"\n`,
        { mode: 0o755 },
      );
    }
    runClaude(hook, {
      LC_ALL: "en_US.UTF-8",
      LOCALE_LOG: log,
      PATH: [bin, ...folders].join(path.delimiter),
    });
    const calls = new Set(fs.readFileSync(log, "utf8").trimEnd().split("\n"));
    expect([...calls].sort()).toEqual(tools.map((tool) => `${tool} C`));
  });

  it.each(LOCALES)("keeps the handoff summary and archives in locale %s", (locale) => {
    write(
      ".anamnesis/handoff/active.md",
      Buffer.concat([
        Buffer.from("## Current focus\n- 한국어 첫 작업 .anamnesis/handoff/a.md\n- bad "),
        INVALID_BYTE,
        Buffer.from("\n## Active tasks\n- 마지막 작업 😀 .anamnesis/handoff/b.md\n"),
        Buffer.from("- 닫힌 작업 .anamnesis/handoff/closed.md\n"),
      ]),
    );
    write(".anamnesis/handoff/a.md", "a\n");
    write(".anamnesis/handoff/b.md", "b\n");
    write(
      ".anamnesis/handoff/closed.md",
      Buffer.concat([
        Buffer.from("---\ntitle: 끝난 작업 "),
        INVALID_BYTE,
        Buffer.from("\nhandoff_status: closed\n---\n"),
      ]),
    );
    const output = runClaude(HANDOFF, { LC_ALL: locale });
    const pointers = section(output, "Source pointers:").map((line) => line.split(" ")[1]);
    expect(pointers).toEqual([
      ".anamnesis/handoff/active.md",
      ".anamnesis/handoff/a.md",
      ".anamnesis/handoff/b.md",
    ]);
    expect(section(output, "Active task summary:")).toEqual([
      "- 한국어 첫 작업 .anamnesis/handoff/a.md",
      "- bad \uFFFD",
      "- 마지막 작업 😀 .anamnesis/handoff/b.md",
      "- 닫힌 작업 .anamnesis/handoff/closed.md",
    ]);
    expect(output).toContain("--- end of handoff ---");
  });

  it.each(LOCALES)("reads Korean Agentfile comments and worktree paths in locale %s", (locale) => {
    write("Agentfile", "settings:\n  ontology_file: .anamnesis/system_graph.yaml # 한국어 설명\n");
    write("system_graph.yaml", "rule: root\n");
    write(".anamnesis/system_graph.yaml", "rule: personal\n");
    const gitdir = path.join(project, "한글", ".git", "worktrees", "w");
    write("한글/.git/worktrees/w/commondir", "../..\n");
    write("copy/.git", `gitdir: ${gitdir}\n`);
    write("copy/.anamnesis/ontology/base.yaml", "rule: copy\n");
    expect(section(runClaude(ONTOLOGY, { LC_ALL: locale }), "Invariant digest:")).toEqual([
      "- .anamnesis/system_graph.yaml: rule: personal",
    ]);
  });

  // comment: macOS sort -u treats these names as equal in en_US.UTF-8 and dropped the newer file.
  // comment: with core.quotepath=false, git status prints UTF-8 names, and sed failed on them in ko_KR.eucKR.
  it.each(
    LOCALES.flatMap((locale) => ["true", "false"].map((quote) => [locale, quote] as const)),
  )("reminds about every changed Korean file in locale %s, quotepath %s", (locale, quote) => {
    git("init", "-q");
    git("config", "core.quotepath", quote);
    write(".anamnesis/handoff/active.md", "x\n");
    const setTime = (rel: string, day: string): void => {
      const time = new Date(`2026-01-${day}T00:00:00Z`);
      fs.utimesSync(path.join(project, rel), time, time);
    };
    setTime(".anamnesis/handoff/active.md", "02");
    for (const [older, newer] of [
      ["가", "나"],
      ["나", "가"],
    ] as const) {
      write(older, "x\n");
      write(newer, "x\n");
      setTime(older, "01");
      setTime(newer, "03");
      fs.rmSync(path.join(project, ".git/anamnesis"), { recursive: true, force: true });
      const output = runClaude(REMINDER, {
        LC_ALL: locale,
        ANAMNESIS_HANDOFF_REMINDER: "1",
        CODEX_PROJECT_DIR: "",
      });
      expect(output, `${newer} is newer`).toContain("3 uncommitted change(s)");
    }
  });

  it("reads a CRLF handoff like an LF handoff", () => {
    const archives = ["a", "b", "closed"].map((name) => `.anamnesis/handoff/${name}.md`);
    const active = `## Current focus\n- 첫 작업 ${archives[0]}\n## Active tasks\n- 다음 작업 ${archives[1]}\n- 닫힌 작업 ${archives[2]}\n## Recently completed\n- 끝\n`;
    const crlf = (text: string): string => text.replaceAll("\n", "\r\n");
    write(archives[0]!, "a\r\n");
    write(archives[1]!, "b\r\n");
    write(archives[2]!, crlf("---\nhandoff_status: closed\n---\n"));
    write(".anamnesis/handoff/active.md", crlf(active));
    const output = runClaude(HANDOFF);
    expect(section(output, "Active task summary:")).toEqual([
      `- 첫 작업 ${archives[0]}`,
      `- 다음 작업 ${archives[1]}`,
      `- 닫힌 작업 ${archives[2]}`,
    ]);
    expect(section(output, "Source pointers:").map((line) => line.split(" ")[1])).toEqual([
      ".anamnesis/handoff/active.md",
      archives[0],
      archives[1],
    ]);
  });

  it.each([
    ["is named build", "build", ""],
    ["is named dist", "dist", ""],
    ["is named venv", "venv", ""],
    ["ends with a slash", "p", "/"],
    ["ends with two slashes", "build", "//"],
    ["is a symbolic link", "link", ""],
    ["is a symbolic link that ends with a slash", "link", "/"],
  ])("finds the ontology when the project root %s", (_, name, suffix) => {
    const root = path.join(tmp, name);
    if (name === "link") {
      fs.symlinkSync(project, root);
    } else {
      fs.mkdirSync(root);
      project = root;
    }
    write("system_graph.yaml", "rule: graph\n");
    write(".anamnesis/ontology/base.yaml", "rule: base\n");
    write("packages/app/.anamnesis/ontology/app.yaml", "rule: app\n");
    write("packages/build/.anamnesis/ontology/skip.yaml", "rule: skip\n");
    // comment: the root can be a linked worktree. Only worktrees below the root are excluded.
    write("main.git/worktrees/w/commondir", "../..\n");
    write(".git", `gitdir: ${path.join(project, "main.git/worktrees/w")}\n`);
    write("trees/copy/.git", "gitdir: ../../main.git/worktrees/w\n");
    write("trees/copy/.anamnesis/ontology/base.yaml", "rule: copy\n");
    const files = [
      "system_graph.yaml",
      ".anamnesis/ontology/base.yaml",
      "packages/app/.anamnesis/ontology/app.yaml",
    ];
    const env = { CLAUDE_PROJECT_DIR: root + suffix };
    const compact = runClaude(ONTOLOGY, env);
    expect(section(compact, "Source pointers:").map((line) => line.split(" ")[1])).toEqual(files);
    expect(section(compact, "Invariant digest:")).toEqual([
      `- ${files[0]}: rule: graph`,
      `- ${files[1]}: rule: base`,
      `- ${files[2]}: rule: app`,
    ]);
    const full = runClaude(ONTOLOGY, { ...env, ANAMNESIS_SESSION_CONTEXT_MODE: "full" });
    expect(full.match(/^--- .+ ---$/gmu)).toEqual([
      `--- ${files[0]} (user-managed) ---`,
      `--- ${files[1]} ---`,
      `--- ${files[2]} ---`,
    ]);
  });

  it("selects the same rules in Claude Code, Codex and the CLI budget", () => {
    // comment: ICU, UTF-16 and UTF-8 byte order each sort these names differently.
    const folders = ["😀", "\uFF5E", "가 나", "b", "a-b", "a b", "a", "Z"];
    for (const folder of folders) {
      write(`${folder}/.anamnesis/ontology/s.yaml`, "rule: 1\nrule: 2\nrule: 3\n");
    }
    write(".anamnesis/ontology/base.yaml", "rule: 1\n");
    const ordered = [
      ".anamnesis/ontology/base.yaml",
      ...["Z", "a b", "a-b", "a", "b", "가 나", "\uFF5E", "😀"].map(
        (folder) => `${folder}/.anamnesis/ontology/s.yaml`,
      ),
    ];
    const digest = [
      `- ${ordered[0]}: rule: 1`,
      ...ordered.slice(1).flatMap((file) => [1, 2, 3].map((n) => `- ${file}: rule: ${n}`)),
    ].slice(0, 12);
    const pointerPaths = (output: string): string[] =>
      output.split("\n").flatMap((line) => /^- (.+) \(\d+ bytes/u.exec(line)?.[1] ?? []);

    const claude = runClaude(ONTOLOGY, { LC_ALL: "en_US.UTF-8" });
    const codex = runCodex();
    expect(pointerPaths(codex)).toEqual(ordered);
    expect(section(codex, "Invariant digest:")).toEqual(digest);
    expect(sessionContextBudget({ projectRoot: project }).sources.map((s) => s.path)).toEqual(
      ordered,
    );
    expect(section(claude, "Invariant digest:")).toEqual(digest);
    expect(section(claude, "Source pointers:")).toEqual(
      ordered.map((file, index) =>
        index === 0
          ? `- ${file} (managed ontology slice; 8 bytes, 1 lines)`
          : `- ${file} (managed ontology slice; 24 bytes, 3 lines)`,
      ),
    );
  });

  it.each([
    [ONTOLOGY, "compact"],
    [ONTOLOGY, "full"],
    [HANDOFF, "compact"],
    [HANDOFF, "full"],
  ])("%s prints relative paths in %s mode when the root has glob characters", (hook, mode) => {
    project = path.join(tmp, "한글 p[1]*?");
    fs.mkdirSync(project);
    write("system_graph.yaml", "rule: x\n");
    write(".anamnesis/ontology/base.yaml", "rule: y\n");
    write(".anamnesis/handoff/active.md", "## Active tasks\n- .anamnesis/handoff/a.md\n");
    write(".anamnesis/handoff/a.md", "a\n");
    const output = runClaude(hook, { ANAMNESIS_SESSION_CONTEXT_MODE: mode });
    expect(output).not.toContain(tmp);
    for (const file of hook === ONTOLOGY
      ? ["system_graph.yaml", ".anamnesis/ontology/base.yaml"]
      : [".anamnesis/handoff/active.md", ".anamnesis/handoff/a.md"]) {
      expect(output).toContain(file);
    }
  });
});
