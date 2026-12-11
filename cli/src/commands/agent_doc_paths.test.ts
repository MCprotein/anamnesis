import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseArgs } from "../cli/args.js";
import { validateCommandFlags } from "../cli/flag_spec.js";
import { readAgentfile, stringifyAgentfile } from "../core/agentfile.js";
import { type Manifest, readManifest } from "../core/manifest.js";
import { findRegion } from "../core/regions.js";
import {
  findRelocatedRegions,
  RelocatedRegionState,
} from "../core/relocated_regions.js";
import type { RenderAction } from "../core/render.js";
import { contextIndex, contextQuery } from "./context_index.js";
import { doctor } from "./doctor.js";
import { init, InitError } from "./init.js";
import { status } from "./status.js";
import { update, UpdateError } from "./update.js";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeLibrary(): string {
  const lib = tmpDir("anamnesis-docpath-lib-");
  fs.writeFileSync(
    path.join(lib, "rulebook.md"),
    "## prisma\n- trigger: `file_exists: prisma/schema.prisma`\n- suggest: fragments/prisma\n- reason: test fixture.\n",
  );
  const prismaDir = path.join(lib, "fragments", "prisma");
  fs.mkdirSync(path.join(prismaDir, "content"), { recursive: true });
  fs.writeFileSync(
    path.join(prismaDir, "fragment.yaml"),
    "id: prisma\nversion: 1\ncapabilities:\n  - type: project_memory\n    source: content/agents.snippet.md\n    region: prisma\n",
  );
  fs.writeFileSync(
    path.join(prismaDir, "content", "agents.snippet.md"),
    "## Prisma\n\nrun migrations first.\n",
  );
  const baseDir = path.join(lib, "base");
  fs.mkdirSync(path.join(baseDir, "content"), { recursive: true });
  fs.writeFileSync(
    path.join(baseDir, "fragment.yaml"),
    "id: base\nversion: 1\ncapabilities:\n  - type: project_memory\n    source: content/agents.snippet.md\n    region: anamnesis-base\n",
  );
  fs.writeFileSync(
    path.join(baseDir, "content", "agents.snippet.md"),
    "## anamnesis baseline\n\nproject managed by anamnesis. See .anamnesis/handoff/active.md and stale handoff rules in .anamnesis/handoff/.\n",
  );
  return lib;
}

function makeProject(): string {
  const project = tmpDir("anamnesis-docpath-proj-");
  fs.mkdirSync(path.join(project, "prisma"));
  fs.writeFileSync(path.join(project, "prisma", "schema.prisma"), "// schema\n");
  fs.writeFileSync(path.join(project, "AGENTS.md"), "# Shared agents\n");
  fs.writeFileSync(path.join(project, "CLAUDE.md"), "# Shared claude\n");
  return project;
}

function read(project: string, rel: string): string {
  return fs.readFileSync(path.join(project, rel), "utf8");
}

function setDocPaths(
  project: string,
  paths: { agents_md_path?: string; claude_md_path?: string },
  tools?: Array<"claude-code" | "codex" | "cursor">,
): void {
  const agentfile = readAgentfile(project);
  const next = {
    ...agentfile,
    ...(tools ? { tools } : {}),
    settings: { ...agentfile.settings, ...paths },
  };
  fs.writeFileSync(path.join(project, "Agentfile"), stringifyAgentfile(next as typeof agentfile));
}

function regionTargets(changes: ReturnType<typeof update>["changes"]): string[] {
  return changes
    .filter((change) => change.target === "region")
    .map((change) =>
      change.target === "region" ? `${change.file} [region:${change.regionId}]` : "",
    )
    .sort();
}

