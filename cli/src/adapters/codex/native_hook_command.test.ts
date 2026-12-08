import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexNativeNodeCommand } from "../../core/codex_native.js";
import type { FragmentDefinition } from "../../core/fragments.js";
import { type RenderContext, RenderError } from "../../core/render.js";
import { executableHookRenderer } from "./executable_hook.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function makeContext(
  fragmentDir: string,
  fragment: FragmentDefinition,
  projectRoot: string,
): RenderContext {
  return {
    fragment,
    fragmentDir,
    projectRoot,
    scopePath: ".",
    settings: {
      ontology_file: "system_graph.yaml",
      agents_md_path: "AGENTS.md",
      claude_md_path: "CLAUDE.md",
    },
    params: {},
  };
}

const baseFragment: FragmentDefinition = {
  id: "base",
  version: 9,
  requires: [],
  conflicts: [],
  owns: [],
  capabilities: [],
};

const sessionStartHook = {
  type: "executable_hook" as const,
  event: "SessionStart",
  source: "adapters/claude-code/hooks/inject-ontology.sh",
  adapters_supported: ["codex"],
};

describe("Codex native hook command registration", () => {
  let fragmentDir: string;

  beforeEach(() => {
    fragmentDir = tmpDir("anamnesis-codex-command-fragment-");
    fs.mkdirSync(path.join(fragmentDir, "adapters/claude-code/hooks"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(fragmentDir, "adapters/codex/hooks"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/claude-code/hooks/inject-ontology.sh"),
      "#!/bin/bash\necho ontology\n",
    );
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/codex/hooks/session-start.mjs"),
      "console.log('{}');\n",
    );
  });

  it("registers the project folder below the git root in the native hook command", () => {
    const repo = tmpDir("anamnesis-codex-prefix-repo-");
    expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
    const projectRoot = path.join(repo, "services", "api");
    fs.mkdirSync(projectRoot, { recursive: true });

    const actions = executableHookRenderer.plan(
      sessionStartHook,
      makeContext(fragmentDir, baseFragment, projectRoot),
    );

    const wrapper = actions.find(
      (a) =>
        a.kind === "file" &&
        a.path === ".anamnesis/codex-native-hooks/session-start.mjs",
    );
    expect(wrapper?.kind === "file" ? wrapper.codexHook?.command : null).toBe(
      codexNativeNodeCommand(
        ".anamnesis/codex-native-hooks/session-start.mjs",
        "services/api/",
      ),
    );
  });

  it("refuses a project folder whose path breaks the quoted hook command", () => {
    const repo = tmpDir("anamnesis-codex-prefix-repo-");
    expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
    const unsafeRoot = path.join(repo, "a'b");
    fs.mkdirSync(unsafeRoot);

    expect(() =>
      executableHookRenderer.plan(
        sessionStartHook,
        makeContext(fragmentDir, baseFragment, unsafeRoot),
      ),
    ).toThrow(RenderError);
  });
});
