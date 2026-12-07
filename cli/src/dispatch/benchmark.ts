import {
	optionalRequiredCommaListFlag,
	parseBenchmarkAttemptsFlag,
	parseBenchmarkRunsFlag,
	parseCommaListFlag,
	type ParsedArgs,
	parseOptionalPositiveIntegerFlag,
	parseWorkContinuityBenchmarkFlag,
} from "../cli/args.js";
import {
	benchmarkCompare,
	BenchmarkError,
	benchmarkReport,
} from "../commands/benchmark.js";
import {
	benchmarkAgentLabel,
	parseBenchmarkAgent,
} from "../commands/benchmark_agent.js";
import { benchmarkAgentExec } from "../commands/benchmark_agent_exec.js";
import {
	checkpointBenchmark,
	CheckpointBenchmarkError,
	checkpointChartsFromJson,
} from "../commands/benchmark_checkpoint.js";
import {
	benchmarkGallery,
	BenchmarkGalleryError,
} from "../commands/benchmark_gallery.js";
import {
	promptDeltaGate,
	PromptDeltaGateError,
} from "../commands/benchmark_prompt_gate.js";
import {
	retrievalBenchmark,
	RetrievalBenchmarkError,
} from "../commands/benchmark_retrieval.js";
import {
	sessionContextBenchmark,
	SessionContextBenchmarkError,
} from "../commands/benchmark_session_context.js";
import {
	subagentInjectionBenchmark,
	SubagentInjectionBenchmarkError,
} from "../commands/benchmark_subagent_injection.js";
import {
	agentTaskBenchmark,
	agentTaskBenchmarkCompare,
	agentTaskBenchmarkCompareTemplate,
	AgentTaskBenchmarkError,
	agentTaskBenchmarkTemplate,
} from "../commands/benchmark_task.js";
import {
	agentTaskBenchmarkSeries,
	AgentTaskBenchmarkSeriesError,
} from "../commands/benchmark_task_series.js";
import {
	BenchmarkTraceError,
	benchmarkTraceRollup,
} from "../commands/benchmark_trace.js";
import {
	upgradeBenchmark,
	UpgradeBenchmarkError,
} from "../commands/benchmark_upgrade.js";
import {
	UserPainBenchmarkError,
	userPainBenchmark,
} from "../commands/benchmark_user_pain.js";
import {
	workContinuityBenchmark,
	WorkContinuityBenchmarkError,
} from "../commands/benchmark_work.js";
import {
	workAgentBenchmark,
	WorkAgentBenchmarkError,
	type WorkAgentScenarioId,
} from "../commands/benchmark_work_agent.js";
import {
	type ParallelProtocol,
	workParallelAgentBenchmark,
} from "../commands/benchmark_work_parallel_agent.js";
import { formatNamespaceHelp } from "../core/cli_guide.js";
import { resolveLibraryRoot } from "../library_root.js";
import {
	reportAgentTaskBenchmark,
	reportAgentTaskBenchmarkCompare,
	reportAgentTaskBenchmarkSeries,
	reportBenchmark,
	reportBenchmarkCompare,
	reportBenchmarkGallery,
	reportBenchmarkTrace,
	reportPromptDeltaGate,
	reportRetrievalBenchmark,
	reportSessionContextBenchmark,
	reportSubagentInjectionBenchmark,
	reportUpgradeBenchmark,
	reportWorkAgentBenchmark,
	reportWorkContinuityBenchmark,
	reportWorkParallelAgentBenchmark,
} from "../report/benchmark.js";
import { reportCheckpointBenchmark } from "../report/benchmark_checkpoint.js";
import { reportUserPainBenchmark } from "../report/benchmark_user_pain.js";

const CHARTS_FROM_CONFLICTING_FLAGS: readonly string[] = [
  "write",
  "json",
  "runs",
  "rounds",
  "fingerprint-files",
  "fingerprint-runs",
  "fingerprint-worktrees",
];

