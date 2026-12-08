import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FragmentDefinition } from "../../core/fragments.js";
import type { RenderContext } from "../../core/render.js";
import { repoPath } from "../../util/repo_root.test-support.js";
import { executableHookRenderer } from "./executable_hook.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

function install(projectRoot: string, name: string): string {
  const installed = path.join(projectRoot, ".anamnesis", "codex-native-hooks", name);
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.copyFileSync(repoPath("base/adapters/codex/hooks", name), installed);
  return installed;
}

function writeProjectData(root: string, label: string): void {
  const ontology = path.join(root, ".anamnesis", "ontology", `${label}-only.yaml`);
  fs.mkdirSync(path.dirname(ontology), { recursive: true });
  fs.writeFileSync(ontology, `name: ${label}-ontology\n`);
  const active = path.join(root, ".anamnesis", "handoff", "active.md");
  fs.mkdirSync(path.dirname(active), { recursive: true });
  fs.writeFileSync(active, `# Active handoff\n\n${label}-handoff-marker\n`);
}

function writeCursor(root: string, sessionId: string): void {
  const digest = createHash("sha256")
    .update(`codex\0${sessionId}`, "utf8")
    .digest("hex");
  const cursor = path.join(root, ".anamnesis", "work-cursors", `hook_${digest}.yaml`);
  fs.mkdirSync(path.dirname(cursor), { recursive: true });
  fs.writeFileSync(cursor, "{}\n");
}

function installFakeCli(root: string, marker: string): void {
  const bin = path.join(root, "node_modules", ".bin", "anamnesis");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, `#!/bin/sh\necho "ran $(pwd -P)" >> '${marker}'\n`);
  fs.chmodSync(bin, 0o755);
}

function run(
  hook: string,
  cwd: string,
  payload: Record<string, unknown>,
): { stdout: string; stderr: string; status: number | null } {
  const home = tempDir("anamnesis-hook-root-home-");
  const result = spawnSync(process.execPath, [hook], {
    cwd,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: home,
      ANAMNESIS_HOME: home,
      ANAMNESIS_SESSION_CONTEXT_MODE: "full",
      CODEX_PROJECT_DIR: String(payload.cwd ?? cwd),
    },
    input: `${JSON.stringify(payload)}\n`,
    encoding: "utf8",
    timeout: 20_000,
  });
  return { stdout: result.stdout, stderr: result.stderr, status: result.status };
}

function listTree(root: string): string[] {
  return fs
    .readdirSync(root, { recursive: true })
    .map((entry) => String(entry))
    .sort();
}

