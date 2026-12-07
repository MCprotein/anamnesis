import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Agentfile,
  findAgentfile,
  parseAgentfile,
  readAgentfile,
  writeAgentfile,
} from "./agentfile.js";

const COMMENTED = `# Project Agentfile header comment

version: 1 # schema version
project:
  name: user-repo # trailing project comment
  description: "quoted description"

# tools block comment
tools:
  - claude-code
  - codex

fragments:
  # first fragment comment
  - id: prisma
    version: 1 # prisma trailing comment
    params:
      schema_path: prisma/schema.prisma

  # second fragment comment
  - id: k8s
    version: 2
    pinned: true

settings:
  backup_retention: 5 # keep five backups
# footer comment
`;

function tmpProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-preserve-"));
}

function project(content: string, filename = "Agentfile"): string {
  const dir = tmpProject();
  const filepath = path.join(dir, filename);
  fs.mkdirSync(path.dirname(filepath), { recursive: true });
  fs.writeFileSync(filepath, content);
  return dir;
}

function bumpFragment(af: Agentfile, id: string, version: number): Agentfile {
  return {
    ...af,
    fragments: af.fragments.map((entry) =>
      entry.id === id ? { ...entry, version } : entry,
    ),
  };
}

function changedLines(before: string, after: string): string[] {
  const beforeLines = before.split("\n");
  const afterLines = after.split("\n");
  expect(afterLines.length).toBe(beforeLines.length);
  return afterLines.filter((line, index) => line !== beforeLines[index]);
}

