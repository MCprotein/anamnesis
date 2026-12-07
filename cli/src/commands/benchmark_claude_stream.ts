export const CLAUDE_STRUCTURED_OUTPUT_TOOL = "StructuredOutput";
export const CLAUDE_TOOL_COMMAND_PREFIX = "claude-tool:";
export const DEFAULT_CLAUDE_OUTPUT_LIMIT = 64 * 1024;

export interface ClaudeModelUsage {
	input_tokens: number;
	cache_creation_input_tokens: number;
	cache_read_input_tokens: number;
	output_tokens: number;
	cost_usd: number;
}

export interface ClaudeNormalizedUsage {
	input_tokens: number;
	cached_input_tokens: number;
	output_tokens: number;
	total_tokens: number;
	uncached_input_tokens: number;
	cache_creation_input_tokens: number;
	cache_read_input_tokens: number;
	cache_creation_5m_input_tokens: number;
	cache_creation_1h_input_tokens: number;
	cost_usd: number;
	model_usage: Record<string, ClaudeModelUsage>;
}

export interface ClaudeInitSummary {
	model: string;
	tools: string[];
	mcp_servers: number;
	plugins: string[];
	permission_mode: string;
	claude_code_version: string;
	api_key_source: string;
}

export interface ClaudeStreamSummary {
	ok: boolean;
	error?: string;
	stderr_tail?: string;
	init?: ClaudeInitSummary;
	usage?: ClaudeNormalizedUsage;
	models: string[];
	num_turns: number;
	duration_ms: number;
	duration_api_ms: number;
	service_tier: string;
	tool_calls: number;
	structured_output_calls: number;
	permission_denials: number;
	denied_tools: string[];
	system_events: Record<string, number>;
	malformed_lines: number;
}

export interface ClaudeStreamConversion {
	jsonl: string;
	summary: ClaudeStreamSummary;
}

interface PendingTool {
	name: string;
	command: string;
}

export function claudeStreamToCodexJsonl(
	stdout: string,
	outputLimit: number = DEFAULT_CLAUDE_OUTPUT_LIMIT,
): ClaudeStreamConversion {
	const events: Record<string, unknown>[] = [];
	const pending = new Map<string, PendingTool>();
	let nextItem = 0;
	const itemId = (): string => {
		nextItem += 1;
		return `item_${nextItem}`;
	};
	const summary: ClaudeStreamSummary = {
		ok: false,
		models: [],
		num_turns: 0,
		duration_ms: 0,
		duration_api_ms: 0,
		service_tier: "",
		tool_calls: 0,
		structured_output_calls: 0,
		permission_denials: 0,
		denied_tools: [],
		system_events: {},
		malformed_lines: 0,
	};
	let lastText: string | undefined;
	let result: Record<string, unknown> | undefined;
	for (const raw of stdout.split(/\r?\n/u)) {
		const line = raw.trim();
		if (line.length === 0) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			summary.malformed_lines += 1;
			continue;
		}
		if (!isRecord(parsed)) {
			summary.malformed_lines += 1;
			continue;
		}
		if (parsed.type === "system") {
			const subtype = stringValue(parsed.subtype) || "unknown";
			summary.system_events[subtype] = (summary.system_events[subtype] ?? 0) + 1;
		}
		if (parsed.type === "system" && parsed.subtype === "init") {
			summary.init = initSummary(parsed);
			events.push({
				type: "thread.started",
				thread_id: stringValue(parsed.session_id) || "claude-session",
			});
			continue;
		}
		if (parsed.type === "result") {
			result = parsed;
			continue;
		}
		const message = isRecord(parsed.message) ? parsed.message : undefined;
		const content = Array.isArray(message?.content) ? message.content : [];
		if (parsed.type === "assistant") {
			for (const block of content) {
				if (!isRecord(block)) continue;
				if (block.type === "text" && typeof block.text === "string") {
					lastText = block.text;
				}
				if (block.type !== "tool_use" || typeof block.id !== "string") continue;
				const name = stringValue(block.name);
				if (name === CLAUDE_STRUCTURED_OUTPUT_TOOL) {
					summary.structured_output_calls += 1;
					continue;
				}
				pending.set(block.id, { name, command: toolCommand(name, block.input) });
			}
		}
		if (parsed.type === "user") {
			for (const block of content) {
				if (
					!isRecord(block) ||
					block.type !== "tool_result" ||
					typeof block.tool_use_id !== "string"
				) {
					continue;
				}
				const tool = pending.get(block.tool_use_id);
				if (!tool) continue;
				pending.delete(block.tool_use_id);
				summary.tool_calls += 1;
				events.push(
					commandEvent(
						itemId(),
						tool,
						truncate(toolResultText(block.content), outputLimit),
						block.is_error === true,
					),
				);
			}
		}
	}
	for (const tool of pending.values()) {
		summary.tool_calls += 1;
		events.push(commandEvent(itemId(), tool, "", true));
	}
	if (!result) {
		summary.error = "claude-result-missing";
		events.push(failedTurn(summary.error));
		return { jsonl: toJsonl(events), summary };
	}
	const usage = normalizedUsage(result);
	summary.usage = usage;
	summary.models = Object.keys(usage.model_usage).sort();
	summary.num_turns = nonnegative(result.num_turns);
	summary.duration_ms = nonnegative(result.duration_ms);
	summary.duration_api_ms = nonnegative(result.duration_api_ms);
	summary.service_tier = isRecord(result.usage)
		? stringValue(result.usage.service_tier)
		: "";
	const denials = Array.isArray(result.permission_denials)
		? result.permission_denials
		: [];
	summary.permission_denials = denials.length;
	summary.denied_tools = denials.map((denial) =>
		isRecord(denial) ? stringValue(denial.tool_name) : "",
	);
	const structured = result.structured_output;
	const finalText =
		structured !== undefined
			? JSON.stringify(structured)
			: typeof result.result === "string"
				? result.result
				: lastText;
	if (result.is_error === true || result.subtype !== "success") {
		summary.error = `claude-${stringValue(result.subtype) || "error"}${
			typeof result.api_error === "string" ? `:${result.api_error}` : ""
		}`;
		events.push({ ...failedTurn(summary.error), usage });
		return { jsonl: toJsonl(events), summary };
	}
	if (finalText === undefined) {
		summary.error = "claude-final-message-missing";
		events.push({ ...failedTurn(summary.error), usage });
		return { jsonl: toJsonl(events), summary };
	}
	events.push({
		type: "item.completed",
		item: { id: itemId(), type: "agent_message", text: finalText },
	});
	events.push({ type: "turn.completed", usage });
	summary.ok = true;
	return { jsonl: toJsonl(events), summary };
}

