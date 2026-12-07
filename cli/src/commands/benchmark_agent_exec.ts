import * as fs from "node:fs";
import * as path from "node:path";
import { BenchmarkAgent, parseBenchmarkAgent } from "./benchmark_agent.js";
import {
	type ClaudeExecResponse,
	ClaudeToolProfile,
	type ClaudeToolProfileId,
	runClaudeExecAsync,
} from "./benchmark_claude_exec.js";
import { claudeModelProblem } from "./benchmark_claude_runners.js";

export interface AgentExecOptions {
	agent: unknown;
	model: unknown;
	cwd: unknown;
	outputSchema?: unknown;
	effort?: unknown;
	tools?: unknown;
	timeoutMs?: number;
	summaryFile?: unknown;
	rawStreamFile?: unknown;
	prompt: string;
	signal?: AbortSignal;
	claudeBin?: string;
	parentEnv?: NodeJS.ProcessEnv;
}

export interface AgentExecResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

const TOOL_PROFILE_IDS: readonly string[] = Object.values(ClaudeToolProfile);

export async function benchmarkAgentExec(
	options: AgentExecOptions,
): Promise<AgentExecResult> {
	if (parseBenchmarkAgent(options.agent) !== BenchmarkAgent.Claude) {
		throw new Error("agent-exec supports only --agent=claude; run codex exec directly");
	}
	const model = requiredString(options.model, "--model");
	const cwd = path.resolve(requiredString(options.cwd, "--cwd"));
	const response = await runClaudeExecAsync({
		cwd,
		model,
		prompt: options.prompt,
		outputSchemaPath: optionalString(options.outputSchema, "--output-schema"),
		effort: optionalString(options.effort, "--effort"),
		toolProfile: parseToolProfile(options.tools),
		timeoutMs: options.timeoutMs,
		signal: options.signal,
		claudeBin: options.claudeBin,
		parentEnv: options.parentEnv,
		rawStreamPath: optionalString(options.rawStreamFile, "--raw-stream-file"),
	});
	const summaryFile = optionalString(options.summaryFile, "--summary-file");
	if (summaryFile !== undefined) {
		fs.writeFileSync(summaryFile, `${JSON.stringify(summaryRecord(response, model), null, 2)}\n`);
	}
	const problem = claudeModelProblem(response, model);
	return {
		exitCode: problem !== undefined ? 3 : (response.status ?? 124),
		stdout: response.stdout,
		stderr:
			problem !== undefined ? `${response.stderr}\n${problem}\n` : response.stderr,
	};
}

function summaryRecord(
	response: ClaudeExecResponse,
	model: string,
): Record<string, unknown> {
	return {
		requested_model: model,
		status: response.status,
		timed_out: response.timedOut,
		elapsed_ms: Math.round(response.elapsedMs),
		claude: response.claude,
	};
}

function parseToolProfile(value: unknown): ClaudeToolProfileId {
	if (value === undefined) return ClaudeToolProfile.ReadOnly;
	if (typeof value !== "string" || !TOOL_PROFILE_IDS.includes(value)) {
		throw new Error(`--tools must be one of: ${TOOL_PROFILE_IDS.join(", ")}`);
	}
	return value as ClaudeToolProfileId;
}

function requiredString(value: unknown, flag: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`${flag} is required`);
	}
	return value;
}

function optionalString(value: unknown, flag: string): string | undefined {
	if (value === undefined) return undefined;
	return requiredString(value, flag);
}
