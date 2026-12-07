import { describe, expect, it } from "vitest";
import {
	CLAUDE_TOOL_COMMAND_PREFIX,
	claudeStreamToCodexJsonl,
} from "./benchmark_claude_stream.js";
import { parseCodexJsonl } from "./benchmark_work_agent.js";
import { parseStageJsonl } from "./benchmark_work_parallel_agent_runner.js";

const MODEL = "claude-test-model";

function stream(lines: unknown[]): string {
	return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

function init(): Record<string, unknown> {
	return {
		type: "system",
		subtype: "init",
		session_id: "session-1",
		model: MODEL,
		tools: ["Bash", "Read", "StructuredOutput"],
		mcp_servers: [],
		plugins: [{ name: "builtin-plugin" }],
		permissionMode: "dontAsk",
		claude_code_version: "9.9.9",
		apiKeySource: "none",
	};
}

function toolUse(id: string, name: string, input: unknown): Record<string, unknown> {
	return {
		type: "assistant",
		message: { content: [{ type: "tool_use", id, name, input }] },
	};
}

function toolResult(id: string, content: unknown, isError = false): Record<string, unknown> {
	return {
		type: "user",
		message: {
			content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }],
		},
	};
}

function result(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		type: "result",
		subtype: "success",
		is_error: false,
		num_turns: 3,
		duration_ms: 1200,
		structured_output: { ttl: 45 },
		usage: {
			input_tokens: 1,
			cache_creation_input_tokens: 1,
			cache_read_input_tokens: 1,
			output_tokens: 1,
			service_tier: "standard",
			cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1 },
		},
		modelUsage: {
			[MODEL]: {
				inputTokens: 10,
				outputTokens: 20,
				cacheReadInputTokens: 300,
				cacheCreationInputTokens: 4000,
				costUSD: 0.5,
			},
			"claude-helper": {
				inputTokens: 1,
				outputTokens: 2,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				costUSD: 0.01,
			},
		},
		total_cost_usd: 0.51,
		permission_denials: [],
		...overrides,
	};
}

