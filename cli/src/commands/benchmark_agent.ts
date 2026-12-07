export const BenchmarkAgent = {
	Codex: "codex",
	Claude: "claude",
} as const;

export type BenchmarkAgentId = (typeof BenchmarkAgent)[keyof typeof BenchmarkAgent];

const BENCHMARK_AGENT_IDS: readonly string[] = Object.values(BenchmarkAgent);

export function parseBenchmarkAgent(value: unknown): BenchmarkAgentId {
	if (value === undefined) return BenchmarkAgent.Codex;
	if (typeof value !== "string" || !BENCHMARK_AGENT_IDS.includes(value)) {
		throw new Error(`--agent must be one of: ${BENCHMARK_AGENT_IDS.join(", ")}`);
	}
	return value as BenchmarkAgentId;
}

export function benchmarkAgentLabel(agent: BenchmarkAgentId): string {
	return agent === BenchmarkAgent.Claude ? "Claude Code" : "Codex";
}
