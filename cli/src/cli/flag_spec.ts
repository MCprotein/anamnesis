import type { ParsedArgs } from "./args.js";

export const FlagKind = {
	Boolean: "boolean",
	Value: "value",
} as const;
export type FlagKind = (typeof FlagKind)[keyof typeof FlagKind];

export type CommandFlagSpec = Readonly<Record<string, FlagKind>>;

const B = FlagKind.Boolean;
const V = FlagKind.Value;

export const GLOBAL_FLAGS: CommandFlagSpec = {
	help: B,
	h: B,
	version: B,
	v: B,
	verbose: B,
};

const LIBRARY_PROJECT: CommandFlagSpec = {
	library: V,
	"project-root": V,
};

const WORK_EVENT_FLAGS: CommandFlagSpec = {
	"captured-at": V,
	client: V,
	"content-type": V,
	"event-id": V,
	fidelity: V,
	"occurred-at": V,
	"source-event-id": V,
	"source-file": V,
	"source-stdin": B,
	"state-root": V,
};

export const COMMAND_FLAGS: Readonly<Record<string, CommandFlagSpec>> = {
	init: {
		...LIBRARY_PROJECT,
		"agents-md-path": V,
		"allow-exec-adapters": B,
		"claude-md-path": V,
		"dry-run": B,
		"enhance-docs": B,
		monorepo: B,
		"no-bootstrap": B,
		"no-context-bootstrap": B,
		"project-name": V,
		"project-policy": B,
		"scaffold-docs": B,
		tools: V,
	},
	apply: {
		...LIBRARY_PROJECT,
		"allow-exec-adapters": B,
		apply: B,
		"bump-pinned": B,
		"dry-run": B,
	},
	update: {
		...LIBRARY_PROJECT,
		"allow-exec-adapters": B,
		apply: B,
		"bump-pinned": B,
		"dry-run": B,
	},
	upgrade: {
		...LIBRARY_PROJECT,
		apply: B,
		choice: V,
		json: B,
		registry: V,
		"registry-file": V,
	},
	projects: {
		...LIBRARY_PROJECT,
		"allow-exec-adapters": B,
		apply: B,
		json: B,
		"registry-file": V,
	},
	status: { ...LIBRARY_PROJECT, json: B },
	doctor: { ...LIBRARY_PROJECT, append: B, output: V },
	dogfood: { ...LIBRARY_PROJECT, append: B, output: V },
	release: { ...LIBRARY_PROJECT, append: B, json: B },
	hooks: {
		"project-root": V,
		append: B,
		apply: B,
		"dry-run": B,
		json: B,
		output: V,
		source: V,
	},
	work: {
		...WORK_EVENT_FLAGS,
		action: V,
		"activity-id": V,
		"client-session-ref": V,
		"delivery-token": V,
		draft: V,
		"expected-contract-hash": V,
		"expected-contract-revision": V,
		"expected-head": V,
		gate: V,
		inputs: V,
		json: B,
		now: V,
		"project-root": V,
		reason: V,
		session: V,
		stage: V,
		work: V,
	},
	monitor: { "project-root": V, once: B, "codex-hooks": B, "codex-usage": B, "no-claude-usage": B },
	autopilot: {
		ready: V,
		approval: V,
		waiting: V,
		"external-approval": V,
		"external-waiting": V,
		work: V,
		terminal: V,
		for: V,
		"project-root": V,
		session: V,
	},
	checkpoint: {
		work: V,
		terminal: V,
		client: V,
		for: V,
		json: B,
		"occurred-at": V,
		"project-root": V,
		session: V,
		"state-root": V,
		transcript: V,
	},
	context: {
		"project-root": V,
		apply: B,
		catalog: V,
		"dry-run": B,
		force: B,
		index: V,
		json: B,
		kind: V,
		limit: V,
		output: V,
		preset: V,
		scope: V,
		write: B,
	},
	handoff: {
		"project-root": V,
		apply: B,
		archive: V,
		json: B,
		output: V,
		reason: V,
		summary: V,
		"superseded-by": V,
		write: B,
	},
	gc: {
		"project-root": V,
		apply: B,
		"dry-run": B,
		json: B,
		"max-cold-handoff-age-days": V,
		"max-current-age-days": V,
		"max-current-harnesses": V,
		"max-handoff-bytes": V,
		"max-reusable-harnesses": V,
		"max-total-bytes": V,
		"max-warm-handoff-archives": V,
	},
	benchmark: {
		...LIBRARY_PROJECT,
		after: V,
		agent: V,
		append: B,
		attempts: V,
		baseline: V,
		"charts-from": V,
		compact: V,
		"compact-window": V,
		cwd: V,
		effort: V,
		"fingerprint-files": V,
		"fingerprint-runs": V,
		"fingerprint-worktrees": V,
		full: V,
		input: V,
		json: B,
		keywords: V,
		"max-tokens": V,
		model: V,
		output: V,
		"output-schema": V,
		protocol: V,
		"raw-stream-file": V,
		requirements: V,
		rounds: V,
		rules: V,
		runs: V,
		scenarios: V,
		source: V,
		strict: B,
		"summary-file": V,
		template: B,
		"timeout-ms": V,
		tools: V,
		validate: B,
		write: B,
	},
	migrate: {
		"project-root": V,
		all: B,
		apply: B,
		"dry-run": B,
		json: B,
		to: V,
	},
	promote: {
		...LIBRARY_PROJECT,
		as: V,
		description: V,
		name: V,
		region: V,
		type: V,
	},
	ontology: {
		"project-root": V,
		"dry-run": B,
		fragment: V,
		scope: V,
	},
};

