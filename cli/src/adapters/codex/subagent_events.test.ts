import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { repoPath } from "../../util/repo_root.test-support.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-codex-subagent-"));
}

describe("Codex subagent hook events", () => {
  it.each([
    ["work-post-tool-use.mjs", { tool_name: "Bash", tool_use_id: "tool-1" }],
    ["work-user-prompt.mjs", { hook_event_name: "UserPromptSubmit", prompt: "hi" }],
  ])("%s ignores subagent events that carry the parent session ID", (hook, fields) => {
    const projectRoot = tmpDir();
    const marker = path.join(projectRoot, "called");
    const shim = path.join(projectRoot, "shim.mjs");
    fs.writeFileSync(
      shim,
      `#!/usr/bin/env node\nimport fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "called");\n`,
    );
    fs.chmodSync(shim, 0o755);
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      "version: 2\nproject: { name: test }\ntools: [codex]\nfragments: []\nsettings:\n  work_prompt_capture: { preset: bounded }\n",
    );
    const run = (extra: Record<string, unknown>) => {
      const result = spawnSync(
        process.execPath,
        [repoPath(`base/adapters/codex/hooks/${hook}`)],
        {
          cwd: projectRoot,
          env: { ...process.env, ANAMNESIS_BIN: shim },
          input: `${JSON.stringify({ cwd: projectRoot, session_id: "session-1", turn_id: "turn-1", ...fields, ...extra })}\n`,
          encoding: "utf8",
        },
      );
      expect(result.status, result.stderr).toBe(0);
      return fs.existsSync(marker);
    };
    expect(run({ agent_id: "agent-1", agent_type: "worker" })).toBe(false);
    for (const main of [{}, { agent_id: null }, { agent_id: "" }]) {
      expect(run(main)).toBe(true);
      fs.rmSync(marker);
    }
  });
});
