import {
  type SpawnSyncOptionsWithStringEncoding,
  spawnSync as rawSpawnSync,
} from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

// A blocked CLI child would otherwise hang the whole Vitest worker: a
// synchronous spawn cannot be interrupted by the per-test timeout.
function spawnSync(
  command: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
) {
  return rawSpawnSync(command, args, {
    timeout: 60_000,
    killSignal: "SIGKILL",
    ...options,
  });
}

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const indexPath = path.join(repoRoot, "cli/src/index.ts");
const CLI_PROCESS_TEST_TIMEOUT_MS = 90_000;
let registryHome: string;
beforeAll(() => {
  registryHome = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-cli-registry-"));
  vi.stubEnv("ANAMNESIS_STATE_HOME", registryHome);
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(registryHome, { recursive: true, force: true });
});

function writeMinimalAgentfile(project: string): void {
  fs.writeFileSync(
    path.join(project, "Agentfile"),
    `version: 2
project:
  name: fixture
tools:
  - claude-code
fragments:
  - id: base
    version: 1
`,
  );
}

function writeFile(project: string, relPath: string, content: string): void {
  const absPath = path.join(project, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, "utf8");
}

function visibleLengthForTest(value: string): number {
	return [...value.replaceAll(/\x1b\[[0-9;]*m/g, "")].length;
}

describe("CLI entrypoint", () => {
  it.each(["list", "prune", "apply"])("preserves large projects %s JSON through a pipe", (action) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-project-json-")));
    try {
      const registry = path.join(root, "projects.json");
      const projects = Array.from({ length: 200 }, (_, i) => ({
        id: randomUUID(), canonical_root: path.join(root, `missing-${i}`),
        root_identity: { dev: 0, ino: 0 }, project_name: `fixture-${i}-${"long-name-".repeat(30)}`,
        tools: ["claude-code"], allow_exec_adapters: false,
        created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
      }));
      const original = JSON.stringify({ version: 1, projects });
      fs.writeFileSync(registry, original);
      const result = spawnSync(process.execPath, ["--import", "tsx", indexPath, "projects", action, "--registry-file", registry, "--json"], {
        cwd: repoRoot, encoding: "utf8", timeout: 20_000,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(Buffer.byteLength(result.stdout)).toBeGreaterThan(65_536);
      const parsed = JSON.parse(result.stdout);
      const rows = action === "list" ? parsed : action === "prune" ? parsed.stale : parsed.projects;
      expect(rows).toHaveLength(projects.length);
      expect(JSON.stringify(rows)).toContain(projects.at(-1)!.id);
      expect(fs.readFileSync(registry, "utf8")).toBe(original);
      expect(fs.readdirSync(root)).toEqual(["projects.json"]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("audits instructions as JSON without writing and rejects write intent", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-audit-cli-"));
    try {
      writeFile(project, "AGENTS.md", "User-owned instructions.\n");
      for (let i = 0; i < 180; i++) writeFile(project, `.codex/agents/${i}-${"long-name-".repeat(12)}.md`, `Agent ${i}`);
      const args = ["--import", "tsx", indexPath, "context", "audit-instructions", "--project-root", project, "--json"];
      const result = spawnSync(process.execPath, args, { cwd: repoRoot, encoding: "utf8" });
      expect(result.status).toBe(0);
      const audit = JSON.parse(result.stdout);
      expect(audit.schema_version).toBe("anamnesis.instruction-audit.v1");
      expect(audit.surfaces[0].owner).toBe("user-or-other");
      expect(audit.summary.files).toBe(181);
      expect(Buffer.byteLength(result.stdout)).toBeGreaterThan(65_536);
      const denied = spawnSync(process.execPath, [...args, "--write"], { cwd: repoRoot, encoding: "utf8" });
      expect(denied.status).toBe(1);
      expect(denied.stderr).toContain("read-only");
      expect(fs.readdirSync(project).sort()).toEqual([".codex", "AGENTS.md"]);
      expect(fs.readFileSync(path.join(project, "AGENTS.md"), "utf8")).toBe("User-owned instructions.\n");
    } finally { fs.rmSync(project, { recursive: true, force: true }); }
  });

  it("prints the getting-started guide with no command", () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", indexPath], {
      cwd: repoRoot,
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Start");
    expect(result.stdout).toContain("anamnesis init --dry-run");
    expect(result.stdout).toContain("anamnesis --help");
    expect(result.stdout).not.toContain("benchmark task-series");
  });

  it("keeps compact command help behind --help", () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", indexPath, "--help"],
      {
        cwd: repoRoot,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage:");
    expect(result.stdout).toContain("Core Commands");
    expect(result.stdout).toContain("Guided Workflows");
    expect(result.stdout).toContain("Advanced namespaces");
    expect(result.stdout).not.toContain("context ...");
    expect(result.stdout).not.toContain("handoff ...");
    expect(result.stdout).not.toContain("benchmark ...");
    expect(result.stdout).toContain("apply");
		expect(result.stdout).toContain(
			"Deprecated compatibility command for apply",
		);
    expect(result.stdout).not.toContain("benchmark task-series");
  });

  it("keeps the full command reference behind --help --all", () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", indexPath, "--help", "--all"],
      {
        cwd: repoRoot,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage:");
    expect(result.stdout).toContain("Commands:");
    expect(result.stdout).toContain("benchmark task-series");
    expect(result.stdout).toContain("hooks codex trust");
  });

  it("requires an explicit dry-run or apply mode for Codex hook trust", () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", indexPath, "hooks", "codex", "trust"],
      { cwd: repoRoot, encoding: "utf8" },
    );

    expect(result.status).toBe(1);
		expect(result.stderr).toContain(
			"choose exactly one of --dry-run or --apply",
		);
  });

  it.each(["context", "handoff", "benchmark"])("prints namespace help for bare %s", (namespace) => {
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", indexPath, namespace],
        {
          cwd: repoRoot,
          encoding: "utf8",
        },
      );

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain(`anamnesis ${namespace}`);
      expect(result.stdout).toContain("Subcommands");
      expect(result.stdout).not.toContain("unknown");
  });

	it("rejects a bare paid benchmark scenarios flag before execution", () => {
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				indexPath,
				"benchmark",
				"work-agent-ab",
				"--scenarios",
			],
			{
				cwd: repoRoot,
				encoding: "utf8",
			},
		);

		expect(result.status).toBe(2);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain(
			"option --scenarios for `anamnesis benchmark` requires a value",
		);
	});

  it("prints context docs JSON from the CLI", () => {
		const project = fs.mkdtempSync(
			path.join(os.tmpdir(), "anamnesis-cli-docs-"),
		);
		writeFile(
			project,
			"README.md",
			"# Fixture\n\nSee [Guide](docs/guide.md).\n",
		);
    writeFile(project, "docs/guide.md", "# Guide\n");

    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        indexPath,
        "context",
        "docs",
        "--project-root",
        project,
        "--json",
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout) as {
      schema_version: string;
      summary: { pages: number; brokenLinks: number };
    };
    expect(parsed.schema_version).toBe("anamnesis.context_docs.v1");
    expect(parsed.summary.pages).toBe(2);
    expect(parsed.summary.brokenLinks).toBe(0);
  });

  it("prints first-install next steps after init reports", () => {
		const project = fs.mkdtempSync(
			path.join(os.tmpdir(), "anamnesis-cli-init-"),
		);
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        indexPath,
        "init",
        "--project-root",
        project,
        "--tools",
        "all",
        "--allow-exec-adapters",
        "--dry-run",
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
		expect(result.stdout).toContain("Next steps");
		expect(result.stdout).toContain(
			"anamnesis init --tools all --allow-exec-adapters",
		);
		expect(result.stdout).toContain("apply reviewed plan");
		expect(result.stdout).toMatch(
			/\[INFO\]\s+native automation\s+enabled via --allow-exec-adapters/,
		);
		expect(result.stdout).toMatch(/\/ontology-enrich\s+semantic ontology/);
		expect(result.stdout).toMatch(/\/handoff-prepare\s+task handoff/);
  });

  it("probes prompt capture through the strict Agentfile parser", () => {
    const project = fs.mkdtempSync(
      path.join(os.tmpdir(), "anamnesis-cli-prompt-policy-"),
    );
    writeFile(
      project,
      "Agentfile",
      `version: 2
project:
  name: fixture
tools: [codex]
fragments: []
settings:
  work_prompt_capture:
    preset: bounded
`,
    );
    const runProbe = () =>
      spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          indexPath,
          "work",
          "hook-policy-probe",
          "--project-root",
          project,
        ],
        { cwd: repoRoot, encoding: "utf8" },
      );

    const enabled = runProbe();
    expect(enabled.status).toBe(0);
    expect(enabled.stderr).toBe("");
    expect(JSON.parse(enabled.stdout)).toEqual({
      schema_version: "anamnesis.work-prompt-policy-probe.v1",
      capture_enabled: true,
    });

    writeFile(
      project,
      "Agentfile",
      `version: 2
project: []
tools: nope
fragments: nope
settings:
  work_prompt_capture:
    preset: bounded
`,
    );
    const rejected = runProbe();
    expect(rejected.status).toBe(0);
    expect(rejected.stderr).toBe("");
    expect(JSON.parse(rejected.stdout)).toEqual({
      schema_version: "anamnesis.work-prompt-policy-probe.v1",
      capture_enabled: false,
    });
  });

  it("previews project changes through apply --dry-run", () => {
		const project = fs.mkdtempSync(
			path.join(os.tmpdir(), "anamnesis-cli-apply-"),
		);
    writeMinimalAgentfile(project);

    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        indexPath,
        "apply",
        "--project-root",
        project,
        "--library",
        repoRoot,
        "--dry-run",
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("anamnesis apply");
    expect(result.stdout).toContain("fixture");
    expect(result.stdout).toContain("mode");
    expect(result.stdout).toContain("preview");
    expect(result.stdout).toContain("dry-run");
    expect(fs.existsSync(path.join(project, "AGENTS.md"))).toBe(false);
  });

  it("applies project changes by default through apply", () => {
		const project = fs.mkdtempSync(
			path.join(os.tmpdir(), "anamnesis-cli-apply-write-"),
		);
    writeMinimalAgentfile(project);

    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        indexPath,
        "apply",
        "--project-root",
        project,
        "--library",
        repoRoot,
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("anamnesis apply");
    expect(result.stdout).toContain("fixture");
    expect(result.stdout).toContain("applied");
		expect(result.stdout).not.toContain("evidence:");
    expect(fs.existsSync(path.join(project, "AGENTS.md"))).toBe(true);
  });

	it("reveals apply evidence and backup detail with --verbose", () => {
		const project = fs.mkdtempSync(
			path.join(os.tmpdir(), "anamnesis-cli-apply-verbose-"),
		);
		writeMinimalAgentfile(project);

		const result = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				indexPath,
				"apply",
				"--verbose",
				"--project-root",
				project,
				"--library",
				repoRoot,
			],
			{ cwd: repoRoot, encoding: "utf8" },
		);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("evidence:");
	});

  it("keeps update as a deprecated compatibility command", () => {
		const project = fs.mkdtempSync(
			path.join(os.tmpdir(), "anamnesis-cli-update-"),
		);
    writeMinimalAgentfile(project);

    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        indexPath,
        "update",
        "--project-root",
        project,
        "--library",
        repoRoot,
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toContain("`anamnesis update` is deprecated");
    expect(result.stdout).toContain("anamnesis update");
    expect(result.stdout).toContain("fixture");
    expect(result.stdout).toContain("preview");
    expect(result.stdout).toContain("use `anamnesis apply` to write");
    expect(fs.existsSync(path.join(project, "AGENTS.md"))).toBe(false);
  });

  it("prints the next ontology lifecycle action after apply writes managed surfaces", () => {
    const project = fs.mkdtempSync(
      path.join(os.tmpdir(), "anamnesis-cli-apply-ontology-"),
    );
    fs.mkdirSync(path.join(project, "prisma"), { recursive: true });
    fs.writeFileSync(path.join(project, "prisma", "schema.prisma"), "");
    writeFile(
      project,
      "Agentfile",
      `version: 2
project:
  name: fixture
tools:
  - claude-code
fragments:
  - id: base
    version: 1
  - id: prisma
    version: 1
`,
    );

    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        indexPath,
        "apply",
        "--project-root",
        project,
        "--library",
        repoRoot,
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("ontology next");
    expect(result.stdout).toContain("anamnesis ontology bootstrap --dry-run");
		expect(result.stdout).toContain(
			".anamnesis/ontology/prisma.bootstrap.yaml",
		);
	});

	it("keeps status compact by default and expands diagnostics with --verbose", () => {
		const project = fs.mkdtempSync(
			path.join(os.tmpdir(), "anamnesis-cli-status-ui-"),
		);
		writeMinimalAgentfile(project);
		const run = (extra: string[] = []) =>
			spawnSync(
				process.execPath,
				[
					"--import",
					"tsx",
					indexPath,
					"status",
					"--project-root",
					project,
					"--library",
					repoRoot,
					...extra,
				],
				{
					cwd: repoRoot,
					encoding: "utf8",
					env: { ...process.env, NO_COLOR: "1" },
				},
			);

		const compact = run();
		expect(compact.status).toBe(0);
		expect(compact.stdout).toContain("anamnesis status");
		expect(compact.stdout).toContain("! Attention");
		expect(compact.stdout).toMatch(/\[WARN\]\s+fragment\s+base@1/);
		expect(compact.stdout).not.toContain("Ready");
		expect(compact.stdout).toContain("managed");
		expect(compact.stdout).toContain("anamnesis status --verbose");
		expect(compact.stdout).not.toContain("generation boundary:");

		const verbose = run(["--verbose"]);
		expect(verbose.status).toBe(0);
		expect(verbose.stdout).toContain("Fragments (");
		expect(verbose.stdout).toContain("generation boundary:");
	});

	it("preserves structured status output when human rendering changes", () => {
		const project = fs.mkdtempSync(
			path.join(os.tmpdir(), "anamnesis-cli-status-json-"),
		);
		writeMinimalAgentfile(project);
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				indexPath,
				"status",
				"--project-root",
				project,
				"--library",
				repoRoot,
				"--json",
			],
			{ cwd: repoRoot, encoding: "utf8" },
		);

		expect(result.status).toBe(0);
		const parsed = JSON.parse(result.stdout) as {
			agentfile: { project: { name: string } };
			summary: { fragmentTotal: number };
		};
		expect(parsed.agentfile.project.name).toBe("fixture");
		expect(parsed.summary.fragmentTotal).toBe(1);
	});

	it("keeps a freshly initialized Claude-only project ready without Codex warnings", () => {
		const project = fs.mkdtempSync(
			path.join(os.tmpdir(), "anamnesis-cli-claude-only-"),
		);
		const initialized = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				indexPath,
				"init",
				"--project-root",
				project,
				"--library",
				repoRoot,
				"--tools",
				"claude-code",
				"--allow-exec-adapters",
			],
			{ cwd: repoRoot, encoding: "utf8" },
		);
		expect(initialized.status, initialized.stderr).toBe(0);

		const status = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				indexPath,
				"status",
				"--project-root",
				project,
				"--library",
				repoRoot,
			],
			{
				cwd: repoRoot,
				encoding: "utf8",
				env: { ...process.env, NO_COLOR: "1" },
			},
		);

		expect(status.status, status.stderr).toBe(0);
		expect(status.stdout).toContain("Ready");
		expect(status.stdout).not.toContain("Codex hook registry unavailable");
	}, CLI_PROCESS_TEST_TIMEOUT_MS);

	it("wraps doctor findings and repair actions at 48 columns", () => {
		const project = fs.mkdtempSync(
			path.join(os.tmpdir(), "anamnesis-cli-doctor-width-"),
		);
		const initialized = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				indexPath,
				"init",
				"--project-root",
				project,
				"--library",
				repoRoot,
				"--tools",
				"claude-code",
				"--allow-exec-adapters",
			],
			{ cwd: repoRoot, encoding: "utf8" },
		);
		expect(initialized.status, initialized.stderr).toBe(0);
		fs.rmSync(path.join(project, ".claude/hooks/inject-ontology.sh"));
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				indexPath,
				"doctor",
				"--project-root",
				project,
				"--library",
				repoRoot,
			],
			{
				cwd: repoRoot,
				encoding: "utf8",
				env: { ...process.env, NO_COLOR: "1", COLUMNS: "48" },
			},
		);

		expect(result.status).toBe(1);
		expect(result.stdout).toContain("fix:");
		for (const line of result.stdout.trimEnd().split("\n")) {
			expect(visibleLengthForTest(line)).toBeLessThanOrEqual(48);
		}
	}, CLI_PROCESS_TEST_TIMEOUT_MS);
});
