import { describe, it, expect, beforeEach } from "vitest";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { executableHookRenderer } from "./executable_hook.js";
import { RenderError, type RenderContext } from "../../core/render.js";
import type { FragmentDefinition } from "../../core/fragments.js";
import { repoPath } from "../../util/repo_root.test-support.js";
import { sha256 } from "../../util/hash.js";
import {
  checkpointSessionKey,
  checkpointSessionPath,
  markBriefingToolUse,
  markWakeDue,
  newCheckpointSessionState,
  writeBriefingPending,
  writeCheckpointSessionState,
} from "../../core/checkpoint_state.js";
import { CHECKPOINT_CLIENT_KEY } from "../../commands/checkpoint_hook.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-hook-"));
}

function claudeAgentfile(settings: string): string {
  const body = settings
    .trimEnd()
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
  return `version: 2\nproject: { name: test }\ntools: [claude-code]\nfragments: []\nsettings:\n${body}\n`;
}

function claudeFlowAgentfile(settings: string): string {
  return `{version: 2, project: {name: test}, tools: [claude-code], fragments: [], settings: {${settings}}}\n`;
}

const ENABLE_CAPTURE_POLICY_PROBE =
  'if (process.argv.slice(2).join(" ").startsWith("work hook-policy-probe ")) { process.stdout.write(JSON.stringify({ schema_version: "anamnesis.work-prompt-policy-probe.v1", capture_enabled: true }) + "\\n"); process.exit(0); }';

const DISABLE_CAPTURE_POLICY_PROBE =
  'if (process.argv.slice(2).join(" ").startsWith("work hook-policy-probe ")) { process.stdout.write(JSON.stringify({ schema_version: "anamnesis.work-prompt-policy-probe.v1", capture_enabled: false }) + "\\n"); process.exit(0); }';

function makeContext(
  fragmentDir: string,
  fragment: FragmentDefinition = {
    id: "prisma",
    version: 1,
    requires: [],
    conflicts: [],
    owns: [],
    capabilities: [
      {
        type: "executable_hook",
        event: "PostToolUse:Edit",
        source: "adapters/claude-code/hooks/prisma-validate.sh",
        adapters_supported: ["claude-code"],
      },
    ],
  },
): RenderContext {
  return {
    fragment,
    fragmentDir,
    projectRoot: "/tmp/project",
    settings: {
      ontology_file: "system_graph.yaml",
      agents_md_path: "AGENTS.md",
      claude_md_path: "CLAUDE.md",
    },
    params: {},
  };
}

