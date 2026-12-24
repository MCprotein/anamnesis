import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
import { repoPath } from "../../util/repo_root.test-support.js";
import {
  CLAUDE_MD_REGION_ID,
  planClaudeMdEntrypoint,
} from "./claude_md.js";

const settings = {
  ontology_file: "system_graph.yaml",
  agents_md_path: "AGENTS.md",
  claude_md_path: "CLAUDE.md",
};

describe("Claude Code CLAUDE.md entrypoint", () => {
  it("plans a root CLAUDE.md managed region pointing at AGENTS.md", () => {
    const action = planClaudeMdEntrypoint({
      scopePath: ".",
      settings,
    });

    expect(action.kind).toBe("region");
    expect(action.file).toBe("CLAUDE.md");
    expect(action.regionId).toBe(CLAUDE_MD_REGION_ID);
    expect(action.content).toContain("Claude Code entrypoint");
    expect(action.content).toContain("\n@AGENTS.md\n");
    expect(action.content).toContain("canonical cross-agent project memory");
    expect(action.content).toContain("/ontology-enrich");
    expect(action.content).toContain("/handoff-prepare");
  });

  it("leaves the startup, handoff and context query rules to the AGENTS.md base region", () => {
    const { content } = planClaudeMdEntrypoint({ scopePath: ".", settings });
    const base = fs.readFileSync(repoPath("base/content/agents.snippet.md"), "utf8");
    for (const rule of [
      "Current focus",
      "Active tasks",
      "Recently completed",
      "anamnesis context query",
      "source_path",
    ]) {
      expect(content).not.toContain(rule);
      expect(base).toContain(rule);
    }
  });

  it("plans scope-local CLAUDE.md for monorepo scopes", () => {
    const action = planClaudeMdEntrypoint({
      scopePath: "apps/api",
      settings,
    });

    expect(action.file).toBe("apps/api/CLAUDE.md");
    expect(action.content).toContain("\n@AGENTS.md\n");
  });

  it("does not explain Codex sections, which Claude Code does not load", () => {
    const { content } = planClaudeMdEntrypoint({
      scopePath: ".",
      settings,
      workPromptCapture: true,
    });
    expect(content).not.toContain("codex");
    expect(content).not.toContain("Codex");
  });

  it("states the Work capture policy only when capture is on", () => {
    const off = planClaudeMdEntrypoint({ scopePath: ".", settings });
    const on = planClaudeMdEntrypoint({
      scopePath: ".",
      settings,
      workPromptCapture: true,
    });
    expect(off.content).not.toContain("Work prompt capture is on");
    expect(off.content).not.toContain("### Claude Code context");
    expect(on.content).toContain("Work prompt capture is on in this project");
    expect(on.content).toContain("before\n  repository writes");
  });

  it("does not import the file into itself", () => {
    const { content } = planClaudeMdEntrypoint({
      scopePath: ".",
      settings: { ...settings, claude_md_path: "AGENTS.md" },
    });
    expect(content).not.toContain("@AGENTS.md");
  });

  it("imports AGENTS.md relative to a nested CLAUDE.md path", () => {
    const { content } = planClaudeMdEntrypoint({
      scopePath: ".",
      settings: { ...settings, claude_md_path: ".claude/CLAUDE.md" },
    });

    expect(content).toContain("\n@../AGENTS.md\n");
  });
});
