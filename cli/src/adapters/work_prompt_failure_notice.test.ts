import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SENTINEL = "private notice sentinel";
const BOUNDED = "work_prompt_capture: { preset: bounded }";
const RECONCILE = "work_policy: { reconciliation: { preset: frequent } }";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const CLIENTS = [
  ["claude-code", "base/adapters/claude-code/hooks/work-briefing.sh", "bash"],
  ["codex", "base/adapters/codex/hooks/work-user-prompt.mjs", process.execPath],
] as const;

// The fake CLI answers the policy probe and the Work command separately.
function runHook(
  [client, hook, runner]: (typeof CLIENTS)[number],
  settings: string[],
  probe: string,
  work: string,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-notice-"));
  dirs.push(root);
  const shim = path.join(root, "anamnesis-shim.cjs");
  const marker = path.join(root, "work-ran");
  fs.writeFileSync(
    path.join(root, "Agentfile"),
    `version: 2\nproject: { name: test }\ntools: [${client}]\nfragments: []\nsettings:\n${settings.map((line) => `  ${line}\n`).join("")}`,
  );
  fs.writeFileSync(
    shim,
    `#!${process.execPath}\nif (process.argv[3] === "hook-policy-probe") { ${probe} }\nelse { require("node:fs").writeFileSync(${JSON.stringify(marker)}, ""); process.stderr.write("${SENTINEL}"); ${work} }\n`,
  );
  fs.chmodSync(shim, 0o755);
  const result = spawnSync(runner, [path.join(REPO, hook)], {
    cwd: root,
    env: {
      ...process.env,
      ANAMNESIS_BIN: shim,
      ANAMNESIS_NODE: process.execPath,
      CLAUDE_PROJECT_DIR: root,
      CODEX_PROJECT_DIR: root,
    },
    input: `${JSON.stringify({
      cwd: root,
      session_id: "notice-session",
      prompt_id: "notice-prompt",
      turn_id: "notice-turn",
      prompt: SENTINEL,
    })}\n`,
    encoding: "utf8",
  });
  expect(result.status).toBe(0);
  expect(result.stdout + result.stderr).not.toContain(SENTINEL);
  const output = result.stdout.trim() === "" ? {} : JSON.parse(result.stdout);
  return { output, workRan: fs.existsSync(marker) };
}

const policy = (enabled: boolean) =>
  `process.stdout.write(JSON.stringify({ schema_version: "anamnesis.work-prompt-policy-probe.v1", capture_enabled: ${enabled} }));`;

describe.each(CLIENTS)("%s prompt hook failure notice", (...client) => {
  it.each([
    ["capture", [BOUNDED]],
    ["capture and reconciliation", [BOUNDED, RECONCILE]],
  ])("tells the user and runs no Work command if the probe fails with %s", (_name, settings) => {
    const { output, workRan } = runHook(client, settings, "process.exit(1);", "");
    expect(Object.keys(output)).toEqual(["systemMessage"]);
    expect(output.systemMessage).toContain("anamnesis --version");
    expect(workRan).toBe(false);
  });

  it.each([
    ["capture", [BOUNDED]],
    ["only reconciliation", [RECONCILE]],
  ])("tells the user if the Work command fails with %s", (_name, settings) => {
    const { output, workRan } = runHook(client, settings, policy(true), "process.exit(23);");
    expect(Object.keys(output)).toEqual(["systemMessage"]);
    expect(workRan).toBe(true);
  });

  it("says nothing if capture and reconciliation are off", () => {
    expect(runHook(client, [BOUNDED], policy(false), "")).toEqual({ output: {}, workRan: false });
  });
});
