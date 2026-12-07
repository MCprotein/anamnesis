import {
	type ClaudeExecResponse,
	ClaudeToolProfile,
	type ClaudeToolProfileId,
	runClaudeExecAsync,
	runClaudeExecSync,
} from "./benchmark_claude_exec.js";
import type { WorkAgentRunner } from "./benchmark_work_agent.js";
import type { ParallelRunner } from "./benchmark_work_parallel_agent_types.js";

export interface ClaudeRunnerOptions {
	effort?: string;
	toolProfile?: ClaudeToolProfileId;
	claudeBin?: string;
	timeoutMs?: number;
	parentEnv?: NodeJS.ProcessEnv;
}

export function claudeWorkAgentRunner(
	options: ClaudeRunnerOptions = {},
): WorkAgentRunner {
	return (request) =>
		withModelGuard(
			runClaudeExecSync({
				...request,
				...options,
				toolProfile: options.toolProfile ?? ClaudeToolProfile.ReadOnly,
			}),
			request.model,
		);
}

export function claudeParallelRunner(
	options: ClaudeRunnerOptions = {},
): ParallelRunner {
	return async (request) =>
		withModelGuard(
			await runClaudeExecAsync({
				...request,
				...options,
				toolProfile: options.toolProfile ?? ClaudeToolProfile.ReadOnly,
			}),
			request.model,
		);
}

export function claudeModelProblem(
	response: ClaudeExecResponse,
	model: string,
): string | undefined {
	if (response.status !== 0) return undefined;
	const initModel = response.claude.init?.model;
	if (initModel === undefined) return "claude-init-missing";
	if (initModel !== model) {
		return `claude-model-mismatch: requested ${model}, started ${initModel}`;
	}
	if (
		response.claude.usage !== undefined &&
		Object.keys(response.claude.usage.model_usage).length > 0 &&
		!response.claude.models.includes(model)
	) {
		return `claude-model-mismatch: requested ${model}, billed ${response.claude.models.join(",")}`;
	}
	return undefined;
}

function withModelGuard(
	response: ClaudeExecResponse,
	model: string,
): ClaudeExecResponse {
	const problem = claudeModelProblem(response, model);
	if (problem === undefined) return response;
	return {
		...response,
		status: null,
		stderr: `${response.stderr}\n${problem}`,
		claude: { ...response.claude, ok: false, error: problem },
	};
}
