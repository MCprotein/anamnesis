import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

const REPO = process.cwd();

describe("session hooks read the personal system graph first", () => {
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

  it("Claude Code inject-ontology.sh", () => {
    if (process.platform === "win32") return;
    const hook = path.join(REPO, "base/adapters/claude-code/hooks/inject-ontology.sh");

    const compact = spawnSync("bash", [hook], {
      cwd: projectRoot,
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectRoot },
      encoding: "utf8",
    });
    expect(compact.status).toBe(0);
    expect(compact.stdout).toContain(
      "- .anamnesis/system_graph.yaml (user-managed top-level ontology;",
    );
    expect(compact.stdout).not.toContain("- system_graph.yaml (");

    const full = spawnSync("bash", [hook], {
      cwd: projectRoot,
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: projectRoot,
        ANAMNESIS_SESSION_CONTEXT_MODE: "full",
      },
      encoding: "utf8",
    });
    expect(full.status).toBe(0);
    expect(full.stdout).toContain(
      "--- .anamnesis/system_graph.yaml (user-managed) ---",
    );
    expect(full.stdout).toContain("project: personal");
    expect(full.stdout).not.toContain("project: shared");
  });

  it("Codex session-start.mjs", () => {
    const hook = path.join(REPO, "base/adapters/codex/hooks/session-start.mjs");

    const full = spawnSync(process.execPath, [hook], {
      cwd: projectRoot,
      input: JSON.stringify({ cwd: projectRoot, hook_event_name: "SessionStart" }),
      env: { ...process.env, ANAMNESIS_SESSION_CONTEXT_MODE: "full" },
      encoding: "utf8",
    });
    expect(full.status).toBe(0);
    const context =
      (
        JSON.parse(full.stdout) as {
          hookSpecificOutput?: { additionalContext?: string };
        }
      ).hookSpecificOutput?.additionalContext ?? "";
    expect(context).toContain("--- .anamnesis/system_graph.yaml (user-managed) ---");
    expect(context).toContain("project: personal");
    expect(context).not.toContain("project: shared");
  });
});
