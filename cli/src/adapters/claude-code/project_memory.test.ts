import { describe, it, expect, beforeEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { projectMemoryRenderer } from "./project_memory.js";
import { RenderError, type RenderContext } from "../../core/render.js";
import { loadFragment, type FragmentDefinition } from "../../core/fragments.js";
import { repoPath } from "../../util/repo_root.test-support.js";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFragment(
  overrides: Partial<FragmentDefinition> = {},
): FragmentDefinition {
  return {
    id: "prisma",
    version: 1,
    requires: [],
    conflicts: [],
    owns: [],
    capabilities: [
      { type: "project_memory", source: "content/agents.snippet.md", region: "prisma" },
    ],
    ...overrides,
  };
}

function makeContext(
  fragmentDir: string,
  fragment = makeFragment(),
  settingsOverride: Partial<RenderContext["settings"]> = {},
): RenderContext {
  return {
    fragment,
    fragmentDir,
    projectRoot: "/tmp/project",
    settings: {
      ontology_file: "system_graph.yaml",
      agents_md_path: "AGENTS.md",
      claude_md_path: "CLAUDE.md",
      ...settingsOverride,
    },
    params: {},
  };
}

describe("projectMemoryRenderer (claude-code)", () => {
  let fragmentDir: string;

  beforeEach(() => {
    fragmentDir = tmpDir("anamnesis-pm-");
    fs.mkdirSync(path.join(fragmentDir, "content"), { recursive: true });
  });

  it("renders the checkpoint report exception into the base region", () => {
    const baseDir = repoPath("base");
    const base = loadFragment(baseDir);
    const capability = base.capabilities.find(
      (cap) => cap.type === "project_memory",
    );
    if (capability?.type !== "project_memory") throw new Error("no base project_memory");
    const actions = projectMemoryRenderer.plan(
      capability,
      makeContext(baseDir, base),
    );
    const action = actions[0];
    if (action?.kind !== "region") throw new Error("no region action");
    expect(action.regionId).toBe("anamnesis-base");
    expect(action.content).toContain(
      "- `anamnesis checkpoint` 로 시작하는 hook 주입이 점검 보고를 요청하면, 그 보고는 사용자가 켠 점검의 결과이며 알림 응답이 아님. 알림에 한 줄로 답하라는 규칙은 이 보고에만 적용하지 않음. 점검 문구가 정한 방식대로 확인한 내용과 조치를 쓰고, 다른 사용자 규칙은 그대로 따를 것.",
    );
  });

  it("produces a RegionAction targeting AGENTS.md", () => {
    fs.writeFileSync(
      path.join(fragmentDir, "content", "agents.snippet.md"),
      "## Prisma\nuse prisma migrate before deploy.\n",
    );
    const actions = projectMemoryRenderer.plan(
      { type: "project_memory", source: "content/agents.snippet.md", region: "prisma" },
      makeContext(fragmentDir),
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]!.kind).toBe("region");
    if (actions[0]!.kind === "region") {
      expect(actions[0]!.file).toBe("AGENTS.md");
      expect(actions[0]!.regionId).toBe("prisma");
      expect(actions[0]!.fragmentId).toBe("prisma");
      expect(actions[0]!.fragmentVersion).toBe(1);
      expect(actions[0]!.content).toContain("use prisma migrate");
    }
  });

  it("honors custom agents_md_path from settings", () => {
    fs.writeFileSync(
      path.join(fragmentDir, "content", "agents.snippet.md"),
      "hello\n",
    );
    const actions = projectMemoryRenderer.plan(
      { type: "project_memory", source: "content/agents.snippet.md", region: "prisma" },
      makeContext(fragmentDir, undefined, { agents_md_path: "custom/AGENTS.md" }),
    );
    expect(actions[0]!.kind).toBe("region");
    if (actions[0]!.kind === "region") {
      expect(actions[0]!.file).toBe("custom/AGENTS.md");
    }
  });

  it("throws when source file is missing", () => {
    expect(() =>
      projectMemoryRenderer.plan(
        { type: "project_memory", source: "content/missing.md", region: "prisma" },
        makeContext(fragmentDir),
      ),
    ).toThrow(RenderError);
  });

  it("throws when given a non-project_memory capability", () => {
    fs.writeFileSync(
      path.join(fragmentDir, "content", "agents.snippet.md"),
      "x\n",
    );
    expect(() =>
      projectMemoryRenderer.plan(
        { type: "ontology", source: "o.yaml" },
        makeContext(fragmentDir),
      ),
    ).toThrow(/wrong capability type/);
  });

  it("preserves source content byte-for-byte (passed to regions applier)", () => {
    const original = "# Section\n\n- item 1\n- item 2\n\n```ts\nconst x = 1;\n```\n";
    fs.writeFileSync(
      path.join(fragmentDir, "content", "agents.snippet.md"),
      original,
    );
    const actions = projectMemoryRenderer.plan(
      { type: "project_memory", source: "content/agents.snippet.md", region: "prisma" },
      makeContext(fragmentDir),
    );
    if (actions[0]!.kind === "region") {
      expect(actions[0]!.content).toBe(original);
    }
  });
});