export async function runBenchmark({ positional, flags }: ParsedArgs): Promise<number> {
  const sub = positional[0];
  if (sub === undefined) {
    console.log(formatNamespaceHelp("benchmark"));
    return 0;
  }
  if (
    sub !== "report" &&
    sub !== "compare" &&
    sub !== "gallery" &&
    sub !== "trace" &&
    sub !== "upgrade" &&
    sub !== "work-continuity" &&
sub !== "work-agent-ab" &&
sub !== "work-parallel-agent-ab" &&
sub !== "agent-exec" &&
    sub !== "task" &&
    sub !== "task-compare" &&
    sub !== "task-series" &&
    sub !== "prompt-gate" &&
    sub !== "retrieval" &&
    sub !== "session-context" &&
    sub !== "subagent-injection" &&
    sub !== "checkpoint" &&
    sub !== "user-pain"
  ) {
    console.error(
      `error: unknown 'benchmark' subcommand: ${sub ?? "(none)"}`,
    );
    console.error(
      `usage: anamnesis benchmark report [--json] [--append] [--output=<path>]`,
    );
    console.error(
      `       anamnesis benchmark compare --baseline <path> --after <path> [--json] [--append] [--output=<path>]`,
    );
    console.error(
      `       anamnesis benchmark gallery [--json] [--write] [--validate] [--output=<path>]`,
    );
    console.error(
      `       anamnesis benchmark trace [--json] [--append] [--output=<path>] [--source=<path>]`,
    );
    console.error(
      `       anamnesis benchmark upgrade [--json] [--write] [--append] [--runs=<n>] [--output=<dir>]`,
    );
    console.error(
      `       anamnesis benchmark work-continuity [--json] [--write] [--append] [--runs=<n>] [--requirements=<n>] [--compact-window=<n>] [--output=<dir>]`,
    );
console.error(
	`       anamnesis benchmark work-agent-ab [--json] [--write] [--runs=<n>] [--agent=codex|claude] [--model=<id>] [--output=<dir>]`,
);
console.error(
	`       anamnesis benchmark work-parallel-agent-ab [--protocol=validate|shadow|final] [--json] [--write] [--agent=codex|claude] [--model=<id>] [--output=<dir>]`,
);
console.error(
	`       anamnesis benchmark agent-exec --agent=claude --model=<id> --cwd=<dir> [--output-schema=<file>] [--effort=<level>] [--tools=read-only|workspace-write] [--timeout-ms=<n>] [--summary-file=<file>] [--raw-stream-file=<file>] < prompt`,
);
    console.error(
      `       anamnesis benchmark task --input <path> [--json] [--append] [--output=<path>]`,
    );
    console.error(
      `       anamnesis benchmark task-compare --full <path> --compact <path> [--json] [--append] [--output=<path>]`,
    );
		console.error(`       anamnesis benchmark task-compare --template`);
    console.error(
      `       anamnesis benchmark task-series [--json] [--write] [--source=<path>] [--output=<dir>]`,
    );
    console.error(
      `       anamnesis benchmark prompt-gate [--json] [--append] [--output=<path>]`,
    );
    console.error(
      `       anamnesis benchmark retrieval [--json] [--write] [--append] [--output=<dir>]`,
    );
    console.error(
      `       anamnesis benchmark session-context [--json] [--write] [--output=<dir>]`,
    );
    console.error(
      `       anamnesis benchmark subagent-injection [--json] [--write] [--append] [--attempts=<n>] [--output=<dir>]`,
    );
    console.error(
      `       anamnesis benchmark checkpoint [--json] [--write] [--runs=<n>] [--rounds=<n>] [--fingerprint-files=<n>] [--fingerprint-runs=<n>] [--fingerprint-worktrees=<n>] [--output=<dir>]`,
    );
    console.error(
      `       anamnesis benchmark user-pain <export.txt...> [--json] [--rules <corrections.yaml>] [--keywords <keywords.yaml>]`,
    );
    return 1;
  }
  try {
    if (sub === "user-pain") {
      const pathFlag = (name: string): string | undefined => {
        const value = flags[name];
        if (value === true) {
          throw new UserPainBenchmarkError(`--${name} requires a file path`);
        }
        return typeof value === "string" ? value : undefined;
      };
      const result = userPainBenchmark({
        exportPaths: positional.slice(1),
        rulesPath: pathFlag("rules"),
        keywordsPath: pathFlag("keywords"),
      });
      if (flags["json"] === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        reportUserPainBenchmark(result);
      }
      return 0;
    }

    if (sub === "checkpoint") {
      const chartsFrom = flags["charts-from"];
      if (chartsFrom === true || chartsFrom === "") {
        throw new CheckpointBenchmarkError(
          "--charts-from requires a checkpoint.json path",
        );
      }
      if (typeof chartsFrom === "string") {
        const conflicts = CHARTS_FROM_CONFLICTING_FLAGS.filter(
          (name) => flags[name] !== undefined,
        );
        if (conflicts.length > 0) {
          throw new CheckpointBenchmarkError(
            `--charts-from only renders charts; remove ${conflicts.map((name) => `--${name}`).join(", ")}`,
          );
        }
        const charts = checkpointChartsFromJson({
          projectRoot:
            (flags["project-root"] as string | undefined) ?? process.cwd(),
          jsonPath: chartsFrom,
          outputPath: flags["output"] as string | undefined,
        });
        for (const chart of charts) console.log(`artifact: ${chart}`);
        return 0;
      }
      const result = await checkpointBenchmark({
        projectRoot:
          (flags["project-root"] as string | undefined) ?? process.cwd(),
        runs: parseBenchmarkRunsFlag(flags["runs"]),
        rounds: parseOptionalPositiveIntegerFlag(flags["rounds"], "--rounds"),
        fingerprintFiles: parseOptionalPositiveIntegerFlag(
          flags["fingerprint-files"],
          "--fingerprint-files",
        ),
        fingerprintRuns: parseOptionalPositiveIntegerFlag(
          flags["fingerprint-runs"],
          "--fingerprint-runs",
        ),
        fingerprintWorktrees: parseOptionalPositiveIntegerFlag(
          flags["fingerprint-worktrees"],
          "--fingerprint-worktrees",
        ),
        write: flags["write"] === true,
        outputPath: flags["output"] as string | undefined,
      });
      if (flags["json"] === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        reportCheckpointBenchmark(result);
      }
      return result.ok ? 0 : 1;
    }

    if (sub === "subagent-injection") {
      const result = subagentInjectionBenchmark({
        projectRoot:
          (flags["project-root"] as string | undefined) ?? process.cwd(),
        attempts: parseBenchmarkAttemptsFlag(flags["attempts"]),
        write: flags["write"] === true,
        append: flags["append"] === true,
        outputPath: flags["output"] as string | undefined,
      });
      if (flags["json"] === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        reportSubagentInjectionBenchmark(result);
      }
      return result.ok ? 0 : 1;
    }

    if (sub === "session-context") {
      const result = sessionContextBenchmark({
        projectRoot:
          (flags["project-root"] as string | undefined) ?? process.cwd(),
        write: flags["write"] === true,
        outputPath: flags["output"] as string | undefined,
      });
      if (flags["json"] === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        reportSessionContextBenchmark(result);
      }
      return 0;
    }

    if (sub === "retrieval") {
      const result = retrievalBenchmark({
        projectRoot:
          (flags["project-root"] as string | undefined) ?? process.cwd(),
        write: flags["write"] === true,
        append: flags["append"] === true,
        outputPath: flags["output"] as string | undefined,
      });
      if (flags["json"] === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        reportRetrievalBenchmark(result);
      }
      return result.summary.ok ? 0 : 1;
    }

    if (sub === "prompt-gate") {
      const maxTokens = parseOptionalPositiveIntegerFlag(
        flags["max-tokens"],
        "--max-tokens",
      );
      const result = promptDeltaGate({
        projectRoot:
          (flags["project-root"] as string | undefined) ?? process.cwd(),
        libraryRoot:
          (flags["library"] as string | undefined) ?? resolveLibraryRoot(),
        append: flags["append"] === true,
        outputPath: flags["output"] as string | undefined,
        sources: parseCommaListFlag(flags["source"]),
				...(maxTokens !== undefined
					? { maxPromptDeltaTokens: maxTokens }
					: {}),
      });
      if (flags["json"] === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        reportPromptDeltaGate(result);
      }
      return 0;
    }

    if (sub === "task") {
      if (flags["template"] === true) {
        console.log(JSON.stringify(agentTaskBenchmarkTemplate(), null, 2));
        return 0;
      }
      const inputPath = flags["input"];
      if (typeof inputPath !== "string") {
        console.error(
          `usage: anamnesis benchmark task --input <path> [--json] [--append] [--output=<path>]`,
        );
				console.error(`       anamnesis benchmark task --template`);
        return 1;
      }
      const result = agentTaskBenchmark({
        projectRoot:
          (flags["project-root"] as string | undefined) ?? process.cwd(),
        inputPath,
        append: flags["append"] === true,
        outputPath: flags["output"] as string | undefined,
      });
      if (flags["json"] === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        reportAgentTaskBenchmark(result);
      }
      return 0;
    }

    if (sub === "task-compare") {
      if (flags["template"] === true) {
				console.log(
					JSON.stringify(agentTaskBenchmarkCompareTemplate(), null, 2),
				);
        return 0;
      }
      const fullInputPath = flags["full"];
      const compactInputPath = flags["compact"];
      if (
        typeof fullInputPath !== "string" ||
        typeof compactInputPath !== "string"
      ) {
        console.error(
          `usage: anamnesis benchmark task-compare --full <path> --compact <path> [--json] [--append] [--output=<path>]`,
        );
				console.error(`       anamnesis benchmark task-compare --template`);
        return 1;
      }
      const result = agentTaskBenchmarkCompare({
        projectRoot:
          (flags["project-root"] as string | undefined) ?? process.cwd(),
        fullInputPath,
        compactInputPath,
        append: flags["append"] === true,
        outputPath: flags["output"] as string | undefined,
      });
      if (flags["json"] === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        reportAgentTaskBenchmarkCompare(result);
      }
      return 0;
    }

    if (sub === "task-series") {
      const result = agentTaskBenchmarkSeries({
        projectRoot:
          (flags["project-root"] as string | undefined) ?? process.cwd(),
        sources: parseCommaListFlag(flags["source"]),
        write: flags["write"] === true,
        outputPath: flags["output"] as string | undefined,
      });
      if (flags["json"] === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        reportAgentTaskBenchmarkSeries(result);
      }
      return 0;
    }

    if (sub === "trace") {
      const result = benchmarkTraceRollup({
        projectRoot:
          (flags["project-root"] as string | undefined) ?? process.cwd(),
        sourcePath: flags["source"] as string | undefined,
        append: flags["append"] === true,
        outputPath: flags["output"] as string | undefined,
      });
      if (flags["json"] === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        reportBenchmarkTrace(result);
      }
      return result.ok ? 0 : 1;
    }

    if (sub === "upgrade") {
      const result = upgradeBenchmark({
        projectRoot:
          (flags["project-root"] as string | undefined) ?? process.cwd(),
        runs: parseBenchmarkRunsFlag(flags["runs"]),
        write: flags["write"] === true,
        append: flags["append"] === true,
        outputPath: flags["output"] as string | undefined,
      });
      if (flags["json"] === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        reportUpgradeBenchmark(result);
      }
      return result.ok ? 0 : 1;
    }

if (sub === "work-continuity") {
	const result = workContinuityBenchmark({
		projectRoot:
			(flags["project-root"] as string | undefined) ?? process.cwd(),
		runs: parseWorkContinuityBenchmarkFlag(flags["runs"], "--runs"),
		requirements: parseWorkContinuityBenchmarkFlag(
			flags["requirements"],
			"--requirements",
		),
		compactFactWindow: parseWorkContinuityBenchmarkFlag(
			flags["compact-window"],
			"--compact-window",
		),
		write: flags["write"] === true,
		append: flags["append"] === true,
		outputPath: flags["output"] as string | undefined,
	});
	if (flags["json"] === true) {
		console.log(JSON.stringify(result, null, 2));
	} else {
		reportWorkContinuityBenchmark(result);
	}
	return result.ok ? 0 : 1;
}

if (sub === "work-agent-ab") {
	const agent = parseBenchmarkAgent(flags["agent"]);
	const result = workAgentBenchmark({
		projectRoot:
			(flags["project-root"] as string | undefined) ?? process.cwd(),
		runs: parseWorkContinuityBenchmarkFlag(flags["runs"], "--runs"),
		agent,
		model: flags["model"] as string | undefined,
		strict: flags["strict"] === true,
		scenarios: optionalRequiredCommaListFlag(flags, "scenarios") as
			| WorkAgentScenarioId[]
			| undefined,
		write: flags["write"] === true,
		outputPath: flags["output"] as string | undefined,
		onPlan: ({ runs, scenarios, invocations }) => {
			if (flags["json"] !== true) {
				console.error(
					`planning ${invocations} ${benchmarkAgentLabel(agent)} invocations (${scenarios} scenarios x ${runs} runs x 2 conditions)`,
				);
			}
		},
	});
	if (flags["json"] === true) {
		console.log(JSON.stringify(result, null, 2));
	} else {
		reportWorkAgentBenchmark(result);
	}
	return result.ok ? 0 : 1;
}

if (sub === "work-parallel-agent-ab") {
	const explicitProtocol = flags["protocol"];
	if (explicitProtocol !== undefined && flags["runs"] !== undefined) {
		throw new Error("--runs cannot be combined with --protocol");
	}
			const protocolValue =
				explicitProtocol ??
		(flags["runs"] !== undefined ? "legacy" : "validate");
	if (
		typeof protocolValue !== "string" ||
		!["validate", "shadow", "final", "legacy"].includes(protocolValue)
	) {
		throw new Error("--protocol must be validate, shadow, or final");
	}
	const parallelAgent = parseBenchmarkAgent(flags["agent"]);
	const result = await workParallelAgentBenchmark({
		projectRoot:
			(flags["project-root"] as string | undefined) ?? process.cwd(),
		agent: parallelAgent,
		protocol: protocolValue as ParallelProtocol,
		runs:
			protocolValue === "legacy"
				? parseWorkContinuityBenchmarkFlag(flags["runs"], "--runs")
				: undefined,
		model: flags["model"] as string | undefined,
		write: flags["write"] === true,
		outputPath: flags["output"] as string | undefined,
		onPlan: ({ runs, invocations }) => {
			if (flags["json"] !== true) {
				console.error(
					`planning ${invocations} ${protocolValue === "validate" ? "local fake-runner" : benchmarkAgentLabel(parallelAgent)} invocations (${runs} ${protocolValue === "legacy" ? "pairs" : "pairs/family x 3 families"} x 2 conditions x 4 model stages; 2 deterministic stages excluded)`,
				);
			}
		},
	});
	if (flags["json"] === true) {
		console.log(JSON.stringify(result, null, 2));
	} else {
		reportWorkParallelAgentBenchmark(result);
	}
	return result.ok ? 0 : 1;
}

	if (sub === "agent-exec") {
		const controller = new AbortController();
		const abort = (): void => controller.abort();
		process.once("SIGTERM", abort);
		process.once("SIGINT", abort);
		try {
			const result = await benchmarkAgentExec({
				agent: flags["agent"],
				model: flags["model"],
				cwd: flags["cwd"],
				outputSchema: flags["output-schema"],
				effort: flags["effort"],
				tools: flags["tools"],
				timeoutMs: parseOptionalPositiveIntegerFlag(
					flags["timeout-ms"],
					"--timeout-ms",
				),
				summaryFile: flags["summary-file"],
				rawStreamFile: flags["raw-stream-file"],
				prompt: await readAllStdin(),
				signal: controller.signal,
			});
			process.stdout.write(result.stdout);
			if (result.stderr.length > 0) process.stderr.write(result.stderr);
			return result.exitCode;
		} finally {
			process.off("SIGTERM", abort);
			process.off("SIGINT", abort);
		}
	}

    if (sub === "gallery") {
      const result = benchmarkGallery({
        projectRoot:
          (flags["project-root"] as string | undefined) ?? process.cwd(),
        outputPath: flags["output"] as string | undefined,
        write: flags["write"] === true,
        validate: flags["validate"] === true,
        sources: parseCommaListFlag(flags["source"]),
      });
      if (flags["json"] === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        reportBenchmarkGallery(result);
      }
      return result.ok ? 0 : 1;
    }

    if (sub === "compare") {
      const baselinePath = flags["baseline"];
      const afterPath = flags["after"];
			if (
				typeof baselinePath !== "string" ||
				typeof afterPath !== "string"
			) {
        console.error(
          `usage: anamnesis benchmark compare --baseline <path> --after <path> [--json] [--append] [--output=<path>]`,
        );
        return 1;
      }
      const result = benchmarkCompare({
        projectRoot:
          (flags["project-root"] as string | undefined) ?? process.cwd(),
        baselinePath,
        afterPath,
        append: flags["append"] === true,
        outputPath: flags["output"] as string | undefined,
      });
      if (flags["json"] === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        reportBenchmarkCompare(result);
      }
      return 0;
    }

    const result = benchmarkReport({
      projectRoot:
        (flags["project-root"] as string | undefined) ?? process.cwd(),
      libraryRoot:
        (flags["library"] as string | undefined) ?? resolveLibraryRoot(),
      append: flags["append"] === true,
      outputPath: flags["output"] as string | undefined,
    });
    if (flags["json"] === true) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      reportBenchmark(result);
    }
    return 0;
  } catch (e) {
    if (
      e instanceof BenchmarkError ||
      e instanceof BenchmarkGalleryError ||
      e instanceof BenchmarkTraceError ||
      e instanceof UpgradeBenchmarkError ||
	e instanceof WorkContinuityBenchmarkError ||
	e instanceof WorkAgentBenchmarkError ||
      e instanceof AgentTaskBenchmarkError ||
      e instanceof AgentTaskBenchmarkSeriesError ||
      e instanceof PromptDeltaGateError ||
      e instanceof SessionContextBenchmarkError ||
      e instanceof RetrievalBenchmarkError ||
      e instanceof SubagentInjectionBenchmarkError ||
      e instanceof CheckpointBenchmarkError ||
      e instanceof UserPainBenchmarkError
    ) {
      console.error(`error: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

async function readAllStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}
