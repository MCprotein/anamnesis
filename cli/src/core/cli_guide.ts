import { createTui, type TuiOptions } from "./tui.js";

export function formatGettingStartedGuide(
  version: string,
  opts: TuiOptions = {},
): string {
  const ui = createTui(opts);
  return [
    ...ui.title(
      `anamnesis ${version}`,
      "AI coding agent config lifecycle manager",
    ),
    ...ui.section("Start"),
    ...ui.commandRows([
      {
        command: "anamnesis init --dry-run",
        description: "Preview first-time project adoption.",
      },
      {
        command: "anamnesis init --tools all --allow-exec-adapters",
        description: "Install Claude Code, Codex, and Cursor surfaces.",
      },
    ]),
    ...ui.section("Maintain"),
    ...ui.commandRows([
      {
        command: "anamnesis apply --dry-run --allow-exec-adapters",
        description: "Preview project-managed changes.",
      },
      {
        command: "anamnesis apply --allow-exec-adapters",
        description: "Apply reviewed project-managed changes.",
      },
      {
        command: "anamnesis doctor",
        description: "Check install integrity and repair guidance.",
      },
      {
        command: "anamnesis status",
        description: "Show fragments, drift, context, and evidence state.",
      },
    ]),
    ...ui.section("Upgrade"),
    ...ui.commandRows([
      {
        command: "anamnesis projects plan",
        description: "Preview updates across every registered project.",
      },
      {
        command: "anamnesis upgrade --apply",
				description:
					"Upgrade the CLI and synchronize safe registered projects.",
      },
    ]),
    ...ui.section("Agent Follow-Ups"),
    ...ui.commandRows([
      {
        command: "/ontology-enrich",
        description: "Add semantic relationships, flows, intent, and rules.",
      },
      {
        command: "/handoff-prepare",
        description: "Capture in-flight work before switching agents.",
      },
    ]),
    ...ui.section("More"),
    ...ui.commandRows([
      {
        command: "anamnesis --help",
        description: "Core command help.",
      },
      {
        command: "anamnesis --help --all",
        description: "Full maintainer command and flag catalog.",
      },
      {
        command: "anamnesis --version",
        description: "Installed CLI version.",
      },
    ]),
    "",
    "Docs: https://github.com/MCprotein/anamnesis",
  ].join("\n");
}

export function formatCompactHelp(
  version: string,
  opts: TuiOptions = {},
): string {
  const ui = createTui(opts);
  return [
    ...ui.title(
      `anamnesis ${version}`,
      "AI coding agent config lifecycle manager",
    ),
    "",
    "Usage:",
    `  ${ui.command("anamnesis <command> [options]")}`,
    ...ui.section("Core Commands"),
    ...ui.commandRows([
      {
        command: "init",
        description: "First-time setup for the current project.",
      },
      {
        command: "apply",
        description: "Apply project-managed changes; use --dry-run to preview.",
      },
      {
        command: "status",
        description: "Show installed fragments, drift, context, and evidence.",
      },
      {
        command: "doctor",
        description: "Diagnose install integrity and adapter wiring.",
      },
      {
        command: "upgrade",
        description: "Check or update the installed anamnesis CLI.",
      },
      {
        command: "projects",
        description: "Register, inspect, and safely update managed projects.",
      },
    ]),
    ...ui.section("Guided Workflows"),
    ...ui.commandRows([
      {
        command: "work brief --work <id> --session <id>",
				description:
					"Reconcile requirements, progress, blockers, and next work.",
      },
      {
        command: "upgrade plan",
        description: "Read-only package and project apply plan with choices.",
      },
      {
        command: "projects plan|apply",
        description: "Preview or apply updates across registered projects.",
      },
    ]),
    ui.note(
      "Advanced namespaces such as context, handoff, benchmark, release, migrate, promote, and ontology stay available through diagnostics or `--help --all`.",
    ),
    ...ui.section("Compatibility"),
    ...ui.commandRows([
      {
        command: "update",
        description: "Deprecated compatibility command for apply.",
      },
    ]),
    ...ui.section("Common Flags"),
    ...ui.commandRows([
      {
        command: "--project-root <path>",
				description:
					"Target directory; defaults to the current working directory.",
      },
      {
        command: "--library <path>",
        description: "Library path; defaults to the bundled package.",
      },
      {
        command: "--allow-exec-adapters",
				description:
					"Permit hooks, commands, skills, Cursor rules, and Codex wrappers.",
      },
      {
        command: "--json",
        description: "Print structured output where supported.",
      },
			{
				command: "--verbose",
				description: "Expand human-readable diagnostics where supported.",
			},
    ]),
    "",
		ui.note(
			"Use `anamnesis --help --all` for the full maintainer command and flag catalog.",
		),
    "Docs: https://github.com/MCprotein/anamnesis",
  ].join("\n");
}

export type HelpNamespace = "context" | "handoff" | "benchmark" | "work";

