import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { repoPath } from "../../util/repo_root.test-support.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-compact-resume-"));
}

describe("Claude compaction recovery hook", () => {
  it("restores Work after a Claude compaction with only source and session_id", () => {
    const projectRoot = tmpDir();
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    const marker = path.join(projectRoot, "ran");
    fs.writeFileSync(
      shimPath,
      [
        "#!/usr/bin/env node",
        'import fs from "node:fs";',
        "const chunks = [];",
        "for await (const chunk of process.stdin) chunks.push(chunk);",
        `fs.appendFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(" ") + "|" + Buffer.concat(chunks).toString("utf8"));`,
        'process.stdout.write(process.env.SHIM_OUTPUT ?? "restored Work\\n");',
        "",
      ].join("\n"),
      "utf8",
    );
    fs.chmodSync(shimPath, 0o755);
    const run = (payload: Record<string, unknown>, output?: string) => {
      const result = spawnSync(
        process.execPath,
        [repoPath("base/adapters/claude-code/hooks/work-compact-resume.mjs")],
        {
          cwd: projectRoot,
          env: {
            ...process.env,
            ANAMNESIS_BIN: shimPath,
            ...(output === undefined ? {} : { SHIM_OUTPUT: output }),
          },
          input: `${JSON.stringify({ cwd: projectRoot, transcript_path: "/PRIVATE", ...payload })}\n`,
          encoding: "utf8",
        },
      );
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };

    for (const ignored of [
      { source: "startup", session_id: "session-c" },
      { source: "compact" },
      { source: "compact", session_id: "session-c", agent_id: "agent-1" },
    ]) {
      expect(run(ignored)).toBe("");
    }
    expect(fs.existsSync(marker)).toBe(false);

    const compact = { source: "compact", session_id: "session-c" };
    expect(JSON.parse(run(compact))).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: "restored Work",
      },
    });
    expect(fs.readFileSync(marker, "utf8")).toBe(
      `work hook-session-start --client claude-code|${JSON.stringify(compact)}\n`,
    );
    expect(run(compact, "x".repeat(8_001))).toBe("");
    expect(run(compact, "")).toBe("");
  });
});