describe("Codex native hooks use the installed project as their data folder", () => {
  it("session-start reads the installed project's ontology and handoff from a sub-folder or another repository", () => {
    const project = tempDir("anamnesis-hook-root-project-");
    const outside = tempDir("anamnesis-hook-root-outside-");
    writeProjectData(project, "project");
    writeProjectData(outside, "outside");
    const sub = path.join(project, "src", "deep");
    fs.mkdirSync(sub, { recursive: true });
    const hook = install(project, "session-start.mjs");

    for (const payloadCwd of [sub, outside]) {
      const result = run(hook, sub, {
        cwd: payloadCwd,
        hook_event_name: "SessionStart",
        source: "startup",
        session_id: "session-1",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("project-only.yaml");
      expect(result.stdout).toContain("project-handoff-marker");
      expect(result.stdout).not.toContain("outside-only.yaml");
      expect(result.stdout).not.toContain("outside-handoff-marker");
    }
  });

  it("user-prompt reads the installed project's Agentfile from a sub-folder session", () => {
    const project = tempDir("anamnesis-hook-root-project-");
    fs.writeFileSync(
      path.join(project, "Agentfile"),
      "version: 2\nproject: { name: test }\ntools: [codex]\nfragments: []\nsettings:\n  work_prompt_capture: { preset: bounded }\n",
    );
    const sub = path.join(project, "src");
    fs.mkdirSync(sub);
    const marker = path.join(project, "cli-ran");
    installFakeCli(project, marker);
    const hook = install(project, "work-user-prompt.mjs");

    const result = run(hook, sub, {
      cwd: sub,
      hook_event_name: "UserPromptSubmit",
      session_id: "session-1",
      turn_id: "turn-1",
      prompt: "hello",
    });

    expect(result.status, result.stderr).toBe(0);
    const lines = fs.readFileSync(marker, "utf8").trim().split("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toBe(`ran ${project}`);
    expect(fs.existsSync(path.join(sub, ".anamnesis"))).toBe(false);
  });

  it("post-tool-use ignores a cursor in another repository and records into the installed project", () => {
    const project = tempDir("anamnesis-hook-root-project-");
    const outside = tempDir("anamnesis-hook-root-outside-");
    writeCursor(outside, "session-1");
    const outsideBefore = listTree(outside);
    const marker = path.join(project, "cli-ran");
    installFakeCli(project, marker);
    const hook = install(project, "work-post-tool-use.mjs");
    const payload = {
      cwd: outside,
      session_id: "session-1",
      turn_id: "turn-1",
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_use_id: "tool-1",
    };

    const skipped = run(hook, project, payload);
    expect(skipped.status, skipped.stderr).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(listTree(outside)).toEqual(outsideBefore);

    writeCursor(project, "session-1");
    const recorded = run(hook, project, payload);
    expect(recorded.status, recorded.stderr).toBe(0);
    expect(fs.readFileSync(marker, "utf8")).toBe(`ran ${project}\n`);
    expect(listTree(outside)).toEqual(outsideBefore);
  });

  it("bridge gives targets inside the project as project-relative paths and others as absolute paths", () => {
    const fragmentDir = tempDir("anamnesis-hook-root-fragment-");
    const hookSource = path.join(fragmentDir, "adapters/claude-code/hooks/x.sh");
    fs.mkdirSync(path.dirname(hookSource), { recursive: true });
    fs.writeFileSync(
      hookSource,
      '#!/bin/bash\nprintf "%s\\n" "$CLAUDE_TOOL_FILE_PATH" >> "$CLAUDE_PROJECT_DIR/targets"\n',
    );
    const linkParent = tempDir("anamnesis-hook-root-link-");
    const project = path.join(linkParent, "project-link");
    fs.symlinkSync(tempDir("anamnesis-hook-root-project-"), project);
    const realProject = fs.realpathSync(project);
    const outside = tempDir("anamnesis-hook-root-outside-");
    const shared = path.join(outside, "shared.yaml");
    fs.writeFileSync(shared, "a: 1\n");
    fs.symlinkSync(shared, path.join(realProject, "linked.yaml"));
    const fragment: FragmentDefinition = {
      id: "myfrag",
      version: 1,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };
    const context: RenderContext = {
      fragment,
      fragmentDir,
      projectRoot: realProject,
      scopePath: ".",
      settings: {
        ontology_file: "system_graph.yaml",
        agents_md_path: "AGENTS.md",
        claude_md_path: "CLAUDE.md",
      },
      params: {},
    };
    const actions = executableHookRenderer.plan(
      {
        type: "executable_hook",
        event: "PostToolUse:Edit",
        source: "adapters/claude-code/hooks/x.sh",
        adapters_supported: ["codex"],
      },
      context,
    );
    for (const action of actions) {
      if (action.kind !== "file") continue;
      const target = path.join(realProject, action.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, action.content, "utf8");
      if (action.mode) fs.chmodSync(target, action.mode);
    }
    const hook = path.join(
      realProject,
      ".anamnesis/codex-native-hooks/myfrag-PostToolUse-Edit-x.mjs",
    );
    const cases: Array<{ cwd: string; file: string; expected: string }> = [
      { cwd: project, file: "..foo", expected: "..foo" },
      { cwd: project, file: path.join(project, "abs.txt"), expected: "abs.txt" },
      { cwd: project, file: "linked.yaml", expected: "linked.yaml" },
      { cwd: project, file: "../x.txt", expected: path.join(path.dirname(realProject), "x.txt") },
      { cwd: project, file: ".", expected: realProject },
      { cwd: outside, file: "o.txt", expected: path.join(outside, "o.txt") },
    ];

    for (const item of cases) {
      const result = run(hook, realProject, {
        cwd: item.cwd,
        hook_event_name: "PostToolUse",
        tool_name: "Edit",
        tool_input: { file_path: item.file },
      });
      expect(result.status, result.stderr).toBe(0);
    }

    expect(
      fs.readFileSync(path.join(realProject, "targets"), "utf8").trim().split("\n"),
    ).toEqual(cases.map((item) => item.expected));
  });
});