describe("writeAgentfile preserves user formatting", () => {
  it("keeps the file bytes and mtime when nothing changes", () => {
    const dir = project(COMMENTED);
    const filepath = path.join(dir, "Agentfile");
    const past = new Date("2026-01-01T00:00:00Z");
    fs.utimesSync(filepath, past, past);
    writeAgentfile(dir, readAgentfile(dir));
    expect(fs.readFileSync(filepath, "utf8")).toBe(COMMENTED);
    expect(fs.statSync(filepath).mtimeMs).toBe(past.getTime());
  });

  it("changes only the bumped version line and keeps every comment and blank line", () => {
    const dir = project(COMMENTED);
    writeAgentfile(dir, bumpFragment(readAgentfile(dir), "prisma", 3));
    const after = fs.readFileSync(path.join(dir, "Agentfile"), "utf8");
    expect(changedLines(COMMENTED, after)).toEqual([
      "    version: 3 # prisma trailing comment",
    ]);
    expect(readAgentfile(dir).fragments[0]?.version).toBe(3);
  });

  it("does not add schema default settings to the file", () => {
    const dir = project(COMMENTED);
    const af = readAgentfile(dir);
    expect(af.settings?.commit_on_apply).toBe(false);
    writeAgentfile(dir, bumpFragment(af, "k8s", 4));
    const after = fs.readFileSync(path.join(dir, "Agentfile"), "utf8");
    expect(after).not.toContain("commit_on_apply");
    expect(after).not.toContain("ontology_file");
  });

  it("keeps per-entry comments when fragments are appended, removed, and reordered", () => {
    const dir = project(COMMENTED);
    const af = readAgentfile(dir);
    const [prisma, k8s] = af.fragments;
    if (!prisma || !k8s) throw new Error("fixture fragments missing");
    writeAgentfile(dir, {
      ...af,
      fragments: [
        { ...k8s, version: 5 },
        { id: "nextjs", version: 1 },
      ],
    });
    const after = fs.readFileSync(path.join(dir, "Agentfile"), "utf8");
    expect(after).toContain("# second fragment comment");
    expect(after).not.toContain("# first fragment comment");
    expect(after).not.toContain("id: prisma");
    expect(after.indexOf("id: k8s")).toBeLessThan(after.indexOf("id: nextjs"));
    expect(after).toContain("# Project Agentfile header comment");
    expect(after).toContain("# tools block comment");
    expect(after).toContain("# footer comment");
    expect(readAgentfile(dir).fragments.map((entry) => entry.id)).toEqual([
      "k8s",
      "nextjs",
    ]);
    const reordered = readAgentfile(dir);
    writeAgentfile(dir, {
      ...reordered,
      fragments: [...reordered.fragments].reverse(),
    });
    const swapped = fs.readFileSync(path.join(dir, "Agentfile"), "utf8");
    expect(swapped).toContain("# second fragment comment");
    expect(swapped.indexOf("id: nextjs")).toBeLessThan(
      swapped.indexOf("id: k8s"),
    );
  });

  it("keeps key order and comments when a nested value and a new key change", () => {
    const dir = project(COMMENTED);
    const af = readAgentfile(dir);
    writeAgentfile(dir, {
      ...af,
      project: { ...af.project, name: "renamed-repo" },
      settings: af.settings
        ? { ...af.settings, backup_retention: 7 }
        : undefined,
    });
    const after = fs.readFileSync(path.join(dir, "Agentfile"), "utf8");
    expect(changedLines(COMMENTED, after)).toEqual([
      "  name: renamed-repo # trailing project comment",
      "  backup_retention: 7 # keep five backups",
    ]);
    const keys = after
      .split("\n")
      .filter((line) => /^[a-z_]+:/.test(line))
      .map((line) => line.split(":")[0]);
    expect(keys).toEqual([
      "version",
      "project",
      "tools",
      "fragments",
      "settings",
    ]);
  });

  it("keeps unindented sequences, CRLF, BOM, and a missing final newline", () => {
    const source =
      "﻿# header\r\nversion: 1\r\nproject:\r\n  name: user-repo\r\ntools:\r\n- claude-code\r\nfragments:\r\n- id: prisma # keep\r\n  version: 1";
    const dir = project(source);
    writeAgentfile(dir, bumpFragment(readAgentfile(dir), "prisma", 2));
    const after = fs.readFileSync(path.join(dir, "Agentfile"), "utf8");
    expect(after).toBe(source.replace(/ {2}version: 1$/, "  version: 2"));
  });

  it("keeps four-space indentation", () => {
    const source =
      "version: 1\nproject:\n    name: user-repo\ntools:\n    - claude-code\nfragments:\n    # keep\n    - id: prisma\n      version: 1\n";
    const dir = project(source);
    writeAgentfile(dir, bumpFragment(readAgentfile(dir), "prisma", 2));
    const after = fs.readFileSync(path.join(dir, "Agentfile"), "utf8");
    expect(after).toBe(source.replace("  version: 1\n", "  version: 2\n"));
  });

  it("writes back to agentfile.yaml and .anamnesis/agentfile.yaml instead of creating a second Agentfile", () => {
    for (const filename of ["agentfile.yaml", ".anamnesis/agentfile.yaml"]) {
      const dir = project(COMMENTED, filename);
      const written = writeAgentfile(
        dir,
        bumpFragment(readAgentfile(dir), "prisma", 2),
      );
      expect(written).toBe(path.join(dir, filename));
      expect(findAgentfile(dir)).toBe(path.join(dir, filename));
      expect(fs.readFileSync(written, "utf8")).toContain(
        "# prisma trailing comment",
      );
    }
  });

  it("falls back to a full rewrite when an alias would change a second value", () => {
    const source =
      "version: 1\nproject:\n  name: &shared user-repo\n  description: *shared\ntools:\n  - claude-code\nfragments: []\n";
    const dir = project(source);
    const af = readAgentfile(dir);
    writeAgentfile(dir, { ...af, project: { ...af.project, name: "renamed" } });
    expect(readAgentfile(dir).project).toEqual({
      name: "renamed",
      description: "user-repo",
    });
  });

  it("changes values inside flow collections and keeps their style", () => {
    const source =
      '# head\nversion: 1\nproject: {name: repo, description: "d"} # flow map\ntools: [claude-code] # flow seq\nfragments:\n  - {id: k8s, version: 2}\n';
    const dir = project(source);
    const af = readAgentfile(dir);
    writeAgentfile(dir, {
      ...af,
      project: { ...af.project, name: "renamed" },
      tools: [...af.tools, "codex"],
    });
    expect(fs.readFileSync(path.join(dir, "Agentfile"), "utf8")).toBe(
      '# head\nversion: 1\nproject: {name: renamed, description: "d"} # flow map\ntools: [claude-code, codex] # flow seq\nfragments:\n  - {id: k8s, version: 2}\n',
    );
  });

  it("keeps padded flow collections padded", () => {
    const source =
      "version: 1\nproject: { name: repo }\ntools: [ claude-code ]\nfragments: []\n";
    const dir = project(source);
    const af = readAgentfile(dir);
    writeAgentfile(dir, { ...af, tools: [...af.tools, "codex"] });
    expect(fs.readFileSync(path.join(dir, "Agentfile"), "utf8")).toBe(
      "version: 1\nproject: { name: repo }\ntools: [ claude-code, codex ]\nfragments: []\n",
    );
  });

  function rewriteTools(source: string): string {
    const dir = project(source);
    const af = readAgentfile(dir);
    writeAgentfile(dir, { ...af, tools: [...af.tools, "codex"] });
    return fs.readFileSync(path.join(dir, "Agentfile"), "utf8");
  }

  it("writes block style when the file has no flow collections", () => {
    expect(
      rewriteTools(
        "version: 1\nproject:\n  name: repo\ntools:\n  - claude-code\nfragments: []\n",
      ),
    ).toBe(
      "version: 1\nproject:\n  name: repo\ntools:\n  - claude-code\n  - codex\nfragments: []\n",
    );
  });

  it("does not count an empty padded collection as padded", () => {
    expect(
      rewriteTools(
        "version: 1\nproject: {name: repo}\ntools: [claude-code]\nfragments: [ ]\n",
      ),
    ).toBe(
      "version: 1\nproject: {name: repo}\ntools: [claude-code, codex]\nfragments: []\n",
    );
  });

  it("ignores a padded flow pattern inside a string", () => {
    expect(
      rewriteTools(
        'version: 1\nproject: {name: repo, description: "see: [ a ]"}\ntools: [claude-code]\nfragments: []\n',
      ),
    ).toBe(
      'version: 1\nproject: {name: repo, description: "see: [ a ]"}\ntools: [claude-code, codex]\nfragments: []\n',
    );
  });

  it("ignores a padded flow pattern inside a comment", () => {
    expect(
      rewriteTools(
        "# example: [ a ]\nversion: 1\nproject: {name: repo}\ntools: [claude-code]\nfragments: []\n",
      ),
    ).toBe(
      "# example: [ a ]\nversion: 1\nproject: {name: repo}\ntools: [claude-code, codex]\nfragments: []\n",
    );
  });

  it("detects padding on flow maps that are sequence items", () => {
    expect(
      rewriteTools(
        "version: 1\nproject:\n  name: repo\ntools: [claude-code]\nfragments:\n  - { id: k8s, version: 2 }\n  - { id: prisma, version: 1 }\n",
      ),
    ).toBe(
      "version: 1\nproject:\n  name: repo\ntools: [ claude-code, codex ]\nfragments:\n  - { id: k8s, version: 2 }\n  - { id: prisma, version: 1 }\n",
    );
  });

  it("follows the majority flow style in a mixed file", () => {
    expect(
      rewriteTools(
        "version: 1\nproject: {name: repo}\ntools: [ claude-code ]\nfragments:\n  - {id: k8s, version: 2}\n",
      ),
    ).toBe(
      "version: 1\nproject: {name: repo}\ntools: [claude-code, codex]\nfragments:\n  - {id: k8s, version: 2}\n",
    );
  });

  it("uses unpadded flow style when a mixed file has a tie", () => {
    expect(
      rewriteTools(
        "version: 1\nproject: { name: repo }\ntools: [claude-code]\nfragments: []\n",
      ),
    ).toBe("version: 1\nproject: {name: repo}\ntools: [claude-code, codex]\nfragments: []\n");
  });

  it("adds and removes fragment params and keeps entry comments", () => {
    const dir = project(COMMENTED);
    const af = readAgentfile(dir);
    writeAgentfile(dir, {
      ...af,
      fragments: af.fragments.map((entry) =>
        entry.id === "prisma"
          ? { ...entry, params: undefined }
          : { ...entry, params: { namespace: "apps" } },
      ),
    });
    const after = fs.readFileSync(path.join(dir, "Agentfile"), "utf8");
    expect(after).not.toContain("schema_path");
    expect(after).toContain(
      "    version: 1 # prisma trailing comment\n\n  # second fragment comment\n  - id: k8s\n    version: 2\n    pinned: true\n    params:\n      namespace: apps\n",
    );
    expect(after).toContain("# first fragment comment");
    const reread = readAgentfile(dir);
    expect(reread.fragments[0]?.params).toBeUndefined();
    expect(reread.fragments[1]?.params).toEqual({ namespace: "apps" });
  });

  it("removes a top-level key and keeps the other comments", () => {
    const dir = project(COMMENTED);
    const af = readAgentfile(dir);
    writeAgentfile(dir, { ...af, settings: undefined });
    const after = fs.readFileSync(path.join(dir, "Agentfile"), "utf8");
    expect(after).not.toContain("settings:");
    expect(after).not.toContain("backup_retention");
    expect(after).toContain("# Project Agentfile header comment");
    expect(after).toContain("# second fragment comment");
    expect(readAgentfile(dir).settings?.backup_retention).not.toBe(5);
  });

  it("removes only the comment of a deleted middle fragment", () => {
    const source =
      "version: 1\nproject:\n  name: repo\ntools:\n  - claude-code\nfragments:\n  # first comment\n  - id: a\n    version: 1\n  # middle comment\n  - id: b\n    version: 1\n  # last comment\n  - id: c\n    version: 1\n";
    const dir = project(source);
    const af = readAgentfile(dir);
    writeAgentfile(dir, {
      ...af,
      fragments: af.fragments.filter((entry) => entry.id !== "b"),
    });
    expect(fs.readFileSync(path.join(dir, "Agentfile"), "utf8")).toBe(
      "version: 1\nproject:\n  name: repo\ntools:\n  - claude-code\nfragments:\n  # first comment\n  - id: a\n    version: 1\n  # last comment\n  - id: c\n    version: 1\n",
    );
  });

  it("throws on multiple Agentfile variants and writes nothing", () => {
    const source =
      "version: 1\nproject:\n  name: r\ntools: [claude-code]\nfragments: []\n";
    const dir = project(source);
    fs.writeFileSync(path.join(dir, "agentfile.yaml"), source);
    const af = parseAgentfile(source);
    expect(() =>
      writeAgentfile(dir, { ...af, tools: [...af.tools, "codex"] }),
    ).toThrow("Multiple Agentfile variants");
    expect(fs.readFileSync(path.join(dir, "Agentfile"), "utf8")).toBe(source);
    expect(fs.readFileSync(path.join(dir, "agentfile.yaml"), "utf8")).toBe(
      source,
    );
    expect(fs.readdirSync(dir).sort()).toEqual(["Agentfile", "agentfile.yaml"]);
  });

  it("falls back to a full rewrite when the existing file is not a valid Agentfile", () => {
    const dir = project("version: [broken\n");
    const af = parseAgentfile(COMMENTED);
    writeAgentfile(dir, af);
    expect(readAgentfile(dir)).toEqual(af);
  });
});