export function formatNamespaceHelp(
  namespace: HelpNamespace,
  opts: TuiOptions = {},
): string {
  const ui = createTui(opts);
  const rows = namespaceRows(namespace);
  return [
    ...ui.title(`anamnesis ${namespace}`, namespaceSubtitle(namespace)),
    ...ui.section("Subcommands"),
    ...ui.commandRows(rows),
    "",
    ui.note("Use `anamnesis --help --all` for every advanced flag."),
  ].join("\n");
}

function namespaceSubtitle(namespace: HelpNamespace): string {
  switch (namespace) {
    case "context":
      return "Index, retrieve, diagnose, and resume project context.";
    case "handoff":
      return "Draft and lifecycle-manage session handoff archives.";
    case "benchmark":
      return "Record deterministic and model-dependent context evidence.";
    case "work":
      return "Capture requirements and keep delivery state continuous across sessions.";
  }
}

function namespaceRows(namespace: HelpNamespace) {
  switch (namespace) {
    case "context":
      return [
				{
					command: "context index",
					description: "Build a local source-pointer index.",
				},
				{
					command: "context docs",
					description:
						"Summarize Markdown pages, links, backlinks, and ontology refs.",
				},
				{
					command: "context query <query>",
					description:
						"Search indexed context and print exact source pointers.",
				},
				{
					command: "context user-instructions [--apply]",
          description: "Preview or sync personal Claude and Codex guidance locally.",
        },
        {
          command: "context audit-instructions",
          description: "Audit instruction ownership, size and duplicate candidates (read-only).",
        },
        {
          command: "context diagnose",
					description:
						"Report stale handoff, ontology, docs, and evidence issues.",
				},
				{
					command: "context policy configure --scope user",
					description: "Write the user Work policy file.",
				},
				{
					command: "context resume",
					description: "Print or write a compact resume bundle.",
				},
				{
					command: "context subagent-preamble",
					description: "Print launcher-wrapper context for external subagents.",
				},
      ];
    case "handoff":
      return [
				{
					command: "handoff draft",
					description:
						"Draft a handoff from git status, evidence, and active pointers.",
				},
				{
					command: "handoff close",
					description:
						"Close a finalized archive and clean matching active entries.",
				},
				{
					command: "handoff deprecate",
					description: "Mark an archive deprecated or superseded.",
				},
      ];
    case "benchmark":
      return [
				{
					command: "benchmark report",
					description: "Generate the deterministic context-quality scorecard.",
				},
				{
					command: "benchmark retrieval",
					description:
						"Measure source-pointer query ranking over public-safe fixtures.",
				},
				{
					command: "benchmark upgrade",
					description: "Run sanitized upgrade fixtures and graph evidence.",
				},
				{
					command: "benchmark task",
					description: "Record a model-dependent task benchmark run.",
				},
				{
					command: "benchmark task-series",
					description: "Roll up repeated full/compact task comparisons.",
				},
				{
					command: "benchmark subagent-injection",
					description: "Measure repeated subagent context injection evidence.",
				},
				{
					command: "benchmark checkpoint",
					description:
						"Measure checkpoint hook cost and simulate wake counts.",
				},
				{
					command: "benchmark user-pain <export.txt...>",
					description:
						"Count user pain signals and rule violations in /export text.",
				},
				{
					command: "benchmark prompt-gate",
					description:
						"Decide whether prompt-time context injection is justified.",
				},
      ];
    case "work":
      return [
				{
					command: "work create",
					description:
						"Create a Work from one exact source prompt and a strict contract draft.",
				},
				{
					command: "work amend",
					description: "Append requirements to the current Work contract.",
				},
				{
					command: "work transition",
					description:
						"Record one requirement status transition with evidence.",
				},
				{
					command: "work close",
					description:
						"Close a requirements-ready Work as completed, or a Work whose requirements are all waived or superseded as abandoned, with source-backed authority.",
				},
				{
					command: "work review request|record --expected-head <hash>",
					description: "Prepare or record bounded independent-review evidence.",
				},
				{
					command: "work delegation assess|record|waive --expected-head <hash>",
					description:
						"Record runtime-neutral parallelism and delegation evidence.",
				},
				{
					command: "work readiness --action <action> [--inputs <path>]",
					description:
						"Evaluate current protected-action obligations without mutation.",
				},
				{
					command: "work prompt",
					description:
						"Classify, allocate, or garbage-collect privately staged user prompts.",
				},
				{
					command: "work status",
					description: "Refold and report authoritative Work state.",
				},
				{
					command: "work brief",
					description: "Prepare a session-scoped reconciliation briefing.",
				},
				{
					command: "work confirm",
					description:
						"Acknowledge that a prepared briefing was actually presented.",
				},
				{
					command: "work switch",
					description:
						"Move one session cursor to another Work without mutating either Work.",
				},
      ];
  }
}
