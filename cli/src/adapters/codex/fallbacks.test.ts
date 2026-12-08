import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { codexNativeNodeCommand } from "../../core/codex_native.js";
import type { FragmentDefinition } from "../../core/fragments.js";
import { type RenderContext, RenderError } from "../../core/render.js";
import { executableHookRenderer } from "./executable_hook.js";
import { skillRenderer } from "./skill.js";
import { slashCommandRenderer } from "./slash_command.js";
import { repoPath } from "../../util/repo_root.test-support.js";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function codexAgentfile(settings: string): string {
  const body = settings
    .trimEnd()
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
  return `version: 2\nproject: { name: test }\ntools: [codex]\nfragments: []\nsettings:\n${body}\n`;
}

function codexFlowAgentfile(settings: string): string {
  return `{version: 2, project: {name: test}, tools: [codex], fragments: [], settings: {${settings}}}\n`;
}

const ENABLE_CAPTURE_POLICY_PROBE =
  'if (process.argv.slice(2).join(" ").startsWith("work hook-policy-probe ")) { process.stdout.write(JSON.stringify({ schema_version: "anamnesis.work-prompt-policy-probe.v1", capture_enabled: true }) + "\\n"); process.exit(0); }';

const DISABLE_CAPTURE_POLICY_PROBE =
  'if (process.argv.slice(2).join(" ").startsWith("work hook-policy-probe ")) { process.stdout.write(JSON.stringify({ schema_version: "anamnesis.work-prompt-policy-probe.v1", capture_enabled: false }) + "\\n"); process.exit(0); }';

function makeContext(
  fragmentDir: string,
  fragment: FragmentDefinition,
  scopePath: string = ".",
  projectRoot: string = "/tmp/proj",
): RenderContext {
  return {
    fragment,
    fragmentDir,
    projectRoot,
    scopePath,
    settings: {
      ontology_file: "system_graph.yaml",
      agents_md_path: "AGENTS.md",
      claude_md_path: "CLAUDE.md",
    },
    params: {},
  };
}

// ---------------------------------------------------------------------------