describe("executableHookRenderer (claude-code)", () => {
  let fragmentDir: string;
  const hookPath = "adapters/claude-code/hooks/prisma-validate.sh";

  beforeEach(() => {
    fragmentDir = tmpDir();
    fs.mkdirSync(path.join(fragmentDir, "adapters/claude-code/hooks"), {
      recursive: true,
    });
  });

  it("emits FileAction to .claude/hooks/<basename> with mode 0o755", () => {
    fs.writeFileSync(
      path.join(fragmentDir, hookPath),
      "#!/bin/bash\necho hi\n",
    );
    const actions = executableHookRenderer.plan(
      {
        type: "executable_hook",
        event: "PostToolUse:Edit",
        source: hookPath,
        adapters_supported: ["claude-code"],
      },
      makeContext(fragmentDir),
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]!.kind).toBe("file");
    if (actions[0]!.kind === "file") {
      expect(actions[0]!.path).toBe(".claude/hooks/prisma-validate.sh");
      expect(actions[0]!.mode).toBe(0o755);
      expect(actions[0]!.content).toContain("#!/bin/bash");
      expect(actions[0]!.sideEffects).toEqual(["local-write"]);
    }
  });

  it("propagates declared hook side effects", () => {
    fs.writeFileSync(
      path.join(fragmentDir, hookPath),
      "#!/bin/bash\necho hi\n",
    );
    const actions = executableHookRenderer.plan(
      {
        type: "executable_hook",
        event: "PostToolUse:Edit",
        source: hookPath,
        adapters_supported: ["claude-code"],
        side_effects: ["read-only", "git-hook"],
      },
      makeContext(fragmentDir),
    );
    expect(actions[0]?.kind).toBe("file");
    if (actions[0]?.kind === "file") {
      expect(actions[0].sideEffects).toEqual(["read-only", "git-hook"]);
    }
  });

  it("registers the base Work hook for UserPromptSubmit", () => {
    const workHookPath = "adapters/claude-code/hooks/work-briefing.sh";
    fs.writeFileSync(path.join(fragmentDir, workHookPath), "#!/bin/bash\n");
    const fragment: FragmentDefinition = {
      id: "base",
      version: 21,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };

    const actions = executableHookRenderer.plan(
      {
        type: "executable_hook",
        event: "UserPromptSubmit",
        source: workHookPath,
        adapters_supported: ["claude-code"],
        side_effects: ["local-write"],
      },
      makeContext(fragmentDir, fragment),
    );

    expect(actions).toHaveLength(1);
    expect(actions[0]?.kind).toBe("file");
    if (actions[0]?.kind === "file") {
      expect(actions[0].path).toBe(".claude/hooks/work-briefing.sh");
      expect(actions[0].settingsHook).toEqual({ event: "UserPromptSubmit" });
    }
  });

  it("registers the base Work safe-boundary hook for PostToolBatch", () => {
    const hookPath = "adapters/claude-code/hooks/work-post-tool-batch.mjs";
    fs.writeFileSync(path.join(fragmentDir, hookPath), "#!/usr/bin/env node\n");
    const fragment: FragmentDefinition = {
      id: "base",
      version: 22,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };
    const actions = executableHookRenderer.plan(
      {
        type: "executable_hook",
        event: "PostToolBatch",
        source: hookPath,
        adapters_supported: ["claude-code"],
        side_effects: ["local-write"],
      },
      makeContext(fragmentDir, fragment),
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]?.kind).toBe("file");
    if (actions[0]?.kind === "file") {
      expect(actions[0].path).toBe(
        ".claude/hooks/work-post-tool-batch.mjs",
      );
      expect(actions[0].settingsHook).toEqual({ event: "PostToolBatch" });
    }
  });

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

  it("sanitizes Claude PostToolBatch and filters read-only calls", () => {
    const projectRoot = tmpDir();
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    const hook = repoPath("base/adapters/claude-code/hooks/work-post-tool-batch.mjs");
    fs.writeFileSync(
      shimPath,
      [
        "#!/usr/bin/env node",
        "const chunks = [];",
        "for await (const chunk of process.stdin) chunks.push(chunk);",
        "const input = Buffer.concat(chunks).toString('utf8');",
        'if (process.argv.slice(2).join(" ") !== "work hook-post-tool-use --client claude-code") process.exit(41);',
        'if (input.includes("PRIVATE") || input.includes("transcript")) process.exit(42);',
        'const value = JSON.parse(input);',
        'if (JSON.stringify(value) !== JSON.stringify({session_id:"session-c",prompt_id:"prompt-c",events:[{tool_name:"Edit",tool_use_id:"edit-1"},{tool_name:"Agent",tool_use_id:"agent-1"}]})) process.exit(43);',
        'process.stdout.write("claude boundary briefing\\n");',
        "",
      ].join("\n"),
      "utf8",
    );
    fs.chmodSync(shimPath, 0o755);
    const result = spawnSync(process.execPath, [hook], {
      cwd: projectRoot,
      env: { ...process.env, ANAMNESIS_BIN: shimPath, ANAMNESIS_HOME: tmpDir() },
      input: `${JSON.stringify({
        cwd: projectRoot,
        session_id: "session-c",
        prompt_id: "prompt-c",
        transcript_path: "/PRIVATE/transcript",
        tool_calls: [
          { tool_name: "Read", tool_use_id: "read-1", tool_input: "PRIVATE" },
          { tool_name: "Edit", tool_use_id: "edit-1", tool_response: "PRIVATE" },
          { tool_name: "Agent", tool_use_id: "agent-1", tool_input: "PRIVATE" },
        ],
      })}\n`,
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PostToolBatch",
        additionalContext: "claude boundary briefing\n",
      },
    });
  });

  it("skips Claude subagent and read-only batches without launching the CLI", () => {
    const hook = repoPath("base/adapters/claude-code/hooks/work-post-tool-batch.mjs");
    for (const payload of [
      {
        agent_id: "child-1",
        tool_calls: [{ tool_name: "Edit", tool_use_id: "edit-1" }],
      },
      { tool_calls: [{ tool_name: "Read", tool_use_id: "read-1" }] },
    ]) {
      const result = spawnSync(process.execPath, [hook], {
        env: { ...process.env, ANAMNESIS_BIN: "/must/not/run" },
        input: `${JSON.stringify(payload)}\n`,
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
    }
  });

  it("skips Claude batches with missing stable IDs before launching the CLI", () => {
    const hook = repoPath("base/adapters/claude-code/hooks/work-post-tool-batch.mjs");
    for (const payload of [
      {
        session_id: "session-c",
        tool_calls: [{ tool_name: "Edit", tool_use_id: "edit-1" }],
      },
      {
        session_id: "session-c",
        prompt_id: "prompt-c",
        tool_calls: [{ tool_name: "Edit", tool_use_id: "" }],
      },
    ]) {
      const result = spawnSync(process.execPath, [hook], {
        env: { ...process.env, ANAMNESIS_BIN: "/must/not/run" },
        input: `${JSON.stringify(payload)}\n`,
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
    }
  });

  it("skips an unlinked Claude session before resolving the foreground CLI", () => {
    const projectRoot = tmpDir();
    const binDir = path.join(projectRoot, "bin");
    const marker = path.join(projectRoot, "unexpected-cli-call");
    fs.mkdirSync(binDir);
    const shim = path.join(binDir, "anamnesis");
    fs.writeFileSync(
      shim,
      `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 0\n`,
      "utf8",
    );
    fs.chmodSync(shim, 0o755);
    const hook = repoPath("base/adapters/claude-code/hooks/work-post-tool-batch.mjs");
    const result = spawnSync(process.execPath, [hook], {
      cwd: projectRoot,
      env: { ...process.env, PATH: binDir, ANAMNESIS_HOME: tmpDir() },
      input: `${JSON.stringify({
        cwd: projectRoot,
        session_id: "unlinked-session",
        prompt_id: "prompt-1",
        tool_calls: [{ tool_name: "Edit", tool_use_id: "edit-1" }],
      })}\n`,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("routes a read-only Claude batch to the checkpoint CLI when a policy names checkpoint", () => {
    const projectRoot = tmpDir();
    const home = tmpDir();
    fs.writeFileSync(path.join(home, "settings.yaml"), "checkpoint:\n  prompt: Check now.\n");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      shimPath,
      [
        "#!/usr/bin/env node",
        "const chunks = [];",
        "for await (const chunk of process.stdin) chunks.push(chunk);",
        'if (process.argv.slice(2).join(" ") !== "checkpoint hook-post-tool-batch --client claude-code") process.exit(41);',
        "if (process.env.FORCE_COLOR !== undefined || process.env.NO_COLOR !== \"1\") process.exit(44);",
        "const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));",
        'if (JSON.stringify(value) !== JSON.stringify({session_id:"session-k",prompt_id:"prompt-k",events:[],checkpoint_tool_tracking:true})) process.exit(43);',
        'process.stdout.write("checkpoint context\\n");',
        "",
      ].join("\n"),
      "utf8",
    );
    fs.chmodSync(shimPath, 0o755);
    const hook = repoPath("base/adapters/claude-code/hooks/work-post-tool-batch.mjs");
    const result = spawnSync(process.execPath, [hook], {
      cwd: projectRoot,
      env: {
        ...process.env,
        ANAMNESIS_BIN: shimPath,
        ANAMNESIS_HOME: home,
        FORCE_COLOR: "1",
      },
      input: `${JSON.stringify({
        cwd: projectRoot,
        session_id: "session-k",
        prompt_id: "prompt-k",
        tool_calls: [{ tool_name: "Read", tool_use_id: "read-1" }],
      })}\n`,
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PostToolBatch",
        additionalContext: "checkpoint context\n",
      },
    });
  });

  it("sends only a checkpoint_only_batch flag when every call is an anamnesis checkpoint command", () => {
    const projectRoot = tmpDir();
    const home = tmpDir();
    fs.writeFileSync(path.join(home, "settings.yaml"), "checkpoint:\n  prompt: Check now.\n");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    const seen = path.join(projectRoot, "seen.json");
    fs.writeFileSync(
      shimPath,
      [
        "#!/usr/bin/env node",
        "import { writeFileSync } from 'node:fs';",
        "const chunks = [];",
        "for await (const chunk of process.stdin) chunks.push(chunk);",
        `writeFileSync(${JSON.stringify(seen)}, Buffer.concat(chunks).toString('utf8'));`,
        "",
      ].join("\n"),
      "utf8",
    );
    fs.chmodSync(shimPath, 0o755);
    const hook = repoPath("base/adapters/claude-code/hooks/work-post-tool-batch.mjs");
    const forwarded = (commands: Array<{ tool_name: string; command?: string }>) => {
      fs.rmSync(seen, { force: true });
      const result = spawnSync(process.execPath, [hook], {
        cwd: projectRoot,
        env: { ...process.env, ANAMNESIS_BIN: shimPath, ANAMNESIS_HOME: home },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "session-w",
          prompt_id: "prompt-w",
          tool_calls: commands.map((item, index) => ({
            tool_name: item.tool_name,
            tool_use_id: `call-${index}`,
            tool_input: item.command === undefined ? {} : { command: item.command },
          })),
        })}\n`,
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      const text = fs.readFileSync(seen, "utf8");
      for (const item of commands) {
        if (item.command !== undefined) expect(text).not.toContain(item.command);
      }
      expect(text).not.toContain("tool_input");
      return JSON.parse(text) as Record<string, unknown>;
    };
    for (const command of [
      "anamnesis checkpoint wait --session 'session-w'",
      "/usr/local/bin/anamnesis checkpoint wait --for PT5M",
      "npx -y @mcprotein/anamnesis checkpoint show",
      "node /repo/cli/dist/index.js checkpoint wait",
      "npx tsx cli/src/index.ts checkpoint pause",
    ]) {
      expect(forwarded([{ tool_name: "Bash", command }]).checkpoint_only_batch).toBe(true);
    }
    for (const calls of [
      [{ tool_name: "Bash", command: "anamnesis checkpoint wait && git status" }],
      [{ tool_name: "Bash", command: "anamnesis checkpoint wait; ls" }],
      [{ tool_name: "Bash", command: "anamnesis checkpoint show > out.txt" }],
      [{ tool_name: "Bash", command: "anamnesis status" }],
      [{ tool_name: "Bash", command: "echo anamnesis checkpoint wait" }],
      [
        { tool_name: "Bash", command: "anamnesis checkpoint wait" },
        { tool_name: "Read" },
      ],
    ]) {
      expect(forwarded(calls)).not.toHaveProperty("checkpoint_only_batch");
    }
  });

  it("sends the checkpoint CLI only this session's transcript path, never the content", () => {
    const projectRoot = tmpDir();
    const home = tmpDir();
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    const seen = path.join(projectRoot, "seen.json");
    fs.writeFileSync(
      shimPath,
      [
        "#!/usr/bin/env node",
        "import { writeFileSync } from 'node:fs';",
        "const chunks = [];",
        "for await (const chunk of process.stdin) chunks.push(chunk);",
        `writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), input: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));`,
        "",
      ].join("\n"),
      "utf8",
    );
    fs.chmodSync(shimPath, 0o755);
    const hook = repoPath("base/adapters/claude-code/hooks/work-post-tool-batch.mjs");
    const own = path.join(projectRoot, "projects", "session-t.jsonl");
    const forwarded = (transcriptPath: unknown) => {
      fs.rmSync(seen, { force: true });
      const result = spawnSync(process.execPath, [hook], {
        cwd: projectRoot,
        env: { ...process.env, ANAMNESIS_BIN: shimPath, ANAMNESIS_HOME: home },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "session-t",
          prompt_id: "prompt-t",
          transcript_path: transcriptPath,
          tool_calls: [{ tool_name: "Edit", tool_use_id: "edit-1", tool_input: "PRIVATE" }],
        })}\n`,
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(fs.readFileSync(seen, "utf8")) as {
        args: string[];
        input: Record<string, unknown>;
      };
    };
    const workOnly = forwarded(own);
    expect(workOnly.args).toEqual(["work", "hook-post-tool-use", "--client", "claude-code"]);
    expect(JSON.stringify(workOnly.input)).not.toContain("jsonl");
    fs.writeFileSync(path.join(home, "settings.yaml"), "checkpoint:\n  prompt: Check now.\n");
    const checkpoint = forwarded(own);
    expect(checkpoint.args).toEqual([
      "checkpoint",
      "hook-post-tool-batch",
      "--client",
      "claude-code",
    ]);
    expect(checkpoint.input.checkpoint_transcript_path).toBe(own);
    expect(JSON.stringify(checkpoint.input)).not.toContain("PRIVATE");
    for (const rejected of [
      "projects/session-t.jsonl",
      path.join(projectRoot, "other.jsonl"),
      path.join(projectRoot, "session-t.jsonl.bak"),
      `${projectRoot}/a\nb/session-t.jsonl`,
      42,
    ]) {
      expect(forwarded(rejected).input).not.toHaveProperty("checkpoint_transcript_path");
    }
  });

  it("runs the checkpoint CLI on the next batch after a wake marks the check due", () => {
    const projectRoot = tmpDir();
    const home = tmpDir();
    fs.writeFileSync(path.join(home, "settings.yaml"), "checkpoint:\n  prompt: Check now.\n");
    const binDir = path.join(projectRoot, "bin");
    const marker = path.join(projectRoot, "cli-called");
    fs.mkdirSync(binDir);
    fs.writeFileSync(
      path.join(binDir, "anamnesis"),
      `#!/bin/sh\n/usr/bin/touch ${JSON.stringify(marker)}\nexit 0\n`,
      "utf8",
    );
    fs.chmodSync(path.join(binDir, "anamnesis"), 0o755);
    const stateRoot = path.join(fs.realpathSync(projectRoot), ".anamnesis");
    const key = checkpointSessionKey(CHECKPOINT_CLIENT_KEY, "session-d");
    const now = Date.now();
    const at = (offset: number) => new Date(now + offset).toISOString();
    const old = new Date(now - 3_600_000);
    fs.utimesSync(path.join(home, "settings.yaml"), old, old);
    const waiting = {
      ...newCheckpointSessionState(at(-600_000)),
      session_id: "session-d",
      checked_at: at(-60_000),
      last_checkpoint_at: at(-60_000),
      next_probe_at: at(1_200_000),
    };
    writeCheckpointSessionState(stateRoot, key, waiting);
    const hook = repoPath("base/adapters/claude-code/hooks/work-post-tool-batch.mjs");
    const run = () =>
      spawnSync(process.execPath, [hook], {
        cwd: projectRoot,
        env: { ...process.env, PATH: binDir, ANAMNESIS_HOME: home },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "session-d",
          prompt_id: "prompt-d",
          tool_calls: [{ tool_name: "Read", tool_use_id: "read-1" }],
        })}\n`,
        encoding: "utf8",
      });
    expect(run().status).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    writeCheckpointSessionState(
      stateRoot,
      key,
      markWakeDue(waiting, {
        now: at(-1_000),
        progress: { fingerprint: "f", partial: false },
        start_progress: { fingerprint: "f", partial: false },
      }),
    );
    expect(run().status).toBe(0);
    expect(fs.existsSync(marker)).toBe(true);
  });

  it("skips the checkpoint CLI while the session's next probe is in the future", () => {
    const projectRoot = tmpDir();
    const home = tmpDir();
    fs.writeFileSync(path.join(home, "settings.yaml"), "checkpoint:\n  prompt: Check now.\n");
    const binDir = path.join(projectRoot, "bin");
    const marker = path.join(projectRoot, "unexpected-cli-call");
    fs.mkdirSync(binDir);
    fs.writeFileSync(
      path.join(binDir, "anamnesis"),
      `#!/bin/sh\n/usr/bin/touch ${JSON.stringify(marker)}\nexit 0\n`,
      "utf8",
    );
    fs.chmodSync(path.join(binDir, "anamnesis"), 0o755);
    const digest = createHash("sha256")
      .update("claude\0session-p", "utf8")
      .digest("hex");
    const stateDir = path.join(fs.realpathSync(projectRoot), ".anamnesis", "checkpoints");
    fs.mkdirSync(stateDir, { recursive: true });
    const statePath = path.join(stateDir, `session-${digest}.json`);
    const now = Date.now();
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        checked_at: new Date(now + 1_000).toISOString(),
        next_probe_at: new Date(now + 600_000).toISOString(),
      }),
    );
    const hook = repoPath("base/adapters/claude-code/hooks/work-post-tool-batch.mjs");
    const run = () =>
      spawnSync(process.execPath, [hook], {
        cwd: projectRoot,
        env: { ...process.env, PATH: binDir, ANAMNESIS_HOME: home },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "session-p",
          prompt_id: "prompt-p",
          tool_calls: [{ tool_name: "Read", tool_use_id: "read-1" }],
        })}\n`,
        encoding: "utf8",
      });
    expect(run().status).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        checked_at: new Date(now - 600_000).toISOString(),
        next_probe_at: new Date(now - 1_000).toISOString(),
      }),
    );
    expect(run().status).toBe(0);
    expect(fs.existsSync(marker)).toBe(true);
  });

  it("runs the checkpoint CLI before the next probe only while this turn's report check waits for a tool call", () => {
    const projectRoot = tmpDir();
    const home = tmpDir();
    fs.writeFileSync(path.join(home, "settings.yaml"), "checkpoint:\n  prompt: Check now.\n");
    const binDir = path.join(projectRoot, "bin");
    const marker = path.join(projectRoot, "cli-call");
    fs.mkdirSync(binDir);
    fs.writeFileSync(
      path.join(binDir, "anamnesis"),
      `#!/bin/sh\n/usr/bin/touch ${JSON.stringify(marker)}\nexit 0\n`,
      "utf8",
    );
    fs.chmodSync(path.join(binDir, "anamnesis"), 0o755);
    const digest = createHash("sha256")
      .update("claude\0session-e", "utf8")
      .digest("hex");
    const stateDir = path.join(fs.realpathSync(projectRoot), ".anamnesis", "checkpoints");
    fs.mkdirSync(stateDir, { recursive: true });
    const now = Date.now();
    fs.writeFileSync(
      path.join(stateDir, `session-${digest}.json`),
      JSON.stringify({
        checked_at: new Date(now + 1_000).toISOString(),
        next_probe_at: new Date(now + 600_000).toISOString(),
      }),
    );
    const turnOf = (prompt: string): string =>
      `sha256:${createHash("sha256").update(prompt, "utf8").digest("hex")}`;
    const pendingPath = path.join(stateDir, `briefing-${digest}.json`);
    const hook = repoPath("base/adapters/claude-code/hooks/work-post-tool-batch.mjs");
    for (const [pending, launched] of [
      [{ turn: turnOf("prompt-e"), tool_after_injection: false }, true],
      [{ turn: turnOf("prompt-e"), tool_after_injection: true }, false],
      [{ turn: turnOf("prompt-e") }, false],
      [{ turn: turnOf("other-prompt"), tool_after_injection: false }, false],
    ] as const) {
      fs.rmSync(marker, { force: true });
      fs.writeFileSync(
        pendingPath,
        JSON.stringify({ injected_at: new Date(now).toISOString(), ...pending }),
      );
      const result = spawnSync(process.execPath, [hook], {
        cwd: projectRoot,
        env: { ...process.env, PATH: binDir, ANAMNESIS_HOME: home },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "session-e",
          prompt_id: "prompt-e",
          tool_calls: [{ tool_name: "Read", tool_use_id: "read-1" }],
        })}\n`,
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(fs.existsSync(marker)).toBe(launched);
    }
  });

  it("reads the turn hash that the CLI writes for a waiting report check", () => {
    const projectRoot = tmpDir();
    const home = tmpDir();
    fs.writeFileSync(path.join(home, "settings.yaml"), "checkpoint:\n  prompt: Check now.\n");
    const binDir = path.join(projectRoot, "bin");
    const marker = path.join(projectRoot, "cli-call");
    fs.mkdirSync(binDir);
    fs.writeFileSync(
      path.join(binDir, "anamnesis"),
      `#!/bin/sh\n/usr/bin/touch ${JSON.stringify(marker)}\nexit 0\n`,
      "utf8",
    );
    fs.chmodSync(path.join(binDir, "anamnesis"), 0o755);
    const stateRoot = path.join(fs.realpathSync(projectRoot), ".anamnesis");
    const key = checkpointSessionKey(CHECKPOINT_CLIENT_KEY, "session-c");
    const now = Date.now();
    writeBriefingPending(stateRoot, key, {
      turn: sha256("prompt-c"),
      injected_at: new Date(now).toISOString(),
      tool_after_injection: false,
    });
    fs.writeFileSync(
      checkpointSessionPath(stateRoot, key),
      JSON.stringify({
        checked_at: new Date(now + 1_000).toISOString(),
        next_probe_at: new Date(now + 600_000).toISOString(),
      }),
    );
    const hook = repoPath("base/adapters/claude-code/hooks/work-post-tool-batch.mjs");
    const run = () =>
      spawnSync(process.execPath, [hook], {
        cwd: projectRoot,
        env: { ...process.env, PATH: binDir, ANAMNESIS_HOME: home },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "session-c",
          prompt_id: "prompt-c",
          tool_calls: [{ tool_name: "Read", tool_use_id: "read-1" }],
        })}\n`,
        encoding: "utf8",
      });
    expect(run().status).toBe(0);
    expect(fs.existsSync(marker)).toBe(true);
    expect(markBriefingToolUse(stateRoot, key, sha256("prompt-c"))).toBe(true);
    fs.rmSync(marker, { force: true });
    expect(run().status).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("fails open and UI-silent when the Claude boundary CLI is unavailable", () => {
    const projectRoot = tmpDir();
    const hook = repoPath("base/adapters/claude-code/hooks/work-post-tool-batch.mjs");
    const result = spawnSync(process.execPath, [hook], {
      cwd: projectRoot,
      env: { CLAUDE_PROJECT_DIR: projectRoot, PATH: "" },
      input: `${JSON.stringify({
        session_id: "session-c",
        prompt_id: "prompt-c",
        tool_calls: [{ tool_name: "Write", tool_use_id: "write-1" }],
      })}\n`,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });

  it("forwards exact Claude stdin bytes for quoted flow-map capture policy", () => {
    const projectRoot = tmpDir();
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    const hook = repoPath("base/adapters/claude-code/hooks/work-briefing.sh");
    const input = Buffer.from(
      `${JSON.stringify({
        cwd: projectRoot,
        hook_event_name: "UserPromptSubmit",
        session_id: "session-claude-1",
        prompt: "exact prompt bytes",
        prompt_id: "prompt-claude-1",
      })}\n`,
      "utf8",
    );
    fs.writeFileSync(
      shimPath,
      [
        "#!/usr/bin/env node",
        ENABLE_CAPTURE_POLICY_PROBE,
        "const chunks = [];",
        "for await (const chunk of process.stdin) chunks.push(chunk);",
        "const input = Buffer.concat(chunks);",
        'if (process.argv.slice(2).join(" ") !== "work hook-user-prompt --client claude-code") process.exit(41);',
        'if (input.toString("base64") !== process.env.EXPECTED_INPUT_BASE64) process.exit(42);',
        'process.stdout.write("claude briefing\\n");',
        "",
      ].join("\n"),
      "utf8",
    );
    fs.chmodSync(shimPath, 0o755);
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      claudeFlowAgentfile('"work_prompt_capture": { "preset": "bounded" }'),
    );

    const result = spawnSync("bash", [hook], {
      cwd: projectRoot,
      env: {
        ...process.env,
        ANAMNESIS_BIN: shimPath,
        ANAMNESIS_NODE: process.execPath,
        CLAUDE_PROJECT_DIR: projectRoot,
        EXPECTED_INPUT_BASE64: input.toString("base64"),
      },
      input,
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("claude briefing\n");
  });

  it("defers quoted flow-map reconciliation policy to the Work CLI", () => {
    const projectRoot = tmpDir();
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      shimPath,
      `#!${process.execPath}\nprocess.stdout.write("reconciliation briefing\\n");\n`,
    );
    fs.chmodSync(shimPath, 0o755);
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      claudeFlowAgentfile(
        '"work_policy": { "reconciliation": { "preset": "custom" } }',
      ),
    );

    const result = spawnSync(
      "bash",
      [repoPath("base/adapters/claude-code/hooks/work-briefing.sh")],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          ANAMNESIS_BIN: shimPath,
          ANAMNESIS_NODE: process.execPath,
        },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "reconciliation-session",
          prompt_id: "reconciliation-prompt",
          prompt: "private reconciliation prompt",
        })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("reconciliation briefing\n");
  });

  it("uses a built anamnesis source checkout when no installed CLI exists", () => {
    const projectRoot = tmpDir();
    const checkoutBin = path.join(projectRoot, "cli/dist/index.js");
    fs.mkdirSync(path.dirname(checkoutBin), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, "package.json"),
      JSON.stringify({ name: "@mcprotein/anamnesis" }),
    );
    fs.writeFileSync(
      checkoutBin,
      `#!${process.execPath}\n${ENABLE_CAPTURE_POLICY_PROBE}\nprocess.stdout.write("checkout briefing\\n");\n`,
    );
    fs.chmodSync(checkoutBin, 0o755);
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      claudeAgentfile("work_prompt_capture: { preset: bounded }"),
    );

    const result = spawnSync(
      "bash",
      [repoPath("base/adapters/claude-code/hooks/work-briefing.sh")],
      {
        cwd: projectRoot,
        env: {
          CLAUDE_PROJECT_DIR: projectRoot,
          ANAMNESIS_NODE: process.execPath,
          PATH: "/usr/bin:/bin",
        },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "checkout-session",
          prompt_id: "checkout-prompt",
          prompt: "checkout",
        })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("checkout briefing\n");
  });

  it("fails open without leaking Claude Work command stderr or prompt", () => {
    const projectRoot = tmpDir();
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    const hook = repoPath("base/adapters/claude-code/hooks/work-briefing.sh");
    const input = `${JSON.stringify({
      cwd: projectRoot,
      hook_event_name: "UserPromptSubmit",
      session_id: "failure-session",
      prompt_id: "failure-prompt",
      prompt: "claude private failure sentinel",
    })}\n`;
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      claudeAgentfile("work_prompt_capture:\n  preset: bounded"),
    );
    fs.writeFileSync(
      shimPath,
      [
        "#!/usr/bin/env node",
        ENABLE_CAPTURE_POLICY_PROBE,
        'process.stderr.write("child failure detail: claude private failure sentinel\\n");',
        "process.exit(23);",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.chmodSync(shimPath, 0o755);

    const result = spawnSync("bash", [hook], {
      cwd: projectRoot,
      env: {
        ...process.env,
        ANAMNESIS_BIN: shimPath,
        ANAMNESIS_NODE: process.execPath,
        CLAUDE_PROJECT_DIR: projectRoot,
      },
      input,
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("command failed");
    expect(result.stderr).not.toContain("child failure detail");
    expect(result.stderr).not.toContain("claude private failure sentinel");
  });

  it("does not start the Work CLI for a clear default-off unlinked Claude prompt", () => {
    const projectRoot = tmpDir();
    const marker = path.join(projectRoot, "invoked");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      shimPath,
      `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n`,
    );
    fs.chmodSync(shimPath, 0o755);
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      claudeFlowAgentfile('"work_prompt_capture": { "preset": "off" }'),
    );

    const result = spawnSync(
      "bash",
      [repoPath("base/adapters/claude-code/hooks/work-briefing.sh")],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          ANAMNESIS_BIN: shimPath,
          ANAMNESIS_NODE: process.execPath,
        },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "off-claude-session",
          prompt_id: "off-claude-prompt",
          prompt: "must not be forwarded",
        })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("fails closed before forwarding prompts for ambiguous capture policies", () => {
    const cases = [
      {
        name: "unknown preset",
        files: {
          Agentfile: claudeAgentfile("work_prompt_capture:\n  preset: typo"),
        },
      },
      {
        name: "unknown capture field",
        files: {
          Agentfile: claudeAgentfile(
            "work_prompt_capture:\n  preset: bounded\n  unexpected: true",
          ),
        },
      },
      {
        name: "wrong nesting",
        files: {
          Agentfile:
            "version: 2\nproject: { name: test }\ntools: [claude-code]\nfragments: []\nsettings: {}\nwork_prompt_capture:\n  preset: bounded\n",
        },
      },
      {
        name: "duplicate capture keys",
        files: {
          Agentfile: claudeAgentfile(
            "work_prompt_capture:\n  preset: bounded\nwork_prompt_capture:\n  preset: bounded",
          ),
        },
      },
      {
        name: "duplicate settings keys",
        files: {
          Agentfile:
            "version: 2\nproject: { name: test }\ntools: [claude-code]\nfragments: []\nsettings:\n  ontology_file: system_graph.yaml\nsettings:\n  work_prompt_capture:\n    preset: bounded\n",
        },
      },
      {
        name: "duplicate version keys",
        files: {
          Agentfile:
            "version: 2\nversion: 2\nproject: { name: test }\ntools: [claude-code]\nfragments: []\nsettings:\n  work_prompt_capture:\n    preset: bounded\n",
        },
      },
      {
        name: "quoted version",
        files: {
          Agentfile:
            'version: "2"\nproject: { name: test }\ntools: [claude-code]\nfragments: []\nsettings:\n  work_prompt_capture:\n    preset: bounded\n',
        },
      },
      {
        name: "nested settings",
        files: {
          Agentfile:
            "version: 2\nproject:\n  name: test\n  settings:\n    work_prompt_capture:\n      preset: bounded\ntools: [claude-code]\nfragments: []\n",
        },
      },
      {
        name: "unknown root field",
        files: {
          Agentfile:
            "version: 2\nproject: { name: test }\ntools: [claude-code]\nfragments: []\nsettings:\n  work_prompt_capture:\n    preset: bounded\nunexpected: true\n",
        },
      },
      {
        name: "invalid required root values",
        files: {
          Agentfile:
            "version: 2\nproject: []\ntools: nope\nfragments: nope\nsettings:\n  work_prompt_capture:\n    preset: bounded\n",
        },
      },
      {
        name: "multiple Agentfiles",
        files: {
          Agentfile: claudeAgentfile(
            "work_prompt_capture:\n  preset: bounded",
          ),
          "agentfile.yaml": claudeAgentfile(
            "work_prompt_capture:\n  preset: bounded",
          ),
        },
      },
    ] as const;

    for (const scenario of cases) {
      const projectRoot = tmpDir();
      const marker = path.join(projectRoot, "invoked");
      const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
      fs.writeFileSync(
        shimPath,
        `#!${process.execPath}\n${DISABLE_CAPTURE_POLICY_PROBE}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n`,
      );
      fs.chmodSync(shimPath, 0o755);
      for (const [filename, contents] of Object.entries(scenario.files)) {
        fs.writeFileSync(path.join(projectRoot, filename), contents);
      }

      const result = spawnSync(
        "bash",
        [repoPath("base/adapters/claude-code/hooks/work-briefing.sh")],
        {
          cwd: projectRoot,
          env: {
            ...process.env,
            ANAMNESIS_BIN: shimPath,
            ANAMNESIS_NODE: process.execPath,
          },
          input: `${JSON.stringify({
            cwd: projectRoot,
            session_id: `ambiguous-${scenario.name}`,
            prompt_id: "prompt-1",
            prompt: "must not be forwarded",
          })}\n`,
          encoding: "utf8",
        },
      );

      expect(result.status, scenario.name).toBe(0);
      expect(result.stdout, scenario.name).toBe("");
      expect(result.stderr, scenario.name).toBe("");
      expect(fs.existsSync(marker), scenario.name).toBe(false);
    }
  });

  it("does not start the Work CLI for a full-root flow-map off policy", () => {
    const projectRoot = tmpDir();
    const marker = path.join(projectRoot, "invoked");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      shimPath,
      `#!${process.execPath}\n${ENABLE_CAPTURE_POLICY_PROBE}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n`,
    );
    fs.chmodSync(shimPath, 0o755);
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      claudeFlowAgentfile("work_prompt_capture: {preset: off}"),
    );

    const result = spawnSync(
      "bash",
      [repoPath("base/adapters/claude-code/hooks/work-briefing.sh")],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          ANAMNESIS_BIN: shimPath,
          ANAMNESIS_NODE: process.execPath,
        },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "flow-off-claude-session",
          prompt_id: "flow-off-claude-prompt",
          prompt: "must not be forwarded",
        })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("silently fails open before parsing or forwarding oversized Claude stdin", () => {
    const projectRoot = tmpDir();
    const marker = path.join(projectRoot, "invoked");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      shimPath,
      `#!${process.execPath}\n${ENABLE_CAPTURE_POLICY_PROBE}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n`,
    );
    fs.chmodSync(shimPath, 0o755);

    const result = spawnSync(
      "bash",
      [repoPath("base/adapters/claude-code/hooks/work-briefing.sh")],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          ANAMNESIS_BIN: shimPath,
          ANAMNESIS_NODE: process.execPath,
        },
        input: Buffer.alloc(10 * 1024 * 1024 + 1, "x"),
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("starts capture from reviewed Claude project policy without an environment gate", () => {
    const projectRoot = tmpDir();
    const marker = path.join(projectRoot, "invoked");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      claudeAgentfile("work_prompt_capture:\n  preset: bounded"),
    );
    fs.writeFileSync(
      shimPath,
      `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n`,
    );
    fs.chmodSync(shimPath, 0o755);

    const result = spawnSync(
      "bash",
      [repoPath("base/adapters/claude-code/hooks/work-briefing.sh")],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          ANAMNESIS_BIN: shimPath,
          ANAMNESIS_NODE: process.execPath,
        },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "no-env-session",
          prompt_id: "no-env-prompt",
          prompt: "forward through private stdin",
        })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(marker)).toBe(true);
  });

  it("starts full-root flow-map capture from reviewed project policy", () => {
    const projectRoot = tmpDir();
    const marker = path.join(projectRoot, "invoked");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      claudeFlowAgentfile("work_prompt_capture: {preset: bounded}"),
    );
    fs.writeFileSync(
      shimPath,
      `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n`,
    );
    fs.chmodSync(shimPath, 0o755);

    const result = spawnSync(
      "bash",
      [repoPath("base/adapters/claude-code/hooks/work-briefing.sh")],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          ANAMNESIS_BIN: shimPath,
          ANAMNESIS_NODE: process.execPath,
        },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "flow-no-env-claude-session",
          prompt_id: "flow-no-env-claude-prompt",
          prompt: "forward through private stdin",
        })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(marker)).toBe(true);
  });

  it("requires a native Claude prompt_id before capture can start the CLI", () => {
    const projectRoot = tmpDir();
    const marker = path.join(projectRoot, "invoked");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      claudeAgentfile("work_prompt_capture:\n  preset: bounded"),
    );
    fs.writeFileSync(
      shimPath,
      `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n`,
    );
    fs.chmodSync(shimPath, 0o755);

    const result = spawnSync(
      "bash",
      [repoPath("base/adapters/claude-code/hooks/work-briefing.sh")],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          ANAMNESIS_BIN: shimPath,
          ANAMNESIS_NODE: process.execPath,
        },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "capture-claude-session",
          prompt: "must not be forwarded",
        })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("skips a linked Claude session without prompt_id", () => {
    const projectRoot = tmpDir();
    const marker = path.join(projectRoot, "invoked");
    const sessionId = "linked-claude-session";
    const digest = createHash("sha256")
      .update(`claude\0${sessionId}`, "utf8")
      .digest("hex");
    fs.mkdirSync(path.join(projectRoot, ".anamnesis/work-cursors"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(projectRoot, ".anamnesis/work-cursors", `hook_${digest}.yaml`),
      "linked: true\n",
    );
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      shimPath,
      `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n`,
    );
    fs.chmodSync(shimPath, 0o755);

    const result = spawnSync(
      "bash",
      [repoPath("base/adapters/claude-code/hooks/work-briefing.sh")],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          ANAMNESIS_BIN: shimPath,
          ANAMNESIS_NODE: process.execPath,
        },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: sessionId,
          prompt: "brief only",
        })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("throws when hook source is missing", () => {
    expect(() =>
      executableHookRenderer.plan(
        {
          type: "executable_hook",
          event: "PostToolUse:Edit",
          source: "adapters/claude-code/hooks/missing.sh",
          adapters_supported: ["claude-code"],
        },
        makeContext(fragmentDir),
      ),
    ).toThrow(RenderError);
  });

  it("throws when given a non-executable_hook capability", () => {
    fs.writeFileSync(path.join(fragmentDir, hookPath), "x\n");
    expect(() =>
      executableHookRenderer.plan(
        { type: "ontology", source: "o.yaml" },
        makeContext(fragmentDir),
      ),
    ).toThrow(/wrong capability type/);
  });

  it("points to user-managed system_graph.yaml before managed ontology slices", () => {
    if (process.platform === "win32") return;

    const projectRoot = tmpDir();
    fs.mkdirSync(path.join(projectRoot, ".anamnesis/ontology"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(projectRoot, "configs"), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, ".anamnesis/ontology/base.yaml"),
      "managed_by: anamnesis\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectRoot, "configs/system_graph.yaml"),
      "project: forecasting\n",
      "utf8",
    );
    fs.symlinkSync(
      "configs/system_graph.yaml",
      path.join(projectRoot, "system_graph.yaml"),
    );

    const hook = repoPath("base/adapters/claude-code/hooks/inject-ontology.sh");
    const result = spawnSync("bash", [hook], {
      cwd: projectRoot,
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectRoot },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Mode: compact");
    expect(result.stdout).toContain("Source pointers:");
    expect(result.stdout).toContain(
      "- system_graph.yaml (user-managed top-level ontology;",
    );
    expect(result.stdout).toContain(
      "- .anamnesis/ontology/base.yaml (managed ontology slice;",
    );
    expect(result.stdout).not.toContain("project: forecasting");
    expect(result.stdout.indexOf("- system_graph.yaml")).toBeLessThan(
      result.stdout.indexOf("- .anamnesis/ontology/base.yaml"),
    );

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
    expect(full.stderr).toBe("");
    expect(full.stdout).toContain("--- system_graph.yaml (user-managed) ---");
    expect(full.stdout).toContain("project: forecasting");
    expect(full.stdout).toContain("--- .anamnesis/ontology/base.yaml ---");
    expect(full.stdout.indexOf("--- system_graph.yaml")).toBeLessThan(
      full.stdout.indexOf("--- .anamnesis/ontology/base.yaml ---"),
    );
  });

  it("excludes closed recently completed archives from handoff SessionStart context", () => {
    if (process.platform === "win32") return;

    const projectRoot = tmpDir();
    const handoffDir = path.join(projectRoot, ".anamnesis", "handoff");
    fs.mkdirSync(handoffDir, { recursive: true });
    fs.writeFileSync(
      path.join(handoffDir, "active.md"),
      [
        "# Active handoff index",
        "",
        "## Current focus",
        "",
        "## Active tasks",
        "",
        "## Recently completed",
        "- completed task — archive: `.anamnesis/handoff/closed.md`",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(handoffDir, "closed.md"),
      [
        "---",
        "handoff_status: closed",
        "retention_tier: cold",
        "---",
        "",
        "# Closed archive",
        "",
        "SECRET_COLD_BODY",
        "",
      ].join("\n"),
      "utf8",
    );

    const hook = repoPath("base/adapters/claude-code/hooks/inject-handoff.sh");
    const compact = spawnSync("bash", [hook], {
      cwd: projectRoot,
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectRoot },
      encoding: "utf8",
    });

    expect(compact.status).toBe(0);
    expect(compact.stderr).toBe("");
    expect(compact.stdout).toContain("Mode: compact");
    expect(compact.stdout).toContain("- .anamnesis/handoff/active.md");
    expect(compact.stdout).not.toContain("- .anamnesis/handoff/closed.md");
    expect(compact.stdout).not.toContain("SECRET_COLD_BODY");
    expect(compact.stdout).toContain("no warm archive is startup-active");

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
    expect(full.stderr).toBe("");
    expect(full.stdout).toContain("Source: .anamnesis/handoff/active.md");
    expect(full.stdout).not.toContain("SECRET_COLD_BODY");
    expect(full.stdout).not.toContain("active referenced archived handoff");
  });

  it("respects zero warm handoff budget when active.md is absent", () => {
    if (process.platform === "win32") return;

    const projectRoot = tmpDir();
    const handoffDir = path.join(projectRoot, ".anamnesis", "handoff");
    fs.mkdirSync(handoffDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      [
        "version: 1",
        "project: { name: fixture }",
        "tools: [claude-code]",
        "fragments: []",
        "settings:",
        "  max_warm_handoff_archives: 0",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(handoffDir, "latest.md"),
      "# Latest archive\n\nSECRET_WARM_FALLBACK\n",
      "utf8",
    );

    const hook = repoPath("base/adapters/claude-code/hooks/inject-handoff.sh");
    const compact = spawnSync("bash", [hook], {
      cwd: projectRoot,
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectRoot },
      encoding: "utf8",
    });

    expect(compact.status).toBe(0);
    expect(compact.stderr).toBe("");
    expect(compact.stdout).toBe("");
  });

  it("uses warm handoff budget as an archive count when active.md is absent", () => {
    if (process.platform === "win32") return;

    const projectRoot = tmpDir();
    const handoffDir = path.join(projectRoot, ".anamnesis", "handoff");
    fs.mkdirSync(handoffDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      [
        "version: 1",
        "project: { name: fixture }",
        "tools: [claude-code]",
        "fragments: []",
        "settings:",
        "  max_warm_handoff_archives: 2",
        "",
      ].join("\n"),
      "utf8",
    );
    for (const name of ["old", "middle", "new"]) {
      fs.writeFileSync(
        path.join(handoffDir, `${name}.md`),
        `# ${name}\n\n${name.toUpperCase()}_BODY\n`,
        "utf8",
      );
    }
    fs.utimesSync(
      path.join(handoffDir, "old.md"),
      new Date("2026-06-01T00:00:00.000Z"),
      new Date("2026-06-01T00:00:00.000Z"),
    );
    fs.utimesSync(
      path.join(handoffDir, "middle.md"),
      new Date("2026-06-02T00:00:00.000Z"),
      new Date("2026-06-02T00:00:00.000Z"),
    );
    fs.utimesSync(
      path.join(handoffDir, "new.md"),
      new Date("2026-06-03T00:00:00.000Z"),
      new Date("2026-06-03T00:00:00.000Z"),
    );

    const hook = repoPath("base/adapters/claude-code/hooks/inject-handoff.sh");
    const compact = spawnSync("bash", [hook], {
      cwd: projectRoot,
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectRoot },
      encoding: "utf8",
    });

    expect(compact.status).toBe(0);
    expect(compact.stderr).toBe("");
    expect(compact.stdout).toContain("- .anamnesis/handoff/new.md");
    expect(compact.stdout).toContain("- .anamnesis/handoff/middle.md");
    expect(compact.stdout).not.toContain("- .anamnesis/handoff/old.md");
    expect(compact.stdout).toContain(
      "In-flight details: the referenced warm archive",
    );
    expect(compact.stdout).not.toContain("Context query rule");
  });

  it("dedupes handoff reminders for the same dirty git fingerprint", () => {
    if (process.platform === "win32") return;

    const projectRoot = tmpDir();
    const gitInit = spawnSync("git", ["init"], {
      cwd: projectRoot,
      encoding: "utf8",
    });
    expect(gitInit.status).toBe(0);

    fs.writeFileSync(path.join(projectRoot, "first.txt"), "dirty\n", "utf8");

    const hook = repoPath("base/adapters/claude-code/hooks/handoff-reminder.sh");
    const runHook = () =>
      spawnSync("bash", [hook], {
        cwd: projectRoot,
        env: { ...process.env, CLAUDE_PROJECT_DIR: projectRoot },
        encoding: "utf8",
      });

    // Claude Code never shows exit-0 stderr; the reminder is a user-facing
    // systemMessage that does not force the agent to keep working.
    const first = runHook();
    expect(first.status).toBe(0);
    expect(first.stderr).toBe("");
    expect(JSON.parse(first.stdout).systemMessage).toContain(
      "1 uncommitted change(s) are newer than the latest handoff",
    );
    expect(
      fs.existsSync(
        path.join(projectRoot, ".git/anamnesis/handoff-reminder.last"),
      ),
    ).toBe(true);

    const second = runHook();
    expect(second.status).toBe(0);
    expect(second.stdout).toBe("");

    fs.writeFileSync(path.join(projectRoot, "second.txt"), "new dirty\n", "utf8");

    const third = runHook();
    expect(third.status).toBe(0);
    expect(JSON.parse(third.stdout).systemMessage).toContain(
      "2 uncommitted change(s) are newer than the latest handoff",
    );

    // Untracked files are fingerprinted by size and mtime, not by content.
    expect(runHook().stdout).toBe("");
    const secondPath = path.join(projectRoot, "second.txt");
    const secondStat = fs.statSync(secondPath);
    fs.writeFileSync(secondPath, "new DIRTY\n", "utf8");
    fs.utimesSync(secondPath, secondStat.atime, secondStat.mtime);
    const sameSizeAndMtime = runHook();
    expect(sameSizeAndMtime.status).toBe(0);
    expect(sameSizeAndMtime.stdout).toBe("");
    fs.writeFileSync(
      path.join(projectRoot, "second.txt"),
      "longer dirty content\n",
      "utf8",
    );
    const fourth = runHook();
    expect(fourth.status).toBe(0);
    expect(JSON.parse(fourth.stdout).systemMessage).toContain(
      "2 uncommitted change(s) are newer than the latest handoff",
    );
  });

  it("reads untracked file names that start with a dash as paths", () => {
    if (process.platform === "win32") return;

    const projectRoot = tmpDir();
    expect(
      spawnSync("git", ["init"], { cwd: projectRoot, encoding: "utf8" }).status,
    ).toBe(0);
    const handoffDir = path.join(projectRoot, ".anamnesis/handoff");
    fs.mkdirSync(handoffDir, { recursive: true });
    const handoff = path.join(handoffDir, "new.md");
    fs.writeFileSync(handoff, "new\n", "utf8");
    const handoffTime = new Date("2026-06-01T00:00:00Z");
    fs.utimesSync(handoff, handoffTime, handoffTime);
    const oldTime = new Date("2026-01-01T00:00:00Z");
    for (const name of ["-n", "b.txt", "real.txt"]) {
      const file = path.join(projectRoot, name);
      fs.writeFileSync(file, "dirty\n", "utf8");
      fs.utimesSync(file, oldTime, oldTime);
    }
    const hook = repoPath("base/adapters/claude-code/hooks/handoff-reminder.sh");
    const result = spawnSync("bash", [hook], {
      cwd: projectRoot,
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectRoot },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });

  it("keeps plain stderr reminders for the Codex bridges", () => {
    if (process.platform === "win32") return;

    const projectRoot = tmpDir();
    expect(
      spawnSync("git", ["init"], { cwd: projectRoot, encoding: "utf8" }).status,
    ).toBe(0);
    fs.writeFileSync(path.join(projectRoot, "codex.txt"), "dirty\n", "utf8");
    const hook = repoPath("base/adapters/claude-code/hooks/handoff-reminder.sh");
    const result = spawnSync("bash", [hook], {
      cwd: projectRoot,
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: projectRoot,
        CODEX_PROJECT_DIR: projectRoot,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("/handoff-prepare");
  });

  it("notes accumulated uncommitted changes to Claude once per block", () => {
    if (process.platform === "win32") return;

    const projectRoot = tmpDir();
    expect(
      spawnSync("git", ["init"], { cwd: projectRoot, encoding: "utf8" }).status,
    ).toBe(0);
    for (let i = 0; i < 9; i += 1) {
      fs.writeFileSync(path.join(projectRoot, `dirty-${i}.txt`), "x\n", "utf8");
    }
    const hook = repoPath("base/adapters/claude-code/hooks/remind-uncommitted.sh");
    const run = (env: Record<string, string>) =>
      spawnSync("bash", [hook], {
        cwd: projectRoot,
        env: { ...process.env, CLAUDE_PROJECT_DIR: projectRoot, ...env },
        encoding: "utf8",
      });

    const first = run({});
    expect(first.status).toBe(0);
    expect(JSON.parse(first.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: expect.stringContaining("uncommitted changes"),
      },
    });
    expect(run({}).stdout).toBe("");

    const codex = run({ CODEX_PROJECT_DIR: projectRoot });
    expect(codex.stdout).toBe("");
    expect(codex.stderr).toContain("uncommitted changes");
  });

  it("leaves Work ledgers and cursors out of the handoff reminder", () => {
    if (process.platform === "win32") return;

    const projectRoot = workStateRepo();
    const hook = repoPath("base/adapters/claude-code/hooks/handoff-reminder.sh");
    const run = (env: Record<string, string> = {}): SpawnSyncReturns<string> =>
      spawnSync("bash", [hook], {
        cwd: projectRoot,
        env: { ...process.env, CLAUDE_PROJECT_DIR: projectRoot, ...env },
        encoding: "utf8",
      });

    writeWorkState(projectRoot, "first");
    expect(run().stdout).toBe("");

    fs.writeFileSync(path.join(projectRoot, "real.txt"), "dirty\n", "utf8");
    const first = run();
    expect(first.status).toBe(0);
    expect(JSON.parse(first.stdout).systemMessage).toContain(
      "1 uncommitted change(s) are newer than the latest handoff",
    );

    writeWorkState(projectRoot, "second");
    expect(run().stdout).toBe("");

    fs.writeFileSync(path.join(projectRoot, "real.txt"), "dirty again\n", "utf8");
    const literal = run({ GIT_LITERAL_PATHSPECS: "1" });
    expect(literal.status).toBe(0);
    expect(JSON.parse(literal.stdout).systemMessage).toContain(
      "1 uncommitted change(s) are newer than the latest handoff",
    );
  });

  it("leaves Work ledgers and cursors out of the uncommitted count", () => {
    if (process.platform === "win32") return;

    const projectRoot = workStateRepo();
    for (let i = 0; i < 9; i += 1) {
      writeWorkState(projectRoot, `entry-${i}`, `w${i}`);
    }
    const hook = repoPath("base/adapters/claude-code/hooks/remind-uncommitted.sh");
    const run = (): SpawnSyncReturns<string> =>
      spawnSync("bash", [hook], {
        cwd: projectRoot,
        env: {
          ...process.env,
          CLAUDE_PROJECT_DIR: projectRoot,
          GIT_LITERAL_PATHSPECS: "1",
        },
        encoding: "utf8",
      });

    expect(run().stdout).toBe("");
    for (let i = 0; i < 9; i += 1) {
      fs.writeFileSync(path.join(projectRoot, `dirty-${i}.txt`), "x\n", "utf8");
    }
    expect(JSON.parse(run().stdout).hookSpecificOutput.additionalContext).toBe(
      "[anamnesis] The working tree has 9 uncommitted changes.",
    );
  });
});

