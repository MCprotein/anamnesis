import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  existingSystemGraphPath,
  SYSTEM_GRAPH_PATH,
  systemGraphLocationProblems,
  systemGraphPathFor,
} from "./system_graph_path.js";

const PERSONAL = {
  agents_md_path: ".anamnesis/AGENTS.md",
  claude_md_path: "CLAUDE.local.md",
};

describe("system graph path", () => {
  let project: string;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-graph-"));
    fs.mkdirSync(path.join(project, ".anamnesis"));
  });

  function write(rel: string): void {
    fs.writeFileSync(path.join(project, rel), "project: x\n");
  }

  it("uses the personal path only for the exact personal value", () => {
    expect(systemGraphPathFor(undefined)).toBe(SYSTEM_GRAPH_PATH.root);
    expect(systemGraphPathFor("system_graph.yaml")).toBe(SYSTEM_GRAPH_PATH.root);
    expect(systemGraphPathFor("docs/graph.yaml")).toBe(SYSTEM_GRAPH_PATH.root);
    expect(systemGraphPathFor(".anamnesis/system_graph.yaml")).toBe(
      SYSTEM_GRAPH_PATH.personal,
    );
  });

  it("reads the configured path first and falls back to the other one", () => {
    expect(existingSystemGraphPath(project, SYSTEM_GRAPH_PATH.root)).toBe(
      undefined,
    );
    write(SYSTEM_GRAPH_PATH.root);
    expect(existingSystemGraphPath(project, SYSTEM_GRAPH_PATH.personal)).toBe(
      SYSTEM_GRAPH_PATH.root,
    );
    write(SYSTEM_GRAPH_PATH.personal);
    expect(existingSystemGraphPath(project, SYSTEM_GRAPH_PATH.personal)).toBe(
      SYSTEM_GRAPH_PATH.personal,
    );
    expect(existingSystemGraphPath(project, SYSTEM_GRAPH_PATH.root)).toBe(
      SYSTEM_GRAPH_PATH.root,
    );
  });

  it("reports no problem for the default layout", () => {
    write(SYSTEM_GRAPH_PATH.root);
    expect(
      systemGraphLocationProblems(project, { ontology_file: "system_graph.yaml" }),
    ).toEqual([]);
  });

  it("asks personal path mode to move a root graph under .anamnesis", () => {
    write(SYSTEM_GRAPH_PATH.root);
    const problems = systemGraphLocationProblems(project, {
      ...PERSONAL,
      ontology_file: SYSTEM_GRAPH_PATH.root,
    });
    expect(problems.map((p) => p.message).join("\n")).toContain(
      "personal path mode is on",
    );
  });

  it("reports a graph left at the other location", () => {
    write(SYSTEM_GRAPH_PATH.root);
    const problems = systemGraphLocationProblems(project, {
      ...PERSONAL,
      ontology_file: SYSTEM_GRAPH_PATH.personal,
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]?.repair).toContain(
      `Move ${SYSTEM_GRAPH_PATH.root} to ${SYSTEM_GRAPH_PATH.personal}`,
    );
  });

  it("reports both files and unsupported values", () => {
    write(SYSTEM_GRAPH_PATH.root);
    write(SYSTEM_GRAPH_PATH.personal);
    const problems = systemGraphLocationProblems(project, {
      ontology_file: "docs/graph.yaml",
    });
    const text = problems.map((p) => p.message).join("\n");
    expect(text).toContain("is not a supported location");
    expect(text).toContain("both");
  });
});