describe("codex executable_hook fallback", () => {
  let fragmentDir: string;

  beforeEach(() => {
    fragmentDir = tmpDir("anamnesis-codex-hook-");
    fs.mkdirSync(path.join(fragmentDir, "adapters/claude-code/hooks"), {
      recursive: true,
    });
  });

  it("emits AGENTS.md region and Codex native wrapper for supported tool hooks", () => {
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/claude-code/hooks/x.sh"),
      "#!/bin/bash\necho hi\n",
    );
    const fragment: FragmentDefinition = {
      id: "myfrag",
      version: 1,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };
    const actions = executableHookRenderer.plan(
      {
        type: "executable_hook",
        event: "PostToolUse:Edit",
        source: "adapters/claude-code/hooks/x.sh",
        adapters_supported: ["codex"],
      },
      makeContext(fragmentDir, fragment),
    );
		expect(actions).toHaveLength(4);
    expect(actions[0]!.kind).toBe("region");
    if (actions[0]!.kind === "region") {
      expect(actions[0]!.file).toBe("AGENTS.md");
      expect(actions[0]!.regionId).toBe("codex-hook-x");
      expect(actions[0]!.content).toContain("PostToolUse:Edit");
      expect(actions[0]!.content).toContain("Codex native path");
      expect(actions[0]!.content).toContain(
        "**Declared side effects:** `local-write`.",
      );
			expect(
				actions.find(
					(a) => a.kind === "file" && a.path.endsWith("codex-hook-x.md"),
				)?.content,
			).toContain("echo hi");
      expect(actions[0]!.sideEffects).toEqual(["local-write"]);
    }
    const wrapper = actions.find(
      (a) =>
        a.kind === "file" &&
        a.path ===
          ".anamnesis/codex-native-hooks/myfrag-PostToolUse-Edit-x.mjs",
    );
    expect(wrapper?.kind).toBe("file");
    if (wrapper?.kind === "file") {
      expect(wrapper.codexHook).toEqual({
        event: "PostToolUse",
        matcher: "Edit|Write|apply_patch",
        command: codexNativeNodeCommand(
          ".anamnesis/codex-native-hooks/myfrag-PostToolUse-Edit-x.mjs",
        ),
        statusMessage: "Running anamnesis PostToolUse hook",
      });
      expect(wrapper.sideEffects).toEqual(["local-write"]);
      expect(wrapper.content).toContain('"sideEffects": [');
      expect(wrapper.content).toContain('"local-write"');
    }
  });

  it("installs a best-effort git pre-commit bridge when hooks dir exists", () => {
    const projectRoot = tmpDir("anamnesis-codex-git-");
    fs.mkdirSync(path.join(projectRoot, ".git", "hooks"), { recursive: true });
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/claude-code/hooks/x.sh"),
      "#!/bin/bash\necho hi\n",
    );
    const fragment: FragmentDefinition = {
      id: "myfrag",
      version: 2,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };

    const actions = executableHookRenderer.plan(
      {
        type: "executable_hook",
        event: "PostToolUse:Edit",
        source: "adapters/claude-code/hooks/x.sh",
        adapters_supported: ["codex"],
        side_effects: ["read-only"],
      },
      makeContext(fragmentDir, fragment, ".", projectRoot),
    );

		expect(actions).toHaveLength(5);
    expect(actions.some((a) => a.kind === "region")).toBe(true);
    const script = actions.find(
      (a) => a.kind === "file" && a.path.startsWith(".anamnesis/codex-hooks/"),
    );
    expect(script?.kind).toBe("file");
    if (script?.kind === "file") {
      expect(script.path).toBe(
        ".anamnesis/codex-hooks/myfrag-PostToolUse-Edit-x.sh",
      );
      expect(script.mode).toBe(0o755);
      expect(script.content).toContain("echo hi");
    }

    const preCommit = actions.find(
      (a) => a.kind === "file" && a.path === ".git/hooks/pre-commit",
    );
    expect(preCommit?.kind).toBe("file");
    if (preCommit?.kind === "file") {
      expect(preCommit.mode).toBe(0o755);
      expect(preCommit.content).toContain(".anamnesis/codex-hooks");
      expect(preCommit.content).toContain("git diff --cached --name-only");
      expect(preCommit.sideEffects).toEqual([
        "read-only",
        "git-hook",
        "local-write",
      ]);
    }
  });

  it("prints each distinct pre-commit hook line once and keeps hook exit codes", () => {
    if (process.platform === "win32") return;
    const projectRoot = tmpDir("anamnesis-codex-precommit-");
    fs.mkdirSync(path.join(projectRoot, ".git", "hooks"), { recursive: true });
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/claude-code/hooks/x.sh"),
      "#!/bin/bash\n",
    );
    const fragment: FragmentDefinition = {
      id: "myfrag",
      version: 2,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };
    const preCommit = executableHookRenderer
      .plan(
        {
          type: "executable_hook",
          event: "PostToolUse:Edit",
          source: "adapters/claude-code/hooks/x.sh",
          adapters_supported: ["codex"],
          side_effects: ["read-only"],
        },
        makeContext(fragmentDir, fragment, ".", projectRoot),
      )
      .find((a) => a.kind === "file" && a.path === ".git/hooks/pre-commit");
    if (preCommit?.kind !== "file") throw new Error("pre-commit not planned");

    const repo = tmpDir("anamnesis-codex-precommit-repo-");
    const git = (...args: string[]) =>
      spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    expect(git("init", "-q").status).toBe(0);
    const hookDir = path.join(repo, ".anamnesis", "codex-hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    fs.writeFileSync(
      path.join(hookDir, "reminder.sh"),
      '#!/bin/bash\necho "project reminder" >&2\necho "file $CODEX_TOOL_FILE_PATH" >&2\n[[ "$CODEX_TOOL_FILE_PATH" == bad.txt ]] && exit 3\nexit 0\n',
      { mode: 0o755 },
    );
    const bridge = path.join(repo, ".git", "hooks", "pre-commit");
    fs.writeFileSync(bridge, preCommit.content, { mode: 0o755 });
    for (const name of ["a.txt", "b.txt", "bad.txt"]) {
      fs.writeFileSync(path.join(repo, name), "x\n");
    }
    expect(git("add", ".").status).toBe(0);

    const result = spawnSync(bridge, [], { cwd: repo, encoding: "utf8" });
    expect(result.status).toBe(3);
    expect(result.stderr.split("\n").filter((l) => l === "project reminder"))
      .toHaveLength(1);
    expect(result.stderr).toContain("file a.txt");
    expect(result.stderr).toContain("file b.txt");
    expect(result.stderr).toContain("file bad.txt");
  });

  it("installs Codex native SessionStart wrapper for the base continuity hooks", () => {
    fs.mkdirSync(path.join(fragmentDir, "adapters/codex/hooks"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/claude-code/hooks/inject-ontology.sh"),
      "#!/bin/bash\necho ontology\n",
    );
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/codex/hooks/session-start.mjs"),
      "console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:'x'}}));\n",
    );
    const fragment: FragmentDefinition = {
      id: "base",
      version: 9,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };

    const actions = executableHookRenderer.plan(
      {
        type: "executable_hook",
        event: "SessionStart",
        source: "adapters/claude-code/hooks/inject-ontology.sh",
        adapters_supported: ["codex"],
      },
      makeContext(fragmentDir, fragment),
    );

    const wrapper = actions.find(
      (a) =>
        a.kind === "file" &&
        a.path === ".anamnesis/codex-native-hooks/session-start.mjs",
    );
    expect(wrapper?.kind).toBe("file");
    if (wrapper?.kind === "file") {
      expect(wrapper.mode).toBe(0o755);
      expect(wrapper.content).toContain("hookSpecificOutput");
      expect(wrapper.codexHook).toEqual({
        event: "SessionStart",
        matcher: "startup|resume|clear|compact",
        command: codexNativeNodeCommand(
          ".anamnesis/codex-native-hooks/session-start.mjs",
        ),
      });
    }
  });

  it("selects the dedicated base UserPromptSubmit wrapper", () => {
    fs.mkdirSync(path.join(fragmentDir, "adapters/codex/hooks"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/claude-code/hooks/work-briefing.sh"),
      "#!/bin/bash\n",
    );
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/codex/hooks/work-user-prompt.mjs"),
      "console.log('{}');\n",
    );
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
        source: "adapters/claude-code/hooks/work-briefing.sh",
        adapters_supported: ["codex"],
        side_effects: ["local-write"],
      },
      makeContext(fragmentDir, fragment),
    );

    const wrapper = actions.find(
      (action) =>
        action.kind === "file" &&
        action.path === ".anamnesis/codex-native-hooks/work-user-prompt.mjs",
    );
    expect(wrapper?.kind).toBe("file");
    if (wrapper?.kind === "file") {
      expect(wrapper.codexHook).toEqual({
        event: "UserPromptSubmit",
        command: codexNativeNodeCommand(
          ".anamnesis/codex-native-hooks/work-user-prompt.mjs",
        ),
      });
      expect(wrapper.sideEffects).toEqual(["local-write"]);
    }
    expect(
      actions.some(
        (action) =>
          action.kind === "file" &&
          action.path.includes("base-UserPromptSubmit-work-briefing"),
      ),
    ).toBe(false);
  });

  it.each([
    "PostToolUse:^(Bash|apply_patch|Agent)$",
    "PostToolUse:^(Bash|apply_patch|Agent|spawn_agent|collaborationspawn_agent)$",
  ])("selects the dedicated base PostToolUse Work wrapper for %s", (event) => {
    fs.mkdirSync(path.join(fragmentDir, "adapters/codex/hooks"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/codex/hooks/work-post-tool-use.mjs"),
      "console.log('{}');\n",
    );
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
        event,
        source: "adapters/codex/hooks/work-post-tool-use.mjs",
        adapters_supported: ["codex"],
        side_effects: ["local-write"],
      },
      makeContext(fragmentDir, fragment),
    );

    const wrapper = actions.find(
      (action) =>
        action.kind === "file" &&
				action.path === ".anamnesis/codex-native-hooks/work-post-tool-use.mjs",
    );
    expect(wrapper?.kind).toBe("file");
    if (wrapper?.kind === "file") {
      expect(wrapper.codexHook).toEqual({
        event: "PostToolUse",
				matcher:
					"^(Bash|apply_patch|Agent|spawn_agent|collaborationspawn_agent)$",
        command: codexNativeNodeCommand(
          ".anamnesis/codex-native-hooks/work-post-tool-use.mjs",
        ),
        additionalContextLimit: 4000,
      });
      expect(wrapper.codexHook).not.toHaveProperty("statusMessage");
    }
    expect(
      actions.some(
        (action) =>
          action.kind === "file" &&
          action.path.includes("base-PostToolUse-work-post-tool-use"),
      ),
    ).toBe(false);
  });

  it.each([
    ["Bash", "Bash"],
    ["apply_patch", "apply_patch"],
    ["Agent", "Agent"],
    ["spawn_agent", "Agent"],
    ["collaborationspawn_agent", "Agent"],
  ])("sanitizes and normalizes Codex %s before invoking the Work CLI", (toolName, normalizedName) => {
    const projectRoot = tmpDir("anamnesis-codex-work-boundary-");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    const wrapperPath = repoPath("base/adapters/codex/hooks/work-post-tool-use.mjs");
    fs.writeFileSync(
      shimPath,
      [
        "#!/usr/bin/env node",
        "const chunks = [];",
        "for await (const chunk of process.stdin) chunks.push(chunk);",
        "const input = Buffer.concat(chunks).toString('utf8');",
        'if (process.argv.slice(2).join(" ") !== "work hook-post-tool-use --client codex") process.exit(41);',
        'if (input.includes("PRIVATE_INPUT") || input.includes("PRIVATE_OUTPUT") || input.includes("transcript")) process.exit(42);',
				"const value = JSON.parse(input);",
        `if (JSON.stringify(value) !== JSON.stringify({session_id:"session-1",turn_id:"turn-1",events:[{tool_name:${JSON.stringify(normalizedName)},tool_use_id:"tool-1"}]})) process.exit(43);`,
        'process.stdout.write("brief and continue\\n");',
        "",
      ].join("\n"),
      "utf8",
    );
    fs.chmodSync(shimPath, 0o755);

    const result = spawnSync(process.execPath, [wrapperPath], {
      cwd: projectRoot,
      env: { ...process.env, ANAMNESIS_BIN: shimPath },
      input: `${JSON.stringify({
        cwd: projectRoot,
        session_id: "session-1",
        turn_id: "turn-1",
        hook_event_name: "PostToolUse",
        tool_name: toolName,
        tool_use_id: "tool-1",
        tool_input: { patch: "PRIVATE_INPUT" },
        tool_response: "PRIVATE_OUTPUT",
        transcript_path: "/private/transcript",
      })}\n`,
      encoding: "utf8",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: "brief and continue\n",
      },
    });
    expect(result.stdout).not.toContain("PRIVATE");
  });

	it.each([
		"Read",
		"other_spawn_agent",
		"othercollaborationspawn_agent",
		"collaboration.spawn_agent",
		"collaborationspawn_agent_extra",
	])("skips unsupported Codex tool %s without launching the CLI", (toolName) => {
    const projectRoot = tmpDir("anamnesis-codex-unsupported-tool-");
    const marker = path.join(projectRoot, "called");
    const shim = path.join(projectRoot, "shim.mjs");
		fs.writeFileSync(
			shim,
			`#!/usr/bin/env node\nimport fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "called");\n`,
		);
    fs.chmodSync(shim, 0o755);
    const wrapperPath = repoPath("base/adapters/codex/hooks/work-post-tool-use.mjs");
    const result = spawnSync(process.execPath, [wrapperPath], {
      env: { ...process.env, ANAMNESIS_BIN: shim },
      input: `${JSON.stringify({ session_id: "session-1", turn_id: "turn-1", tool_name: toolName, tool_use_id: "tool-1" })}\n`,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
    expect(result.stderr).toBe("");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("skips Codex tool boundaries with missing stable IDs before launching the CLI", () => {
    const wrapperPath = repoPath("base/adapters/codex/hooks/work-post-tool-use.mjs");
    for (const payload of [
      { session_id: "session-1", tool_name: "Bash", tool_use_id: "tool-1" },
      {
        session_id: "session-1",
        turn_id: "turn-1",
        tool_name: "Bash",
        tool_use_id: "",
      },
    ]) {
      const result = spawnSync(process.execPath, [wrapperPath], {
        env: { ...process.env, ANAMNESIS_BIN: "/must/not/run" },
        input: `${JSON.stringify(payload)}\n`,
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({});
      expect(result.stderr).toBe("");
    }
  });

  it("skips an unlinked Codex session before resolving the foreground CLI", () => {
    const projectRoot = tmpDir("anamnesis-codex-work-boundary-unlinked-");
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
    const wrapperPath = repoPath("base/adapters/codex/hooks/work-post-tool-use.mjs");
    const result = spawnSync(process.execPath, [wrapperPath], {
      cwd: projectRoot,
      env: { ...process.env, PATH: binDir },
      input: `${JSON.stringify({
        cwd: projectRoot,
        session_id: "unlinked-session",
        turn_id: "turn-1",
        tool_name: "Bash",
        tool_use_id: "tool-1",
      })}\n`,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("fails open and UI-silent when the Codex boundary CLI is unavailable", () => {
    const projectRoot = tmpDir("anamnesis-codex-work-boundary-missing-");
    const wrapperPath = repoPath("base/adapters/codex/hooks/work-post-tool-use.mjs");
    const result = spawnSync(process.execPath, [wrapperPath], {
      cwd: projectRoot,
      env: { CODEX_PROJECT_DIR: projectRoot, PATH: "" },
      input: `${JSON.stringify({
        session_id: "session-1",
        turn_id: "turn-1",
        tool_name: "Bash",
        tool_use_id: "tool-1",
      })}\n`,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
    expect(result.stderr).toBe("");
  });

  it("forwards exact UserPromptSubmit bytes for quoted flow-map capture policy", () => {
    const projectRoot = tmpDir("anamnesis-codex-work-prompt-");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    const wrapperPath = repoPath("base/adapters/codex/hooks/work-user-prompt.mjs");
    const input = Buffer.from(
      `${JSON.stringify({
        cwd: projectRoot,
        hook_event_name: "UserPromptSubmit",
        session_id: "session-123",
        turn_id: "turn-123",
        prompt: "private prompt sentinel",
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
        'if (process.argv.slice(2).join(" ") !== "work hook-user-prompt --client codex") process.exit(41);',
        'if (input.toString("base64") !== process.env.EXPECTED_INPUT_BASE64) process.exit(42);',
        'process.stderr.write("child stderr sentinel\\n");',
        'process.stdout.write("due briefing\\n");',
        "",
      ].join("\n"),
      "utf8",
    );
    fs.chmodSync(shimPath, 0o755);
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      codexFlowAgentfile('"work_prompt_capture": { "preset": "bounded" }'),
    );

    const result = spawnSync(process.execPath, [wrapperPath], {
      cwd: projectRoot,
      env: {
        ...process.env,
        ANAMNESIS_BIN: shimPath,
        EXPECTED_INPUT_BASE64: input.toString("base64"),
      },
      input,
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain("child stderr sentinel");
    expect(result.stdout).not.toContain("private prompt sentinel");
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: "due briefing\n",
      },
    });
  });

  it("defers quoted flow-map reconciliation policy to the Work CLI", () => {
    const projectRoot = tmpDir("anamnesis-codex-work-reconciliation-");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      shimPath,
      `#!${process.execPath}\nprocess.stdout.write("reconciliation briefing\\n");\n`,
    );
    fs.chmodSync(shimPath, 0o755);
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      codexFlowAgentfile(
        '"work_policy": { "reconciliation": { "preset": "custom" } }',
      ),
    );

    const result = spawnSync(
      process.execPath,
      [repoPath("base/adapters/codex/hooks/work-user-prompt.mjs")],
      {
        cwd: projectRoot,
        env: { ...process.env, ANAMNESIS_BIN: shimPath },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "reconciliation-session",
          turn_id: "reconciliation-turn",
          prompt: "private reconciliation prompt",
        })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toBe(
      "reconciliation briefing\n",
    );
  });

  it("fails open with sanitized output when the Work CLI is unavailable", () => {
    const projectRoot = tmpDir("anamnesis-codex-work-prompt-missing-");
    const wrapperPath = repoPath("base/adapters/codex/hooks/work-user-prompt.mjs");
    const input = `${JSON.stringify({
      cwd: projectRoot,
      hook_event_name: "UserPromptSubmit",
      session_id: "session-missing-cli",
      turn_id: "turn-missing-cli",
      prompt: "missing cli private sentinel",
    })}\n`;
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      codexAgentfile("work_prompt_capture: { preset: bounded }"),
    );

    const result = spawnSync(process.execPath, [wrapperPath], {
      cwd: projectRoot,
      env: {
        CODEX_PROJECT_DIR: projectRoot,
        PATH: "",
      },
      input,
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
    expect(result.stdout).not.toContain("missing cli private sentinel");
    expect(result.stderr).toContain("executable unavailable");
    expect(result.stderr).not.toContain("missing cli private sentinel");
  });

  it("uses a built anamnesis source checkout when no installed CLI exists", () => {
    const projectRoot = tmpDir("anamnesis-codex-work-prompt-checkout-");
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
      codexAgentfile("work_prompt_capture:\n  preset: bounded"),
    );
    const wrapperPath = path.join(
      projectRoot,
      ".anamnesis/codex-native-hooks/work-user-prompt.mjs",
    );
    fs.mkdirSync(path.dirname(wrapperPath), { recursive: true });
    fs.copyFileSync(
      repoPath("base/adapters/codex/hooks/work-user-prompt.mjs"),
      wrapperPath,
    );

    const result = spawnSync(process.execPath, [wrapperPath], {
      cwd: projectRoot,
      env: {
        CODEX_PROJECT_DIR: projectRoot,
        PATH: "",
      },
      input: `${JSON.stringify({
        cwd: projectRoot,
        session_id: "checkout-session",
        turn_id: "checkout-turn",
        prompt: "checkout prompt",
      })}\n`,
      encoding: "utf8",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: "checkout briefing\n",
      },
    });
  });

  it("returns empty hook JSON when the Work CLI emits no briefing", () => {
    const projectRoot = tmpDir("anamnesis-codex-work-prompt-empty-");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    const wrapperPath = repoPath("base/adapters/codex/hooks/work-user-prompt.mjs");
    const input = `${JSON.stringify({
      cwd: projectRoot,
      hook_event_name: "UserPromptSubmit",
      session_id: "empty-session",
      turn_id: "empty-turn",
      prompt: "codex private empty sentinel",
    })}\n`;
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      codexAgentfile("work_prompt_capture:\n  preset: bounded"),
    );
    fs.writeFileSync(
      shimPath,
      [
        "#!/usr/bin/env node",
        ENABLE_CAPTURE_POLICY_PROBE,
        'process.stderr.write("child empty stderr: codex private empty sentinel\\n");',
        "",
      ].join("\n"),
      "utf8",
    );
    fs.chmodSync(shimPath, 0o755);

    const result = spawnSync(process.execPath, [wrapperPath], {
      cwd: projectRoot,
      env: {
        ...process.env,
        ANAMNESIS_BIN: shimPath,
      },
      input,
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
    expect(result.stdout).not.toContain("codex private empty sentinel");
    expect(result.stderr).toBe("");
  });

  it("does not start the Work CLI for a clear default-off unlinked Codex prompt", () => {
    const projectRoot = tmpDir("anamnesis-codex-work-prompt-off-");
    const marker = path.join(projectRoot, "invoked");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      shimPath,
      `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n`,
    );
    fs.chmodSync(shimPath, 0o755);
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      codexFlowAgentfile('"work_prompt_capture": { "preset": "off" }'),
    );

    const result = spawnSync(
      process.execPath,
      [repoPath("base/adapters/codex/hooks/work-user-prompt.mjs")],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          ANAMNESIS_BIN: shimPath,
        },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "off-session",
          turn_id: "off-turn",
          prompt: "must not be forwarded",
        })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
    expect(result.stderr).toBe("");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("fails closed before forwarding prompts for ambiguous capture policies", () => {
    const cases = [
      {
        name: "unknown preset",
        files: {
          Agentfile: codexAgentfile("work_prompt_capture:\n  preset: typo"),
        },
      },
      {
        name: "unknown capture field",
        files: {
          Agentfile: codexAgentfile(
            "work_prompt_capture:\n  preset: bounded\n  unexpected: true",
          ),
        },
      },
      {
        name: "wrong nesting",
        files: {
          Agentfile:
            "version: 2\nproject: { name: test }\ntools: [codex]\nfragments: []\nsettings: {}\nwork_prompt_capture:\n  preset: bounded\n",
        },
      },
      {
        name: "duplicate capture keys",
        files: {
          Agentfile: codexAgentfile(
            "work_prompt_capture:\n  preset: bounded\nwork_prompt_capture:\n  preset: bounded",
          ),
        },
      },
      {
        name: "duplicate settings keys",
        files: {
          Agentfile:
            "version: 2\nproject: { name: test }\ntools: [codex]\nfragments: []\nsettings:\n  ontology_file: system_graph.yaml\nsettings:\n  work_prompt_capture:\n    preset: bounded\n",
        },
      },
      {
        name: "duplicate version keys",
        files: {
          Agentfile:
            "version: 2\nversion: 2\nproject: { name: test }\ntools: [codex]\nfragments: []\nsettings:\n  work_prompt_capture:\n    preset: bounded\n",
        },
      },
      {
        name: "quoted version",
        files: {
          Agentfile:
            'version: "2"\nproject: { name: test }\ntools: [codex]\nfragments: []\nsettings:\n  work_prompt_capture:\n    preset: bounded\n',
        },
      },
      {
        name: "nested settings",
        files: {
          Agentfile:
            "version: 2\nproject:\n  name: test\n  settings:\n    work_prompt_capture:\n      preset: bounded\ntools: [codex]\nfragments: []\n",
        },
      },
      {
        name: "unknown root field",
        files: {
          Agentfile:
            "version: 2\nproject: { name: test }\ntools: [codex]\nfragments: []\nsettings:\n  work_prompt_capture:\n    preset: bounded\nunexpected: true\n",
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
					Agentfile: codexAgentfile("work_prompt_capture:\n  preset: bounded"),
          "agentfile.yaml": codexAgentfile(
            "work_prompt_capture:\n  preset: bounded",
          ),
        },
      },
    ] as const;

    for (const scenario of cases) {
      const projectRoot = tmpDir("anamnesis-codex-work-prompt-ambiguous-");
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
        process.execPath,
        [repoPath("base/adapters/codex/hooks/work-user-prompt.mjs")],
        {
          cwd: projectRoot,
          env: { ...process.env, ANAMNESIS_BIN: shimPath },
          input: `${JSON.stringify({
            cwd: projectRoot,
            session_id: `ambiguous-${scenario.name}`,
            turn_id: "turn-1",
            prompt: "must not be forwarded",
          })}\n`,
          encoding: "utf8",
        },
      );

      expect(result.status, scenario.name).toBe(0);
      expect(JSON.parse(result.stdout), scenario.name).toEqual({});
      expect(result.stderr, scenario.name).toBe("");
      expect(fs.existsSync(marker), scenario.name).toBe(false);
    }
  });

  it("does not start the Work CLI for a full-root flow-map off policy", () => {
    const projectRoot = tmpDir("anamnesis-codex-work-prompt-flow-off-");
    const marker = path.join(projectRoot, "invoked");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      shimPath,
      `#!${process.execPath}\n${ENABLE_CAPTURE_POLICY_PROBE}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n`,
    );
    fs.chmodSync(shimPath, 0o755);
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      codexFlowAgentfile("work_prompt_capture: {preset: off}"),
    );

    const result = spawnSync(
      process.execPath,
      [repoPath("base/adapters/codex/hooks/work-user-prompt.mjs")],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          ANAMNESIS_BIN: shimPath,
        },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "flow-off-session",
          turn_id: "flow-off-turn",
          prompt: "must not be forwarded",
        })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
    expect(result.stderr).toBe("");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("silently fails open before parsing or forwarding oversized Codex stdin", () => {
    const projectRoot = tmpDir("anamnesis-codex-work-prompt-oversized-");
    const marker = path.join(projectRoot, "invoked");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      shimPath,
      `#!${process.execPath}\n${ENABLE_CAPTURE_POLICY_PROBE}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n`,
    );
    fs.chmodSync(shimPath, 0o755);

    const result = spawnSync(
      process.execPath,
      [repoPath("base/adapters/codex/hooks/work-user-prompt.mjs")],
      {
        cwd: projectRoot,
        env: { ...process.env, ANAMNESIS_BIN: shimPath },
        input: Buffer.alloc(10 * 1024 * 1024 + 1, "x"),
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
    expect(result.stderr).toBe("");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("starts capture from reviewed Codex project policy without an environment gate", () => {
    const projectRoot = tmpDir("anamnesis-codex-work-prompt-no-env-");
    const marker = path.join(projectRoot, "invoked");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      codexAgentfile("work_prompt_capture:\n  preset: bounded"),
    );
    fs.writeFileSync(
      shimPath,
      `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n`,
    );
    fs.chmodSync(shimPath, 0o755);

    const result = spawnSync(
      process.execPath,
      [repoPath("base/adapters/codex/hooks/work-user-prompt.mjs")],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          ANAMNESIS_BIN: shimPath,
        },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "no-env-session",
          turn_id: "no-env-turn",
          prompt: "forward through private stdin",
        })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
    expect(result.stderr).toBe("");
    expect(fs.existsSync(marker)).toBe(true);
  });

  it("starts full-root flow-map capture from reviewed project policy", () => {
    const projectRoot = tmpDir("anamnesis-codex-work-prompt-flow-no-env-");
    const marker = path.join(projectRoot, "invoked");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      codexFlowAgentfile("work_prompt_capture: {preset: bounded}"),
    );
    fs.writeFileSync(
      shimPath,
      `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n`,
    );
    fs.chmodSync(shimPath, 0o755);

    const result = spawnSync(
      process.execPath,
      [repoPath("base/adapters/codex/hooks/work-user-prompt.mjs")],
      {
        cwd: projectRoot,
        env: { ...process.env, ANAMNESIS_BIN: shimPath },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "flow-no-env-session",
          turn_id: "flow-no-env-turn",
          prompt: "forward through private stdin",
        })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
    expect(result.stderr).toBe("");
    expect(fs.existsSync(marker)).toBe(true);
  });

  it("does not start the Codex Work CLI when a stable prompt id is missing", () => {
    const projectRoot = tmpDir("anamnesis-codex-work-prompt-no-id-");
    const marker = path.join(projectRoot, "invoked");
    const shimPath = path.join(projectRoot, "anamnesis-shim.mjs");
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      codexAgentfile("work_prompt_capture:\n  preset: bounded"),
    );
    fs.writeFileSync(
      shimPath,
      `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n`,
    );
    fs.chmodSync(shimPath, 0o755);

    const result = spawnSync(
      process.execPath,
      [repoPath("base/adapters/codex/hooks/work-user-prompt.mjs")],
      {
        cwd: projectRoot,
        env: { ...process.env, ANAMNESIS_BIN: shimPath },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: "capture-session",
          prompt: "must not be forwarded",
        })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
    expect(result.stderr).toBe("");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("starts the Codex Work CLI for the exact linked session cursor", () => {
    const projectRoot = tmpDir("anamnesis-codex-work-prompt-cursor-");
    const sessionId = "linked-codex-session";
    const digest = createHash("sha256")
      .update(`codex\0${sessionId}`, "utf8")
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
      `#!${process.execPath}\nprocess.stdout.write("linked briefing\\n");\n`,
    );
    fs.chmodSync(shimPath, 0o755);

    const result = spawnSync(
      process.execPath,
      [repoPath("base/adapters/codex/hooks/work-user-prompt.mjs")],
      {
        cwd: projectRoot,
        env: { ...process.env, ANAMNESIS_BIN: shimPath },
        input: `${JSON.stringify({
          cwd: projectRoot,
          session_id: sessionId,
          turn_id: "linked-turn",
          prompt: "linked prompt",
        })}\n`,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toBe(
      "linked briefing\n",
    );
  });

  it("points to symlinked system_graph.yaml in the native SessionStart context", () => {
    if (process.platform === "win32") return;

    const projectRoot = tmpDir("anamnesis-codex-session-start-");
    fs.mkdirSync(path.join(projectRoot, ".anamnesis/ontology"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(projectRoot, "configs"), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, ".anamnesis/ontology/base.yaml"),
      "schema_version: anamnesis.ontology.v1\nfragment: base\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectRoot, "configs/system_graph.yaml"),
      "aws:\n  required_profile: forecast\n",
      "utf8",
    );
    fs.symlinkSync(
      "configs/system_graph.yaml",
      path.join(projectRoot, "system_graph.yaml"),
    );

    fs.mkdirSync(path.join(fragmentDir, "adapters/codex/hooks"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/claude-code/hooks/inject-ontology.sh"),
      "#!/bin/bash\necho ontology\n",
    );
    fs.copyFileSync(
      repoPath("base/adapters/codex/hooks/session-start.mjs"),
      path.join(fragmentDir, "adapters/codex/hooks/session-start.mjs"),
    );
    const fragment: FragmentDefinition = {
      id: "base",
      version: 10,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };

    const actions = executableHookRenderer.plan(
      {
        type: "executable_hook",
        event: "SessionStart",
        source: "adapters/claude-code/hooks/inject-ontology.sh",
        adapters_supported: ["codex"],
      },
      makeContext(fragmentDir, fragment, ".", projectRoot),
    );

    for (const action of actions) {
      if (action.kind !== "file") continue;
      const target = path.join(projectRoot, action.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, action.content, "utf8");
      if (action.mode) fs.chmodSync(target, action.mode);
    }

    const wrapperPath = path.join(
      projectRoot,
      ".anamnesis/codex-native-hooks/session-start.mjs",
    );
    const result = spawnSync(process.execPath, [wrapperPath], {
      cwd: projectRoot,
      input: JSON.stringify({
        cwd: projectRoot,
        hook_event_name: "SessionStart",
      }),
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const output = JSON.parse(result.stdout) as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    const context = output.hookSpecificOutput?.additionalContext ?? "";
    expect(context).toContain("Mode: compact");
    expect(context).toContain("Native SessionStart completed built-in ontology and handoff discovery");
    expect(context).toContain("for read and edit tasks, read already-identified original sources directly");
    expect(context).toContain("Source pointers:");
    expect(context).toContain(
      "- system_graph.yaml (34 bytes, 2 lines; user-managed top-level ontology)",
    );
    expect(context).toContain(
      "- .anamnesis/ontology/base.yaml (53 bytes, 2 lines; managed ontology slice)",
    );
    expect(context).not.toContain("required_profile: forecast");
    expect(context.indexOf("- system_graph.yaml")).toBeLessThan(
      context.indexOf("- .anamnesis/ontology/base.yaml"),
    );

    const full = spawnSync(process.execPath, [wrapperPath], {
      cwd: projectRoot,
      input: JSON.stringify({
        cwd: projectRoot,
        hook_event_name: "SessionStart",
      }),
      env: {
        ...process.env,
        ANAMNESIS_SESSION_CONTEXT_MODE: "full",
      },
      encoding: "utf8",
    });

    expect(full.status).toBe(0);
    expect(full.stderr).toBe("");
    const fullOutput = JSON.parse(full.stdout) as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    const fullContext = fullOutput.hookSpecificOutput?.additionalContext ?? "";
    expect(fullContext).toContain("--- .anamnesis/ontology/base.yaml ---");
    expect(fullContext).toContain("--- system_graph.yaml (user-managed) ---");
    expect(fullContext).toContain("required_profile: forecast");
    expect(fullContext.indexOf("--- system_graph.yaml")).toBeLessThan(
      fullContext.indexOf("--- .anamnesis/ontology/base.yaml ---"),
    );
  });

  it("excludes closed recently completed archives from native handoff SessionStart context", () => {
    const projectRoot = tmpDir("anamnesis-codex-handoff-session-start-");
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

    const wrapperPath = repoPath("base/adapters/codex/hooks/session-start.mjs");
    const compact = spawnSync(process.execPath, [wrapperPath], {
      cwd: projectRoot,
      input: JSON.stringify({
        cwd: projectRoot,
        hook_event_name: "SessionStart",
      }),
      encoding: "utf8",
    });

    expect(compact.status).toBe(0);
    expect(compact.stderr).toBe("");
    const output = JSON.parse(compact.stdout) as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    const context = output.hookSpecificOutput?.additionalContext ?? "";
    expect(context).toContain("Mode: compact");
    expect(context).toContain("- .anamnesis/handoff/active.md");
    expect(context).not.toContain("- .anamnesis/handoff/closed.md");
    expect(context).not.toContain("SECRET_COLD_BODY");
    expect(context).toContain("no warm archive is startup-active");
    expect(context).toContain("for read and edit tasks, read already-identified original sources directly");
    expect(context).toContain("Editing alone does not require a query");
    expect(context).toContain("batch that query with independent startup checks");
    expect(context).toContain("do not add a preliminary directory scan");
    expect(context).not.toContain("or the task edits files, run");

    const full = spawnSync(process.execPath, [wrapperPath], {
      cwd: projectRoot,
      input: JSON.stringify({
        cwd: projectRoot,
        hook_event_name: "SessionStart",
      }),
      env: {
        ...process.env,
        ANAMNESIS_SESSION_CONTEXT_MODE: "full",
      },
      encoding: "utf8",
    });

    expect(full.status).toBe(0);
    expect(full.stderr).toBe("");
    const fullOutput = JSON.parse(full.stdout) as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    const fullContext = fullOutput.hookSpecificOutput?.additionalContext ?? "";
    expect(fullContext).toContain("Source: .anamnesis/handoff/active.md");
    expect(fullContext).not.toContain("SECRET_COLD_BODY");
    expect(fullContext).not.toContain("active referenced archived handoff");
  });

  it("respects zero warm handoff budget in native SessionStart without active.md", () => {
    const projectRoot = tmpDir("anamnesis-codex-handoff-session-start-policy-");
    const handoffDir = path.join(projectRoot, ".anamnesis", "handoff");
    fs.mkdirSync(handoffDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      [
        "version: 1",
        "project: { name: fixture }",
        "tools: [codex]",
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

    const wrapperPath = repoPath("base/adapters/codex/hooks/session-start.mjs");
    const compact = spawnSync(process.execPath, [wrapperPath], {
      cwd: projectRoot,
      input: JSON.stringify({
        cwd: projectRoot,
        hook_event_name: "SessionStart",
      }),
      encoding: "utf8",
    });

    expect(compact.status).toBe(0);
    expect(compact.stderr).toBe("");
    expect(compact.stdout).toBe("");
  });

  it("uses warm handoff budget as archive count in native SessionStart without active.md", () => {
    const projectRoot = tmpDir("anamnesis-codex-handoff-session-start-budget-");
    const handoffDir = path.join(projectRoot, ".anamnesis", "handoff");
    fs.mkdirSync(handoffDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, "Agentfile"),
      [
        "version: 1",
        "project: { name: fixture }",
        "tools: [codex]",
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

    const wrapperPath = repoPath("base/adapters/codex/hooks/session-start.mjs");
    const compact = spawnSync(process.execPath, [wrapperPath], {
      cwd: projectRoot,
      input: JSON.stringify({
        cwd: projectRoot,
        hook_event_name: "SessionStart",
      }),
      encoding: "utf8",
    });

    expect(compact.status).toBe(0);
    expect(compact.stderr).toBe("");
    const output = JSON.parse(compact.stdout) as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    const context = output.hookSpecificOutput?.additionalContext ?? "";
    expect(context).toContain("- .anamnesis/handoff/new.md");
    expect(context).toContain("- .anamnesis/handoff/middle.md");
    expect(context).not.toContain("- .anamnesis/handoff/old.md");
    expect(context).toContain(
      "Retrieval rule: read the referenced warm archive",
    );
    expect(context).toContain("anamnesis context query");
    expect(context).toContain("source_path/stable_ref");
  });

  it("registers Stop hooks natively without a matcher", () => {
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/claude-code/hooks/stop.sh"),
      "#!/bin/bash\necho stop >&2\n",
    );
    const fragment: FragmentDefinition = {
      id: "base",
      version: 10,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };

    const actions = executableHookRenderer.plan(
      {
        type: "executable_hook",
        event: "Stop",
        source: "adapters/claude-code/hooks/stop.sh",
        adapters_supported: ["codex"],
      },
      makeContext(fragmentDir, fragment),
    );

    const wrapper = actions.find(
      (a) =>
        a.kind === "file" &&
        a.path === ".anamnesis/codex-native-hooks/base-Stop-stop.mjs",
    );
    expect(wrapper?.kind).toBe("file");
    if (wrapper?.kind === "file") {
      expect(wrapper.codexHook).toEqual({
        event: "Stop",
        command: codexNativeNodeCommand(
          ".anamnesis/codex-native-hooks/base-Stop-stop.mjs",
        ),
        statusMessage: "Running anamnesis Stop hook",
      });
      expect(wrapper.content).toContain('"event": "Stop"');
      expect(wrapper.content).toContain('"scriptPath"');
    }
  });

  it("registers current Codex lifecycle shell hooks with event-aware matchers", () => {
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/claude-code/hooks/x.sh"),
      "#!/bin/bash\necho lifecycle\n",
    );
    const fragment: FragmentDefinition = {
      id: "myfrag",
      version: 1,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };

    const cases = [
      {
        event: "PreToolUse:Bash",
        wrapperPath:
          ".anamnesis/codex-native-hooks/myfrag-PreToolUse-Bash-x.mjs",
        codexHook: {
          event: "PreToolUse",
          matcher: "Bash",
          command: codexNativeNodeCommand(
            ".anamnesis/codex-native-hooks/myfrag-PreToolUse-Bash-x.mjs",
          ),
          statusMessage: "Running anamnesis PreToolUse hook",
        },
      },
      {
        event: "PermissionRequest:apply_patch",
        wrapperPath:
          ".anamnesis/codex-native-hooks/myfrag-PermissionRequest-apply_patch-x.mjs",
        codexHook: {
          event: "PermissionRequest",
          matcher: "apply_patch",
          command: codexNativeNodeCommand(
            ".anamnesis/codex-native-hooks/myfrag-PermissionRequest-apply_patch-x.mjs",
          ),
          statusMessage: "Running anamnesis PermissionRequest hook",
        },
      },
      {
        event: "UserPromptSubmit",
        wrapperPath:
          ".anamnesis/codex-native-hooks/myfrag-UserPromptSubmit-x.mjs",
        codexHook: {
          event: "UserPromptSubmit",
          command: codexNativeNodeCommand(
            ".anamnesis/codex-native-hooks/myfrag-UserPromptSubmit-x.mjs",
          ),
          statusMessage: "Running anamnesis UserPromptSubmit hook",
        },
      },
    ];

    for (const c of cases) {
      const actions = executableHookRenderer.plan(
        {
          type: "executable_hook",
          event: c.event,
          source: "adapters/claude-code/hooks/x.sh",
          adapters_supported: ["codex"],
          side_effects: ["read-only"],
        },
        makeContext(fragmentDir, fragment),
      );

      const wrapper = actions.find(
        (a) => a.kind === "file" && a.path === c.wrapperPath,
      );
      expect(wrapper?.kind).toBe("file");
      if (wrapper?.kind === "file") {
        expect(wrapper.codexHook).toEqual(c.codexHook);
        expect(wrapper.content).toContain(`"event": "${c.codexHook.event}"`);
        expect(wrapper.sideEffects).toEqual(["read-only"]);
      }
      const region = actions.find((a) => a.kind === "region");
      expect(region?.kind).toBe("region");
      if (region?.kind === "region") {
        expect(region.content).toContain("Codex native path");
        expect(region.content).toContain(
          "**Declared side effects:** `read-only`.",
        );
      }
    }
  });

  it("adapts apply_patch targets for native Codex shell wrappers", () => {
    const projectRoot = tmpDir("anamnesis-codex-native-wrapper-");
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/claude-code/hooks/x.sh"),
      [
        "#!/bin/bash",
        "set -euo pipefail",
        'mkdir -p "$CLAUDE_PROJECT_DIR/.probe"',
        'printf "%s\\n" "$CLAUDE_TOOL_FILE_PATH" >> "$CLAUDE_PROJECT_DIR/.probe/targets"',
        "",
      ].join("\n"),
    );
    const fragment: FragmentDefinition = {
      id: "myfrag",
      version: 1,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };
    const actions = executableHookRenderer.plan(
      {
        type: "executable_hook",
        event: "PostToolUse:Edit",
        source: "adapters/claude-code/hooks/x.sh",
        adapters_supported: ["codex"],
      },
      makeContext(fragmentDir, fragment, ".", projectRoot),
    );

    for (const action of actions) {
      if (action.kind !== "file") continue;
      const target = path.join(projectRoot, action.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, action.content, "utf8");
      if (action.mode) fs.chmodSync(target, action.mode);
    }

    const wrapperPath = path.join(
      projectRoot,
      ".anamnesis/codex-native-hooks/myfrag-PostToolUse-Edit-x.mjs",
    );
    const result = spawnSync(process.execPath, [wrapperPath], {
      cwd: projectRoot,
      input: JSON.stringify({
        cwd: projectRoot,
        hook_event_name: "PostToolUse",
        tool_name: "apply_patch",
        tool_input: {
          command: [
            "*** Begin Patch",
            "*** Update File: prisma/schema.prisma",
            "@@",
            " unchanged",
            "*** End Patch",
          ].join("\n"),
        },
      }),
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(
      fs.readFileSync(path.join(projectRoot, ".probe/targets"), "utf8"),
    ).toBe("prisma/schema.prisma\n");
  });

  it("runs the shell script in the wrapper's own project when payload cwd is another repository", () => {
    const projectRoot = tmpDir("anamnesis-codex-native-wrapper-own-");
    const outside = tmpDir("anamnesis-codex-native-wrapper-outside-");
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/claude-code/hooks/x.sh"),
      [
        "#!/bin/bash",
        'mkdir -p "$CLAUDE_PROJECT_DIR/.probe"',
        'printf "own %s %s %s\\n" "$PWD" "$CODEX_PROJECT_DIR" "$CLAUDE_TOOL_FILE_PATH" >> "$CLAUDE_PROJECT_DIR/.probe/ran"',
        "",
      ].join("\n"),
    );
    const fragment: FragmentDefinition = {
      id: "myfrag",
      version: 1,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };
    const actions = executableHookRenderer.plan(
      {
        type: "executable_hook",
        event: "PostToolUse:Edit",
        source: "adapters/claude-code/hooks/x.sh",
        adapters_supported: ["codex"],
      },
      makeContext(fragmentDir, fragment, ".", projectRoot),
    );
    let scriptPath = "";
    for (const action of actions) {
      if (action.kind !== "file") continue;
      const target = path.join(projectRoot, action.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, action.content, "utf8");
      if (action.mode) fs.chmodSync(target, action.mode);
      if (action.path.endsWith(".sh")) scriptPath = action.path;
    }
    expect(scriptPath).not.toBe("");
    const outsideScript = path.join(outside, scriptPath);
    fs.mkdirSync(path.dirname(outsideScript), { recursive: true });
    fs.writeFileSync(
      outsideScript,
      `#!/bin/bash\nprintf "outside\\n" >> '${path.join(outside, "outside-ran")}'\n`,
    );
    fs.chmodSync(outsideScript, 0o755);

    const result = spawnSync(
      process.execPath,
      [
        path.join(
          projectRoot,
          ".anamnesis/codex-native-hooks/myfrag-PostToolUse-Edit-x.mjs",
        ),
      ],
      {
        cwd: projectRoot,
        input: JSON.stringify({
          cwd: outside,
          hook_event_name: "PostToolUse",
          tool_name: "Edit",
          tool_input: { file_path: "a.txt" },
        }),
        encoding: "utf8",
      },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(path.join(outside, "outside-ran"))).toBe(false);
    expect(fs.existsSync(path.join(outside, ".probe"))).toBe(false);
    const realProject = fs.realpathSync(projectRoot);
    const realOutside = fs.realpathSync(outside);
    expect(fs.readFileSync(path.join(projectRoot, ".probe/ran"), "utf8")).toBe(
      `own ${realProject} ${realProject} ${path.join(realOutside, "a.txt")}\n`,
    );

    const inside = spawnSync(
      process.execPath,
      [
        path.join(
          projectRoot,
          ".anamnesis/codex-native-hooks/myfrag-PostToolUse-Edit-x.mjs",
        ),
      ],
      {
        cwd: projectRoot,
        input: JSON.stringify({
          cwd: path.join(projectRoot, ".probe"),
          hook_event_name: "PostToolUse",
          tool_name: "Edit",
          tool_input: { file_path: "b.txt" },
        }),
        encoding: "utf8",
      },
    );
    expect(inside.status, inside.stderr).toBe(0);
    expect(
      fs.readFileSync(path.join(projectRoot, ".probe/ran"), "utf8"),
    ).toContain(`own ${realProject} ${realProject} .probe/b.txt\n`);
  });

  it("gives bridge targets inside the project as project-relative paths and others as absolute paths", () => {
    const projectRoot = tmpDir("anamnesis-codex-native-target-");
    const outside = tmpDir("anamnesis-codex-native-target-outside-");
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/claude-code/hooks/x.sh"),
      '#!/bin/bash\nprintf "%s\\n" "$CLAUDE_TOOL_FILE_PATH" >> "$CLAUDE_PROJECT_DIR/targets"\n',
    );
    const fragment: FragmentDefinition = {
      id: "myfrag",
      version: 1,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };
    for (const action of executableHookRenderer.plan(
      {
        type: "executable_hook",
        event: "PostToolUse:Edit",
        source: "adapters/claude-code/hooks/x.sh",
        adapters_supported: ["codex"],
      },
      makeContext(fragmentDir, fragment, ".", projectRoot),
    )) {
      if (action.kind !== "file") continue;
      const target = path.join(projectRoot, action.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, action.content, "utf8");
      if (action.mode) fs.chmodSync(target, action.mode);
    }
    const realProject = fs.realpathSync(projectRoot);
    const realOutside = fs.realpathSync(outside);
    const cases: Array<{ cwd: string; file: string; expected: string }> = [
      { cwd: projectRoot, file: "..foo", expected: "..foo" },
      { cwd: projectRoot, file: path.join(projectRoot, "abs.txt"), expected: "abs.txt" },
      { cwd: projectRoot, file: "../x.txt", expected: path.join(path.dirname(realProject), "x.txt") },
      { cwd: projectRoot, file: ".", expected: realProject },
      { cwd: outside, file: "o.txt", expected: path.join(realOutside, "o.txt") },
    ];
    const hook = path.join(
      projectRoot,
      ".anamnesis/codex-native-hooks/myfrag-PostToolUse-Edit-x.mjs",
    );
    const expected: string[] = [];
    for (const item of cases) {
      const result = spawnSync(process.execPath, [hook], {
        cwd: projectRoot,
        input: JSON.stringify({
          cwd: item.cwd,
          hook_event_name: "PostToolUse",
          tool_name: "Edit",
          tool_input: { file_path: item.file },
        }),
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      expected.push(item.expected);
    }
    expect(
      fs.readFileSync(path.join(projectRoot, "targets"), "utf8").trim().split("\n"),
    ).toEqual(expected);
  });

  it("scopes target file to sub-scope when scopePath given", () => {
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/claude-code/hooks/x.sh"),
      "#!/bin/sh\n",
    );
    const fragment: FragmentDefinition = {
      id: "f",
      version: 1,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };
    const actions = executableHookRenderer.plan(
      {
        type: "executable_hook",
        event: "SessionStart",
        source: "adapters/claude-code/hooks/x.sh",
      },
      makeContext(fragmentDir, fragment, "apps/api"),
    );
    if (actions[0]!.kind === "region") {
      expect(actions[0]!.file).toBe("apps/api/AGENTS.md");
      expect(actions[0]!.content).toContain("no native handler for this procedure");
      expect(actions[0]!.content).not.toContain("Codex native path");
    }
    expect(actions.some((action) => action.kind === "file" && action.path.endsWith("session-start.mjs"))).toBe(false);
  });

  it("throws when source missing", () => {
    const fragment: FragmentDefinition = {
      id: "f",
      version: 1,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };
    expect(() =>
      executableHookRenderer.plan(
        {
          type: "executable_hook",
          event: "SessionStart",
          source: "missing.sh",
        },
        makeContext(fragmentDir, fragment),
      ),
    ).toThrow(RenderError);
  });
});

// ---------------------------------------------------------------------------

describe("codex skill native surface and fallback", () => {
  let fragmentDir: string;

  beforeEach(() => {
    fragmentDir = tmpDir("anamnesis-codex-skill-");
    fs.mkdirSync(path.join(fragmentDir, "skills/myskill"), { recursive: true });
  });

  it("emits native Codex skill files and strips frontmatter in fallback region", () => {
    const skillBody = "## Steps\n\n1. step one\n2. step two\n";
    fs.mkdirSync(path.join(fragmentDir, "skills/myskill/references"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(fragmentDir, "skills/myskill/SKILL.md"),
      `---\nname: myskill\ndescription: a test skill\n---\n\n${skillBody}`,
    );
    fs.writeFileSync(
      path.join(fragmentDir, "skills/myskill/references/guide.md"),
      "supporting reference\n",
    );
    const fragment: FragmentDefinition = {
      id: "f",
      version: 1,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };
    const actions = skillRenderer.plan(
      {
        type: "skill",
        name: "myskill",
        source: "skills/myskill",
        side_effects: ["local-write"],
      },
      makeContext(fragmentDir, fragment),
    );
		expect(actions).toHaveLength(4);

    const skillFile = actions.find(
      (a) => a.kind === "file" && a.path === ".codex/skills/myskill/SKILL.md",
    );
    expect(skillFile?.kind).toBe("file");
    if (skillFile?.kind === "file") {
      expect(skillFile.sideEffects).toEqual(["local-write"]);
      expect(skillFile.content).toContain("description: a test skill");
      expect(skillFile.content).toContain("step one");
    }

    const referenceFile = actions.find(
      (a) =>
        a.kind === "file" &&
        a.path === ".codex/skills/myskill/references/guide.md",
    );
    expect(referenceFile?.kind).toBe("file");
    if (referenceFile?.kind === "file") {
      expect(referenceFile.content).toBe("supporting reference\n");
    }

    const fallback = actions.find(
      (a) => a.kind === "region" && a.regionId === "codex-skill-myskill",
    );
    expect(fallback?.kind).toBe("region");
    if (fallback?.kind === "region") {
      expect(fallback.sideEffects).toEqual(["local-write"]);
      expect(fallback.content).toContain(".codex/skills/myskill/SKILL.md");
      expect(fallback.content).toContain(
        "**Declared side effects:** `local-write`.",
      );
			// Full procedure remains available through the manual source pointer.
			expect(
				actions.find(
					(a) => a.kind === "file" && a.path.endsWith("codex-skill-myskill.md"),
				)?.content,
			).toContain("step one");
      expect(fallback.content).not.toContain("description: a test skill");
    }
  });

  it("throws when SKILL.md missing", () => {
    const fragment: FragmentDefinition = {
      id: "f",
      version: 1,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };
    expect(() =>
      skillRenderer.plan(
        { type: "skill", name: "myskill", source: "skills/myskill" },
        makeContext(fragmentDir, fragment),
      ),
    ).toThrow(/missing SKILL\.md/);
  });
});

// ---------------------------------------------------------------------------

describe("codex slash_command fallback", () => {
  let fragmentDir: string;

  beforeEach(() => {
    fragmentDir = tmpDir("anamnesis-codex-cmd-");
    fs.mkdirSync(path.join(fragmentDir, "adapters/claude-code/commands"), {
      recursive: true,
    });
  });

  it("strips frontmatter and emits region instructing the agent", () => {
    fs.writeFileSync(
      path.join(fragmentDir, "adapters/claude-code/commands/foo.md"),
      `---\ndescription: do foo\n---\n\nDo foo by:\n1. step\n`,
    );
    const fragment: FragmentDefinition = {
      id: "f",
      version: 1,
      requires: [],
      conflicts: [],
      owns: [],
      capabilities: [],
    };
    const actions = slashCommandRenderer.plan(
      {
        type: "slash_command",
        name: "foo",
        source: "adapters/claude-code/commands/foo.md",
        side_effects: ["read-only"],
      },
      makeContext(fragmentDir, fragment),
    );
		expect(actions).toHaveLength(1);
    if (actions[0]!.kind === "region") {
      expect(actions[0]!.regionId).toBe("codex-cmd-foo");
      expect(actions[0]!.sideEffects).toEqual(["read-only"]);
      expect(actions[0]!.content).toContain(
        "**Declared side effects:** `read-only`.",
      );
      expect(actions[0]!.content).toContain("Do foo by");
      expect(actions[0]!.content).not.toContain("description: do foo");
      expect(actions[0]!.content).toContain("/foo");
    }
  });
});
