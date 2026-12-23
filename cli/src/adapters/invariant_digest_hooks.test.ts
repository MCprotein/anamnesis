import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invariantDigest } from "../core/invariant_digest.js";
import { repoPath } from "../util/repo_root.test-support.js";

const LONG_KOREAN = `rule: ${"가나다😀".repeat(200)}`;
const EXACT = `rule: ${"한".repeat(314)}`;
const SHORT = String.raw`rule: "short \t 100% & 금지"`;
const GRAPH = [
  "project: x",
  `  ${LONG_KOREAN}`,
  `  ${EXACT}`,
  `  ${EXACT}끝`,
  `  ${SHORT}`,
  `  rule: ${"a".repeat(400)}`,
  "",
].join("\n");
const MARKER = "… [truncated; full text: system_graph.yaml:";
const clip = (text: string): string => Array.from(text).slice(0, 320).join("");
const EXPECTED = [
  `- system_graph.yaml: ${clip(LONG_KOREAN)}${MARKER}2]`,
  `- system_graph.yaml: ${EXACT}`,
  `- system_graph.yaml: ${EXACT}${MARKER}4]`,
  `- system_graph.yaml: ${SHORT}`,
  `- system_graph.yaml: rule: ${"a".repeat(314)}${MARKER}6]`,
];

describe("SessionStart invariant digest line limit", () => {
  let projectRoot: string;

  beforeEach(() => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-digest-"));
    fs.writeFileSync(path.join(projectRoot, "system_graph.yaml"), GRAPH);
  });

  afterEach(() => {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  function runClaude(env: Record<string, string> = {}, fatal = true): string {
    const result = spawnSync(
      fs.existsSync("/bin/bash") ? "/bin/bash" : "bash",
      [repoPath("base/adapters/claude-code/hooks/inject-ontology.sh")],
      {
        cwd: projectRoot,
        env: { ...process.env, CLAUDE_PROJECT_DIR: projectRoot, ...env },
      },
    );
    expect(result.status, result.stderr.toString()).toBe(0);
    // comment: fatal decoding fails when the hook splits a UTF-8 character.
    return new TextDecoder("utf-8", { fatal }).decode(result.stdout);
  }

  function runCodex(env: Record<string, string> = {}): string {
    const result = spawnSync(
      process.execPath,
      [repoPath("base/adapters/codex/hooks/session-start.mjs")],
      {
        cwd: projectRoot,
        env: { ...process.env, ...env },
        input: JSON.stringify({ cwd: projectRoot, source: "startup" }),
        encoding: "utf8",
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  }

  function digestOf(output: string): string[] {
    const lines = output.split("\n");
    const start = lines.indexOf("Invariant digest:") + 1;
    return lines.slice(start, lines.indexOf("", start));
  }

  // comment: a locale that the system does not have acts as C, so macOS is the strict case.
  it.each(["C", "en_US.UTF-8", "ko_KR.eucKR"])("limits Claude Code lines in locale %s", (locale) => {
    if (process.platform === "win32") return;
    expect(digestOf(runClaude({ LC_ALL: locale }))).toEqual(EXPECTED);
  });

  it.each(["C", "en_US.UTF-8", "ko_KR.eucKR"])(
    "keeps every rule of a file with invalid UTF-8 in locale %s",
    (locale) => {
      const bytes = Buffer.concat([
        Buffer.from("note: "),
        Buffer.from([0xff]),
        Buffer.from("\n  금지: 앞 "),
        Buffer.from([0xc0]),
        Buffer.from(` 뒤\n  ${LONG_KOREAN}\n  MUST stay\n`),
      ]);
      fs.writeFileSync(path.join(projectRoot, "system_graph.yaml"), bytes);
      const expected = [
        "- system_graph.yaml: 금지: 앞 \uFFFD 뒤",
        `- system_graph.yaml: ${clip(LONG_KOREAN)}${MARKER}3]`,
        "- system_graph.yaml: MUST stay",
      ];
      const text = bytes.toString("utf8");
      expect(invariantDigest([{ path: "system_graph.yaml", text }])).toEqual(expected);
      expect(digestOf(runCodex())).toEqual(expected);
      if (process.platform === "win32") return;
      expect(digestOf(runClaude({ LC_ALL: locale }, false))).toEqual(expected);
    },
  );

  it("gives the same digest in Codex and in the CLI budget", () => {
    expect(digestOf(runCodex())).toEqual(EXPECTED);
    expect(invariantDigest([{ path: "system_graph.yaml", text: GRAPH }])).toEqual(
      EXPECTED,
    );
  });

  it("handles CRLF files the same way", () => {
    fs.writeFileSync(
      path.join(projectRoot, "system_graph.yaml"),
      GRAPH.replaceAll("\n", "\r\n"),
    );
    expect(digestOf(runCodex())).toEqual(EXPECTED);
    if (process.platform === "win32") return;
    expect(digestOf(runClaude())).toEqual(EXPECTED);
  });

  it("keeps whole lines in full mode", () => {
    const env = { ANAMNESIS_SESSION_CONTEXT_MODE: "full" };
    expect(runCodex(env)).toContain(LONG_KOREAN);
    if (process.platform === "win32") return;
    expect(runClaude(env)).toContain(LONG_KOREAN);
  });
});