function workStateRepo(): string {
  const projectRoot = tmpDir();
  const git = (...args: string[]): void => {
    expect(
      spawnSync(
        "git",
        ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args],
        { cwd: projectRoot, encoding: "utf8" },
      ).status,
    ).toBe(0);
  };
  git("init", "-q");
  writeWorkState(projectRoot, "tracked");
  fs.writeFileSync(path.join(projectRoot, "README.md"), "readme\n", "utf8");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return projectRoot;
}

function writeWorkState(projectRoot: string, line: string, workId = "w1"): void {
  const files = [
    `.anamnesis/work-units/${workId}/ledger.jsonl`,
    `.anamnesis/work-units/${workId}/projection.yaml`,
    `.anamnesis/work-cursors/${workId}.yaml`,
    `apps/api/.anamnesis/work-units/${workId}/ledger.jsonl`,
  ];
  for (const rel of files) {
    const abs = path.join(projectRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.appendFileSync(abs, `${line}\n`, "utf8");
  }
}

describe("work-checkpoint-stop.mjs (claude-code)", () => {
  const hook = repoPath("base/adapters/claude-code/hooks/work-checkpoint-stop.mjs");

  function setup(policy: string | null): {
    projectRoot: string;
    home: string;
    shimPath: string;
    marker: string;
  } {
    const projectRoot = tmpDir();
    const home = tmpDir();
    if (policy !== null) fs.writeFileSync(path.join(home, "settings.yaml"), policy);
    const marker = path.join(projectRoot, "cli-called");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      shimPath,
      [
        "#!/usr/bin/env node",
        'import { writeFileSync } from "node:fs";',
        "const chunks = [];",
        "for await (const chunk of process.stdin) chunks.push(chunk);",
        `writeFileSync(${JSON.stringify(marker)}, Buffer.concat(chunks));`,
        'if (process.argv.slice(2).join(" ") !== "checkpoint hook-stop --client claude-code") process.exit(41);',
        'process.stdout.write("Check now.\\nIf you need the user\'s answer, leave the question and stop.\\n");',
        "",
      ].join("\n"),
      "utf8",
    );
    fs.chmodSync(shimPath, 0o755);
    return { projectRoot, home, shimPath, marker };
  }

  function run(
    fixture: ReturnType<typeof setup>,
    payload: Record<string, unknown>,
  ) {
    return spawnSync(process.execPath, [hook], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        ANAMNESIS_BIN: fixture.shimPath,
        ANAMNESIS_HOME: fixture.home,
      },
      input: `${JSON.stringify({
        cwd: fixture.projectRoot,
        session_id: "session-s",
        prompt_id: "prompt-s",
        stop_hook_active: false,
        transcript_path: "/PRIVATE/transcript",
        last_assistant_message: "PRIVATE progress note.",
        ...payload,
      })}\n`,
      encoding: "utf8",
    });
  }

  it("forwards only this session's transcript path to the Stop CLI", () => {
    const fixture = setup("checkpoint:\n  stop_continue: true\n");
    const own = "/home/user/.claude/projects/p/session-s.jsonl";
    expect(run(fixture, { transcript_path: own }).status).toBe(0);
    const forwarded = JSON.parse(fs.readFileSync(fixture.marker, "utf8"));
    expect(forwarded.checkpoint_transcript_path).toBe(own);
    expect(JSON.stringify(forwarded)).not.toContain("PRIVATE");
    expect(
      run(fixture, { transcript_path: "/home/user/other.jsonl" }).status,
    ).toBe(0);
    expect(
      JSON.parse(fs.readFileSync(fixture.marker, "utf8")),
    ).not.toHaveProperty("checkpoint_transcript_path");
  });

  it("emits a block decision from the CLI reason and forwards no message text", () => {
    const fixture = setup("checkpoint:\n  stop_continue: true\n");
    const result = run(fixture, {});
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      decision: "block",
      reason:
        "Check now.\nIf you need the user's answer, leave the question and stop.",
    });
    const forwarded = fs.readFileSync(fixture.marker, "utf8");
    expect(forwarded).not.toContain("PRIVATE");
    expect(JSON.parse(forwarded)).toEqual({
      session_id: "session-s",
      prompt_id: "prompt-s",
      stop_hook_active: false,
      ends_with_question: false,
      briefing_present: false,
    });
  });

  it("forwards only whether a line of the final reply starts with the report tag", () => {
    const cases: Array<[Record<string, unknown>, boolean | undefined]> = [
      [{ last_assistant_message: "Done.\n\n[checkpoint] PRIVATE status" }, true],
      [{ last_assistant_message: "  [CHECKPOINT]\n- a: done" }, true],
      [{ last_assistant_message: "`[checkpoint]` status" }, true],
      [{ last_assistant_message: "**[checkpoint]** status" }, true],
      [{ last_assistant_message: "## [checkpoint] status" }, true],
      [{ last_assistant_message: "- [checkpoint] status" }, true],
      [{ last_assistant_message: "> [checkpoint] status" }, true],
      [{ last_assistant_message: "1. [checkpoint] status" }, true],
      [{ last_assistant_message: "- a\n    - [checkpoint] nested" }, true],
      [{ last_assistant_message: "Done.\r\n[checkpoint] status" }, true],
      [{ last_assistant_message: "﻿[checkpoint] status" }, true],
      [{ last_assistant_message: " [checkpoint] status" }, true],
      [{ last_assistant_message: "```a`b\n[checkpoint] status" }, true],
      [{ last_assistant_message: "See the [checkpoint] tag later." }, false],
      [{ last_assistant_message: "```\n[checkpoint] sample\n```\nDone." }, false],
      [{ last_assistant_message: "````\n```\n[checkpoint] sample\n````\nDone." }, false],
      [{ last_assistant_message: "~~~\n```\n[checkpoint] sample\n~~~" }, false],
      [{ last_assistant_message: "```\nx\n```\n[checkpoint] after" }, true],
      [{ last_assistant_message: "Code:\n\n    [checkpoint] sample" }, false],
      [{ last_assistant_message: 42 }, undefined],
    ];
    for (const [payload, expected] of cases) {
      const fixture = setup("checkpoint:\n  stop_continue: true\n");
      expect(run(fixture, payload).status).toBe(0);
      const forwarded = fs.readFileSync(fixture.marker, "utf8");
      expect(forwarded).not.toContain("PRIVATE");
      expect(JSON.parse(forwarded).briefing_present).toBe(expected);
    }
  });

  it("does not launch the CLI for a continued stop, a question, a subagent, or no checkpoint", () => {
    const configured = setup("checkpoint:\n  stop_continue: true\n");
    for (const payload of [
      { stop_hook_active: true },
      { last_assistant_message: "Which option should I use?" },
      { last_assistant_message: "어느 쪽으로 할까요？ " },
      { last_assistant_message: "Done.\n\nShould I merge? Reply when ready." },
      { agent_id: "child-1" },
    ]) {
      const result = run(configured, payload);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(fs.existsSync(configured.marker)).toBe(false);
    }
    for (const policy of [
      null,
      "checkpoint:\n  prompt: Check now.\n",
      "checkpoint:\n  # stop_continue: true\n  prompt: Check now.\n",
    ]) {
      const off = setup(policy);
      expect(run(off, {}).stdout).toBe("");
      expect(fs.existsSync(off.marker)).toBe(false);
    }
  });

  it("holds the stop when only an earlier paragraph has a question mark", () => {
    const fixture = setup("checkpoint:\n  stop_continue: true\n");
    const result = run(fixture, {
      last_assistant_message: "Why did it fail?\n\nI fixed it and pushed.",
    });
    expect(JSON.parse(result.stdout).decision).toBe("block");
  });

  it("stays silent when the CLI allows the stop", () => {
    const fixture = setup("checkpoint:\n  stop_continue: true\n");
    fs.writeFileSync(fixture.shimPath, "#!/bin/sh\nexit 0\n");
    const result = run(fixture, {});
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });
});
