import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { repoPath } from "../util/repo_root.test-support.js";

const BASH = fs.existsSync("/bin/bash") ? "/bin/bash" : "bash";
const ONTOLOGY = "inject-ontology.sh";
const HANDOFF = "inject-handoff.sh";
const RULE = "rule: never rename the namespace";
const TASK = "- task one: finish the parser";
const GUIDANCE = [
  "프로젝트의 불변 관계",
  "이전 세션이 남긴",
  "Mode: compact",
  "The digest is a summary",
  "In-flight details",
];

describe.skipIf(process.platform === "win32")("Claude Code SessionStart hook input", () => {
  let project: string;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-hook-input-"));
    fs.mkdirSync(path.join(project, ".anamnesis/ontology"), { recursive: true });
    fs.mkdirSync(path.join(project, ".anamnesis/handoff"), { recursive: true });
    fs.writeFileSync(path.join(project, ".anamnesis/ontology/base.yaml"), `${RULE}\n`);
    fs.writeFileSync(
      path.join(project, ".anamnesis/handoff/active.md"),
      `# Active\n\n## Active tasks\n${TASK}\n`,
    );
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  function run(hook: string, input: string, mode = "compact"): string {
    const result = spawnSync(BASH, [repoPath("base/adapters/claude-code/hooks", hook)], {
      cwd: project,
      env: {
        ...process.env,
        ANAMNESIS_SESSION_CONTEXT_MODE: mode,
        CLAUDE_PROJECT_DIR: project,
      },
      input,
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    return result.stdout;
  }

  // The fields that Claude Code 2.1.357 sends.
  function payload(fields: Record<string, unknown>): string {
    return JSON.stringify({
      session_id: "session-1",
      cwd: project,
      hook_event_name: "SessionStart",
      ...fields,
    });
  }

  const subagent = { source: "compact", agent_id: "a1", agent_type: "general-purpose" };

  function expectShortOntology(output: string): void {
    expect(output).toContain("- .anamnesis/ontology/base.yaml (managed ontology slice;");
    expect(output).toContain(`- .anamnesis/ontology/base.yaml: ${RULE}`);
    for (const text of GUIDANCE) expect(output).not.toContain(text);
  }

  it("gives a subagent the rules and the source paths but no handoff", () => {
    expectShortOntology(run(ONTOLOGY, payload(subagent)));
    expect(run(HANDOFF, payload(subagent))).toBe("");
    expect(run(HANDOFF, payload(subagent), "full")).toBe("");
  });

  it("reads an indented payload", () => {
    const input = JSON.stringify(JSON.parse(payload(subagent)), null, 2);
    expect(run(HANDOFF, `${input}\n`)).toBe("");
  });

  it("keeps the rules and the active tasks of a main session after compaction", () => {
    const input = payload({ source: "compact" });
    expectShortOntology(run(ONTOLOGY, input));
    const handoff = run(HANDOFF, input);
    expect(handoff).toContain("- .anamnesis/handoff/active.md (");
    expect(handoff).toContain(TASK);
    expect(handoff).toContain("--- end of handoff ---");
    for (const text of GUIDANCE) expect(handoff).not.toContain(text);
  });

  it.each([
    ["no payload", () => ""],
    ["invalid JSON", () => "not json"],
    ["startup", () => payload({ source: "startup" })],
    ["a session started with --agent", () => payload({ source: "startup", agent_type: "reviewer" })],
    ["an empty agent_id", () => payload({ source: "startup", agent_id: "" })],
    [
      "a title that quotes the keys",
      () => payload({ source: "startup", session_title: '"agent_id":"a1","source":"compact"' }),
    ],
  ])("prints the full text for %s", (_name, input) => {
    const ontology = run(ONTOLOGY, input());
    expect(ontology).toContain(RULE);
    expect(ontology).toContain("프로젝트의 불변 관계");
    expect(ontology).toContain("The digest is a summary");
    const handoff = run(HANDOFF, input());
    expect(handoff).toContain(TASK);
    expect(handoff).toContain("이전 세션이 남긴");
    expect(handoff).toContain("In-flight details");
  });

  it("does not change full mode after compaction", () => {
    const compacted = payload({ source: "compact" });
    const started = payload({ source: "startup" });
    for (const hook of [ONTOLOGY, HANDOFF]) {
      expect(run(hook, compacted, "full")).toBe(run(hook, started, "full"));
    }
  });
});