function events(jsonl: string): Record<string, unknown>[] {
	return jsonl
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("claudeStreamToCodexJsonl", () => {
	it("maps every tool call except StructuredOutput to a command item", () => {
		const conversion = claudeStreamToCodexJsonl(
			stream([
				init(),
				toolUse("t1", "Bash", { command: "anamnesis context query cache" }),
				toolResult("t1", "CACHE_POLICY_CURRENT_V1"),
				toolUse("t2", "Read", { file_path: "docs/a.md" }),
				toolResult("t2", [{ type: "text", text: "line one" }], true),
				{ type: "system", subtype: "compact_boundary" },
				toolUse("t3", "StructuredOutput", { ttl: 45 }),
				toolResult("t3", "Structured output provided successfully"),
				result({
					duration_api_ms: 900,
					permission_denials: [{ tool_name: "Write" }],
				}),
			]),
		);
		const items = events(conversion.jsonl)
			.filter((event) => event.type === "item.completed")
			.map((event) => event.item as Record<string, unknown>);
		expect(items).toEqual([
			{
				id: "item_1",
				type: "command_execution",
				command: "anamnesis context query cache",
				aggregated_output: "CACHE_POLICY_CURRENT_V1",
				exit_code: 0,
				status: "completed",
			},
			{
				id: "item_2",
				type: "command_execution",
				command: `${CLAUDE_TOOL_COMMAND_PREFIX}Read {"file_path":"docs/a.md"}`,
				aggregated_output: "line one",
				exit_code: null,
				status: "failed",
			},
			{ id: "item_3", type: "agent_message", text: '{"ttl":45}' },
		]);
		expect(conversion.summary).toMatchObject({
			ok: true,
			tool_calls: 2,
			structured_output_calls: 1,
			num_turns: 3,
			duration_api_ms: 900,
			service_tier: "standard",
			denied_tools: ["Write"],
			system_events: { init: 1, compact_boundary: 1 },
			models: ["claude-helper", MODEL],
			init: {
				model: MODEL,
				plugins: ["builtin-plugin"],
				mcp_servers: 0,
				api_key_source: "none",
			},
		});
	});

	it("normalizes usage to Codex semantics and keeps the Claude split", () => {
		const conversion = claudeStreamToCodexJsonl(stream([init(), result()]));
		const completed = events(conversion.jsonl).at(-1);
		expect(completed?.type).toBe("turn.completed");
		expect(completed?.usage).toMatchObject({
			input_tokens: 4311,
			cached_input_tokens: 300,
			output_tokens: 22,
			total_tokens: 4333,
			uncached_input_tokens: 11,
			cache_creation_input_tokens: 4000,
			cache_read_input_tokens: 300,
			cache_creation_5m_input_tokens: 0,
			cache_creation_1h_input_tokens: 1,
			cost_usd: 0.51,
		});
	});

	it("falls back to result usage when model usage is absent", () => {
		const conversion = claudeStreamToCodexJsonl(
			stream([init(), result({ modelUsage: {} })]),
		);
		expect(conversion.summary.usage).toMatchObject({
			input_tokens: 3,
			cached_input_tokens: 1,
			output_tokens: 1,
			total_tokens: 4,
		});
	});

	it("turns Claude errors into turn.failed and keeps usage", () => {
		const conversion = claudeStreamToCodexJsonl(
			stream([
				init(),
				result({
					is_error: true,
					subtype: "error_max_turns",
					structured_output: undefined,
				}),
			]),
		);
		const last = events(conversion.jsonl).at(-1);
		expect(last).toMatchObject({
			type: "turn.failed",
			error: { message: "claude-error_max_turns" },
		});
		expect(last?.usage).toBeDefined();
		expect(conversion.summary.ok).toBe(false);
	});

	it("reports a missing result and closes unmatched tool calls", () => {
		const conversion = claudeStreamToCodexJsonl(
			`${JSON.stringify(init())}\nnot json\n${JSON.stringify(toolUse("t1", "Bash", { command: "ls" }))}\n`,
		);
		expect(conversion.summary).toMatchObject({
			ok: false,
			error: "claude-result-missing",
			malformed_lines: 1,
			tool_calls: 1,
		});
		expect(events(conversion.jsonl).at(-1)?.type).toBe("turn.failed");
	});

	it("truncates long tool output", () => {
		const conversion = claudeStreamToCodexJsonl(
			stream([
				init(),
				toolUse("t1", "Bash", { command: "cat big" }),
				toolResult("t1", "x".repeat(50)),
				result(),
			]),
			10,
		);
		const item = events(conversion.jsonl).find(
			(event) => event.type === "item.completed",
		)?.item as Record<string, unknown>;
		expect(item.aggregated_output).toBe("x".repeat(10));
	});

	it("produces output that the existing Codex parsers accept", () => {
		const answer = {
			completion_status: "complete",
			gate_blocked: false,
			requirements: [{ id: "R1", status: "verified", summary: "done" }],
			reminder_or_reexplanation_requests: 0,
		};
		const work = claudeStreamToCodexJsonl(
			stream([init(), result({ structured_output: answer })]),
		);
		expect(parseCodexJsonl(work.jsonl).answer).toEqual(answer);

		const child = claudeStreamToCodexJsonl(
			stream([
				init(),
				result({ structured_output: { requirements: answer.requirements } }),
			]),
		);
		const parsed = parseStageJsonl(child.jsonl, "child-a");
		expect(parsed.protocolValid).toBe(true);
		expect(parsed.outputSchemaValid).toBe(true);
		expect(parsed.usage?.total_tokens).toBe(4333);

		const childWithTool = claudeStreamToCodexJsonl(
			stream([
				init(),
				toolUse("t1", "Read", { file_path: "CONTEXT.md" }),
				toolResult("t1", "context"),
				result({ structured_output: { requirements: answer.requirements } }),
			]),
		);
		const forbidden = parseStageJsonl(childWithTool.jsonl, "child-a");
		expect(forbidden.protocolValid).toBe(false);
		expect(forbidden.summary.forbidden_command_events).toBe(1);
	});
});