export class FlagUsageError extends Error {}

function spell(name: string): string {
	return name.length === 1 ? `-${name}` : `--${name}`;
}

function editDistance(a: string, b: string): number {
	const row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		let diagonal = row[0]!;
		row[0] = i;
		for (let j = 1; j <= b.length; j++) {
			const above = row[j]!;
			row[j] = Math.min(
				above + 1,
				row[j - 1]! + 1,
				diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
			diagonal = above;
		}
	}
	return row[b.length]!;
}

export function suggestFlag(
	name: string,
	known: readonly string[],
): string | undefined {
	if (name.length < 2) return undefined;
	const prefixed = known.filter(
		(candidate) => candidate.startsWith(name) || name.startsWith(candidate),
	);
	const pool = prefixed.length > 0 ? prefixed : known;
	let best: string | undefined;
	let bestScore = Number.POSITIVE_INFINITY;
	for (const candidate of pool) {
		if (candidate.length < 2) continue;
		const score = editDistance(name, candidate);
		if (score < bestScore) {
			best = candidate;
			bestScore = score;
		}
	}
	if (best === undefined) return undefined;
	return prefixed.length > 0 || bestScore <= 2 ? best : undefined;
}

export function commandFlagSpec(command: string): CommandFlagSpec | undefined {
	const spec = COMMAND_FLAGS[command];
	return spec === undefined ? undefined : { ...GLOBAL_FLAGS, ...spec };
}

export function isHookSubcommand(subcommand: string | undefined): boolean {
	return subcommand?.startsWith("hook-") === true;
}

export function validateCommandFlags(
	command: string,
	flags: ParsedArgs["flags"],
	subcommand?: string,
): string[] {
	const spec = commandFlagSpec(command);
	if (spec === undefined) return [];
	const label = `\`anamnesis ${command}\``;
	const warnings: string[] = [];
	for (const [name, value] of Object.entries(flags)) {
		// comment: a bare `--` is parsed as the empty flag name; keep its old pass-through behavior.
		if (name === "") continue;
		const kind = spec[name];
		if (kind === undefined && isHookSubcommand(subcommand)) {
			// comment: an installed hook can be newer than the CLI on PATH; a hook failure is silent, so ignore unknown options there.
			warnings.push(`ignored unknown option ${spell(name)} for ${label}`);
			continue;
		}
		if (kind === undefined) {
			const suggestion = suggestFlag(name, Object.keys(spec));
			throw new FlagUsageError(
				`unknown option ${spell(name)} for ${label}` +
					(suggestion === undefined
						? ""
						: `\ndid you mean ${spell(suggestion)}?`),
			);
		}
		if (kind === FlagKind.Value && typeof value !== "string") {
			throw new FlagUsageError(
				`option ${spell(name)} for ${label} requires a value`,
			);
		}
		if (kind === FlagKind.Boolean && typeof value === "string") {
			throw new FlagUsageError(
				`option ${spell(name)} for ${label} does not take a value (got '${value}')`,
			);
		}
	}
	return warnings;
}
