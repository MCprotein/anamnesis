import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CLAUDE_HOOK = path.join(REPO, "base/adapters/claude-code/hooks/inject-ontology.sh");
const CODEX_HOOK = path.join(REPO, "base/adapters/codex/hooks/session-start.mjs");

const GRAPH_CASE = {
  personal: {
    agentfile: "settings:\n  ontology_file: .anamnesis/system_graph.yaml\n",
    expectedPath: ".anamnesis/system_graph.yaml",
    expectedBody: "project: personal",
    otherBody: "project: shared",
  },
  defaultMode: {
    agentfile: "settings:\n  ontology_file: system_graph.yaml\n",
    expectedPath: "system_graph.yaml",
    expectedBody: "project: shared",
    otherBody: "project: personal",
  },
  noSetting: {
    agentfile: undefined,
    expectedPath: "system_graph.yaml",
    expectedBody: "project: shared",
    otherBody: "project: personal",
  },
} as const;

function runClaudeHook(projectRoot: string, mode: string): string {
  const result = spawnSync("bash", [CLAUDE_HOOK], {
    cwd: projectRoot,
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: projectRoot,
      ANAMNESIS_SESSION_CONTEXT_MODE: mode,
    },
    encoding: "utf8",
  });
  expect(result.status).toBe(0);
  return result.stdout;
}

function runCodexHook(projectRoot: string): string {
  const result = spawnSync(process.execPath, [CODEX_HOOK], {
    cwd: projectRoot,
    input: JSON.stringify({ cwd: projectRoot, hook_event_name: "SessionStart" }),
    env: { ...process.env, ANAMNESIS_SESSION_CONTEXT_MODE: "full" },
    encoding: "utf8",
  });
  expect(result.status).toBe(0);
  return (
    (
      JSON.parse(result.stdout) as {
        hookSpecificOutput?: { additionalContext?: string };
      }
    ).hookSpecificOutput?.additionalContext ?? ""
  );
}

describe("session hooks read the system graph in the CLI order", () => {
  let projectRoot: string;

  beforeEach(() => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-graph-hook-"));
    fs.mkdirSync(path.join(projectRoot, ".anamnesis"), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, ".anamnesis/system_graph.yaml"),
      "project: personal\n",
    );
    fs.writeFileSync(
      path.join(projectRoot, "system_graph.yaml"),
      "project: shared\n",
    );
  });

  afterEach(() => {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  for (const [name, graphCase] of Object.entries(GRAPH_CASE)) {
    it(`Claude Code inject-ontology.sh (${name})`, () => {
      if (process.platform === "win32") return;
      if (graphCase.agentfile !== undefined) {
        fs.writeFileSync(path.join(projectRoot, "Agentfile"), graphCase.agentfile);
      }

      const compact = runClaudeHook(projectRoot, "compact");
      expect(compact).toContain(
        `- ${graphCase.expectedPath} (user-managed top-level ontology;`,
      );

      const full = runClaudeHook(projectRoot, "full");
      expect(full).toContain(`--- ${graphCase.expectedPath} (user-managed) ---`);
      expect(full).toContain(graphCase.expectedBody);
      expect(full).not.toContain(graphCase.otherBody);
    });

    it(`Codex session-start.mjs (${name})`, () => {
      if (graphCase.agentfile !== undefined) {
        fs.writeFileSync(path.join(projectRoot, "Agentfile"), graphCase.agentfile);
      }

      const context = runCodexHook(projectRoot);
      expect(context).toContain(`--- ${graphCase.expectedPath} (user-managed) ---`);
      expect(context).toContain(graphCase.expectedBody);
      expect(context).not.toContain(graphCase.otherBody);
    });
  }

  it("falls back to the other location when the configured file is missing", () => {
    if (process.platform === "win32") return;
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      GRAPH_CASE.personal.agentfile,
    );
    fs.rmSync(path.join(projectRoot, ".anamnesis/system_graph.yaml"));

    expect(runClaudeHook(projectRoot, "full")).toContain(
      "--- system_graph.yaml (user-managed) ---",
    );
    expect(runCodexHook(projectRoot)).toContain(
      "--- system_graph.yaml (user-managed) ---",
    );
  });
});