describe("Agentfile agents_md_path / claude_md_path", () => {
  let project: string;
  let library: string;

  beforeEach(() => {
    project = makeProject();
    library = makeLibrary();
  });

  it("init writes managed regions only to the configured personal files", () => {
    const result = init({
      projectRoot: project,
      libraryRoot: library,
      dryRun: false,
      allowExecAdapters: false,
      agentsMdPath: ".anamnesis/AGENTS.md",
      claudeMdPath: "CLAUDE.local.md",
    });

    expect(read(project, "AGENTS.md")).toBe("# Shared agents\n");
    expect(read(project, "CLAUDE.md")).toBe("# Shared claude\n");
    const agents = read(project, ".anamnesis/AGENTS.md");
    expect(findRegion(agents, "anamnesis-base")).toBeDefined();
    expect(findRegion(agents, "prisma")).toBeDefined();
    const claude = read(project, "CLAUDE.local.md");
    expect(claude).toContain("@.anamnesis/AGENTS.md");
    expect(claude).toContain("CLI-generated: `.anamnesis/AGENTS.md`");
    expect(claude).not.toContain("@AGENTS.md");
    expect(readAgentfile(project).settings).toMatchObject({
      agents_md_path: ".anamnesis/AGENTS.md",
      claude_md_path: "CLAUDE.local.md",
    });
    expect(
      readManifest(project).regions.map((r) => r.file).sort(),
    ).toEqual([".anamnesis/AGENTS.md", ".anamnesis/AGENTS.md", "CLAUDE.local.md"]);
    expect(result.personalPathsNotIgnored).toEqual([]);
  });

  it("apply follows edited Agentfile paths after the manifest is cleared", () => {
    init({
      projectRoot: project,
      libraryRoot: library,
      dryRun: false,
      allowExecAdapters: false,
    });
    fs.rmSync(path.join(project, ".anamnesis", "manifest.json"));
    fs.writeFileSync(path.join(project, "AGENTS.md"), "# Shared agents\n");
    fs.writeFileSync(path.join(project, "CLAUDE.md"), "# Shared claude\n");
    setDocPaths(
      project,
      { agents_md_path: ".anamnesis/AGENTS.md", claude_md_path: "CLAUDE.local.md" },
      ["claude-code"],
    );

    const preview = update({
      projectRoot: project,
      libraryRoot: library,
      apply: false,
      allowExecAdapters: false,
    });
    expect(regionTargets(preview.changes)).toEqual([
      ".anamnesis/AGENTS.md [region:anamnesis-base]",
      ".anamnesis/AGENTS.md [region:prisma]",
      "CLAUDE.local.md [region:anamnesis-claude-code-entrypoint]",
    ]);

    update({
      projectRoot: project,
      libraryRoot: library,
      apply: true,
      allowExecAdapters: false,
    });
    expect(read(project, "AGENTS.md")).toBe("# Shared agents\n");
    expect(read(project, "CLAUDE.md")).toBe("# Shared claude\n");
    expect(read(project, "CLAUDE.local.md")).toContain("@.anamnesis/AGENTS.md");

    const st = status({ projectRoot: project, libraryRoot: library });
    expect(
      st.continuity.checks.find((check) => check.id === "project-memory"),
    ).toMatchObject({
      status: "pass",
      targets: [".anamnesis/AGENTS.md [region:anamnesis-base]"],
    });
    const adapterTargets =
      st.continuity.checks.find((check) => check.id === "adapter-surfaces")
        ?.targets ?? [];
    expect(adapterTargets.length).toBeGreaterThan(0);
    expect(adapterTargets).not.toContain(
      "CLAUDE.md [region:anamnesis-claude-code-entrypoint]",
    );
    expect(adapterTargets).not.toContain(
      "CLAUDE.local.md [region:anamnesis-claude-code-entrypoint]",
    );
  });

  it("keeps the default AGENTS.md and CLAUDE.md output when no path is set", () => {
    init({
      projectRoot: project,
      libraryRoot: library,
      dryRun: false,
      allowExecAdapters: false,
    });
    const claude = read(project, "CLAUDE.md");
    expect(claude).toContain("@AGENTS.md");
    expect(claude).toContain("CLI-generated: `AGENTS.md`");
    expect(findRegion(read(project, "AGENTS.md"), "anamnesis-base")).toBeDefined();
    const again = update({
      projectRoot: project,
      libraryRoot: library,
      apply: false,
      allowExecAdapters: false,
    });
    expect(again.relocatedRegions).toEqual([]);
    expect(
      again.changes
        .filter((change) => change.target === "region")
        .every((change) => change.status === "noop"),
    ).toBe(true);
  });

  it("apply reports regions left at the old path and never edits the old file", () => {
    init({
      projectRoot: project,
      libraryRoot: library,
      dryRun: false,
      allowExecAdapters: false,
    });
    const sharedAgents = read(project, "AGENTS.md");
    const sharedClaude = read(project, "CLAUDE.md");
    setDocPaths(project, {
      agents_md_path: ".anamnesis/AGENTS.md",
      claude_md_path: "CLAUDE.local.md",
    });

    const applied = update({
      projectRoot: project,
      libraryRoot: library,
      apply: true,
      allowExecAdapters: false,
    });
    expect(
      applied.relocatedRegions.map((r) => [r.oldFile, r.regionId, r.newFiles, r.state]),
    ).toEqual([
      ["AGENTS.md", "anamnesis-base", [".anamnesis/AGENTS.md"], RelocatedRegionState.StillPresent],
      ["AGENTS.md", "prisma", [".anamnesis/AGENTS.md"], RelocatedRegionState.StillPresent],
      [
        "CLAUDE.md",
        "anamnesis-claude-code-entrypoint",
        ["CLAUDE.local.md"],
        RelocatedRegionState.StillPresent,
      ],
    ]);
    expect(read(project, "AGENTS.md")).toBe(sharedAgents);
    expect(read(project, "CLAUDE.md")).toBe(sharedClaude);
    expect(readManifest(project).regions.filter((r) => r.file === "AGENTS.md")).toHaveLength(2);

    const doc = doctor({ projectRoot: project, libraryRoot: library });
    expect(
      doc.issues
        .filter((issue) => issue.code === "managed-region-relocated")
        .map((issue) => issue.target)
        .sort(),
    ).toEqual([
      "AGENTS.md [region:anamnesis-base]",
      "AGENTS.md [region:prisma]",
      "CLAUDE.md [region:anamnesis-claude-code-entrypoint]",
    ]);

    fs.writeFileSync(path.join(project, "AGENTS.md"), "# Shared agents\n");
    const preview = update({
      projectRoot: project,
      libraryRoot: library,
      apply: false,
      allowExecAdapters: false,
    });
    expect(
      preview.relocatedRegions
        .filter((r) => r.oldFile === "AGENTS.md")
        .map((r) => r.state),
    ).toEqual([RelocatedRegionState.AlreadyRemoved, RelocatedRegionState.AlreadyRemoved]);
    expect(readManifest(project).regions.filter((r) => r.file === "AGENTS.md")).toHaveLength(2);
    const cleaned = update({
      projectRoot: project,
      libraryRoot: library,
      apply: true,
      allowExecAdapters: false,
    });
    expect(
      cleaned.relocatedRegions
        .filter((r) => r.oldFile === "AGENTS.md")
        .map((r) => r.state),
    ).toEqual([RelocatedRegionState.AlreadyRemoved, RelocatedRegionState.AlreadyRemoved]);
    const manifest = readManifest(project);
    expect(manifest.regions.filter((r) => r.file === "AGENTS.md")).toEqual([]);
    expect(manifest.regions.filter((r) => r.file === "CLAUDE.md")).toHaveLength(1);
    expect(read(project, "AGENTS.md")).toBe("# Shared agents\n");
  });

  it("rejects codex with a non-root agents_md_path in init and apply", () => {
    expect(() =>
      init({
        projectRoot: project,
        libraryRoot: library,
        dryRun: true,
        allowExecAdapters: false,
        tools: ["claude-code", "codex"],
        agentsMdPath: ".anamnesis/AGENTS.md",
      }),
    ).toThrow(InitError);

    init({
      projectRoot: project,
      libraryRoot: library,
      dryRun: false,
      allowExecAdapters: false,
    });
    setDocPaths(project, { agents_md_path: "AGENTS.personal.md" }, ["claude-code", "codex"]);
    let thrown: unknown;
    try {
      update({
        projectRoot: project,
        libraryRoot: library,
        apply: false,
        allowExecAdapters: false,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(UpdateError);
    expect((thrown as Error).message).toMatch(
      /Codex loads project instructions only from AGENTS\.md/,
    );
    const doc = doctor({ projectRoot: project, libraryRoot: library });
    expect(
      doc.issues.find(
        (issue) =>
          issue.code === "settings-invalid" &&
          issue.message.includes("tools include codex"),
      ),
    ).toMatchObject({ severity: "error" });
  });

  it("init accepts codex while agents_md_path stays AGENTS.md", () => {
    const result = init({
      projectRoot: project,
      libraryRoot: library,
      dryRun: true,
      allowExecAdapters: false,
      tools: ["claude-code", "codex"],
      claudeMdPath: "CLAUDE.local.md",
    });
    expect(result.agentfile.settings).toMatchObject({
      agents_md_path: "AGENTS.md",
      claude_md_path: "CLAUDE.local.md",
    });
  });

  it.each([
    ["../outside.md", "must stay inside the project root"],
    ["/tmp/AGENTS.md", "must be relative to the project root"],
    ["docs\\AGENTS.md", "must use '/' separators"],
    ["./AGENTS.md", "must be a normalized relative path"],
    ["notes/AGENTS.txt", "must name a Markdown file"],
    [".claude/AGENTS.md", "must not point inside .claude/"],
    [".anamnesis/handoff/AGENTS.md", "not in its subfolders"],
    [".anamnesis/work-inputs/AGENTS.md", "not in its subfolders"],
    ["", "must be a non-empty path"],
  ])("rejects unsafe path %j in init, apply, and doctor", (value, message) => {
    expect(() =>
      init({
        projectRoot: project,
        libraryRoot: library,
        dryRun: true,
        allowExecAdapters: false,
        agentsMdPath: value,
      }),
    ).toThrow(message);

    init({
      projectRoot: project,
      libraryRoot: library,
      dryRun: false,
      allowExecAdapters: false,
    });
    setDocPaths(project, { agents_md_path: value, claude_md_path: value });
    expect(() =>
      update({
        projectRoot: project,
        libraryRoot: library,
        apply: false,
        allowExecAdapters: false,
      }),
    ).toThrow(message);
    const doc = doctor({ projectRoot: project, libraryRoot: library });
    expect(
      doc.issues.find(
        (issue) => issue.code === "settings-invalid" && issue.message.includes(message),
      ),
    ).toMatchObject({ severity: "error" });
    const st = status({ projectRoot: project, libraryRoot: library });
    expect(
      st.continuity.checks.find((check) => check.id === "project-memory"),
    ).toMatchObject({
      status: "pass",
      targets: ["AGENTS.md [region:anamnesis-base]"],
    });
  });

  it.each([
    [
      "codex with a personal agents path",
      { agents_md_path: ".anamnesis/AGENTS.md" },
      ["claude-code", "codex"] as Array<"claude-code" | "codex">,
    ],
    [
      "two paths that differ only by case",
      { agents_md_path: "notes/agents.md", claude_md_path: "notes/Agents.md" },
      undefined,
    ],
  ])("other commands use the default paths for %s", (_label, paths, tools) => {
    init({
      projectRoot: project,
      libraryRoot: library,
      dryRun: false,
      allowExecAdapters: false,
    });
    setDocPaths(project, paths, tools);
    const st = status({ projectRoot: project, libraryRoot: library });
    expect(
      st.continuity.checks.find((check) => check.id === "project-memory"),
    ).toMatchObject({
      status: "pass",
      targets: ["AGENTS.md [region:anamnesis-base]"],
    });
  });

  it("does not report a moved region whose old file is in a deeper folder", () => {
    const hash = `sha256:${"0".repeat(64)}`;
    const manifest: Manifest = {
      version: 1,
      regions: [
        {
          file: "docs/agents.md",
          region_id: "anamnesis-base",
          fragment_id: "base",
          fragment_version: 1,
          template_version: 1,
          base_rendered_hash: hash,
          last_applied_hash: hash,
          current_user_hash: hash,
        },
      ],
      files: [],
    };
    const relocated = findRelocatedRegions({
      projectRoot: project,
      manifest,
      actions: [
        {
          kind: "region",
          file: "AGENTS.md",
          regionId: "anamnesis-base",
          fragmentId: "base",
          fragmentVersion: 1,
          content: "x",
        },
      ],
      scopePaths: ["."],
    });
    expect(relocated).toEqual([]);
  });

  it("accepts a file directly inside .anamnesis/", () => {
    const result = init({
      projectRoot: project,
      libraryRoot: library,
      dryRun: true,
      allowExecAdapters: false,
      agentsMdPath: ".anamnesis/AGENTS.md",
    });
    expect(result.agentfile.settings?.agents_md_path).toBe(".anamnesis/AGENTS.md");
  });

  it("matches moved regions only within the same monorepo scope", () => {
    const hash = `sha256:${"0".repeat(64)}`;
    const entry = (file: string, regionId: string) => ({
      file,
      region_id: regionId,
      fragment_id: "base",
      fragment_version: 1,
      template_version: 1,
      base_rendered_hash: hash,
      last_applied_hash: hash,
      current_user_hash: hash,
    });
    const manifest: Manifest = {
      version: 1,
      regions: [
        entry("AGENTS.md", "anamnesis-base"),
        entry("apps/api/AGENTS.md", "anamnesis-base"),
      ],
      files: [],
    };
    const action = (file: string): RenderAction => ({
      kind: "region",
      file,
      regionId: "anamnesis-base",
      fragmentId: "base",
      fragmentVersion: 1,
      content: "x",
    });
    const relocated = findRelocatedRegions({
      projectRoot: project,
      manifest,
      actions: [action(".anamnesis/AGENTS.md"), action("apps/api/.anamnesis/AGENTS.md")],
      scopePaths: [".", "apps/api"],
    });
    expect(relocated.map((r) => [r.oldFile, r.newFiles])).toEqual([
      ["AGENTS.md", [".anamnesis/AGENTS.md"]],
      ["apps/api/AGENTS.md", ["apps/api/.anamnesis/AGENTS.md"]],
    ]);

    const afterScopeRemoval = findRelocatedRegions({
      projectRoot: project,
      manifest,
      actions: [action("AGENTS.md")],
      scopePaths: ["."],
    });
    expect(afterScopeRemoval).toEqual([]);

    const trailingSlash = findRelocatedRegions({
      projectRoot: project,
      manifest,
      actions: [action(".anamnesis/AGENTS.md"), action("apps/api/.anamnesis/AGENTS.md")],
      scopePaths: [".", "apps/api/"],
    });
    expect(trailingSlash.map((r) => r.newFiles)).toEqual([
      [".anamnesis/AGENTS.md"],
      ["apps/api/.anamnesis/AGENTS.md"],
    ]);
  });

  it("indexes a configured document as an agent rule even when it is also a default doc", () => {
    fs.writeFileSync(
      path.join(project, "Agentfile"),
      "version: 2\nproject:\n  name: x\ntools: [claude-code]\nfragments: []\nsettings:\n  claude_md_path: README.md\n",
    );
    fs.writeFileSync(
      path.join(project, "README.md"),
      "# Readme\n\n## Quillborne Rule\nAlways run the gate.\n",
    );
    contextIndex({ projectRoot: project, write: true });
    const result = contextQuery({
      projectRoot: project,
      query: "quillborne rule",
      kind: "agent-rule",
      limit: 1,
    });
    expect(result.matches[0]?.entry.source_path).toBe("README.md");
  });

  it("rejects two paths that differ only by letter case", () => {
    expect(() =>
      init({
        projectRoot: project,
        libraryRoot: library,
        dryRun: true,
        allowExecAdapters: false,
        agentsMdPath: "notes/agent.md",
        claudeMdPath: "notes/Agent.md",
      }),
    ).toThrow("differ only by letter case");
  });

  it("validates the new init flags through the command flag table", () => {
    const parsed = parseArgs([
      "node",
      "anamnesis",
      "init",
      "--agents-md-path",
      ".anamnesis/AGENTS.md",
      "--claude-md-path",
      "CLAUDE.local.md",
    ]);
    expect(() =>
      validateCommandFlags("init", parsed.flags, parsed.positional[0]),
    ).not.toThrow();
    const missingValue = parseArgs(["node", "anamnesis", "init", "--agents-md-path"]);
    expect(() =>
      validateCommandFlags("init", missingValue.flags, missingValue.positional[0]),
    ).toThrow();
  });
});