export function normalizedUsage(
	result: Record<string, unknown>,
): ClaudeNormalizedUsage {
	const modelUsage: Record<string, ClaudeModelUsage> = {};
	if (isRecord(result.modelUsage)) {
		for (const [model, value] of Object.entries(result.modelUsage)) {
			if (!isRecord(value)) continue;
			modelUsage[model] = {
				input_tokens: nonnegative(value.inputTokens),
				cache_creation_input_tokens: nonnegative(value.cacheCreationInputTokens),
				cache_read_input_tokens: nonnegative(value.cacheReadInputTokens),
				output_tokens: nonnegative(value.outputTokens),
				cost_usd: nonnegativeFloat(value.costUSD),
			};
		}
	}
	const rows = Object.values(modelUsage);
	const fallback = isRecord(result.usage) ? result.usage : {};
	const sum = (pick: (row: ClaudeModelUsage) => number, key: string): number =>
		rows.length > 0
			? rows.reduce((total, row) => total + pick(row), 0)
			: nonnegative(fallback[key]);
	const uncached = sum((row) => row.input_tokens, "input_tokens");
	const cacheCreation = sum(
		(row) => row.cache_creation_input_tokens,
		"cache_creation_input_tokens",
	);
	const cacheRead = sum(
		(row) => row.cache_read_input_tokens,
		"cache_read_input_tokens",
	);
	const output = sum((row) => row.output_tokens, "output_tokens");
	const input = uncached + cacheCreation + cacheRead;
	const split = isRecord(fallback.cache_creation) ? fallback.cache_creation : {};
	return {
		input_tokens: input,
		cached_input_tokens: cacheRead,
		output_tokens: output,
		total_tokens: input + output,
		uncached_input_tokens: uncached,
		cache_creation_input_tokens: cacheCreation,
		cache_read_input_tokens: cacheRead,
		cache_creation_5m_input_tokens: nonnegative(split.ephemeral_5m_input_tokens),
		cache_creation_1h_input_tokens: nonnegative(split.ephemeral_1h_input_tokens),
		cost_usd: nonnegativeFloat(result.total_cost_usd),
		model_usage: modelUsage,
	};
}

function initSummary(event: Record<string, unknown>): ClaudeInitSummary {
	return {
		model: stringValue(event.model),
		tools: Array.isArray(event.tools)
			? event.tools.filter((tool): tool is string => typeof tool === "string")
			: [],
		mcp_servers: Array.isArray(event.mcp_servers) ? event.mcp_servers.length : 0,
		plugins: Array.isArray(event.plugins)
			? event.plugins
					.map((plugin) => (isRecord(plugin) ? stringValue(plugin.name) : ""))
					.filter((name) => name.length > 0)
			: [],
		permission_mode: stringValue(event.permissionMode),
		claude_code_version: stringValue(event.claude_code_version),
		api_key_source: stringValue(event.apiKeySource),
	};
}

function toolCommand(name: string, input: unknown): string {
	if (name === "Bash" && isRecord(input) && typeof input.command === "string") {
		return input.command;
	}
	return `${CLAUDE_TOOL_COMMAND_PREFIX}${name} ${JSON.stringify(input ?? {})}`;
}

function commandEvent(
	id: string,
	tool: PendingTool,
	output: string,
	failed: boolean,
): Record<string, unknown> {
	return {
		type: "item.completed",
		item: {
			id,
			type: "command_execution",
			command: tool.command,
			aggregated_output: output,
			exit_code: tool.name === "Bash" ? (failed ? 1 : 0) : null,
			status: failed ? "failed" : "completed",
		},
	};
}

function toolResultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) =>
			isRecord(part) && typeof part.text === "string" ? part.text : "",
		)
		.join("\n");
}

function failedTurn(message: string): Record<string, unknown> {
	return { type: "turn.failed", error: { message } };
}

function toJsonl(events: Record<string, unknown>[]): string {
	return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

function truncate(value: string, limit: number): string {
	return value.length <= limit ? value : value.slice(0, limit);
}

function stringValue(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function nonnegative(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: 0;
}

function nonnegativeFloat(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
