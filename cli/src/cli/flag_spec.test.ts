import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseArgs } from "./args.js";
import {
	COMMAND_FLAGS,
	commandFlagSpec,
	FlagKind,
	FlagUsageError,
	GLOBAL_FLAGS,
	suggestFlag,
	validateCommandFlags,
} from "./flag_spec.js";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const dispatchDir = path.join(repoRoot, "cli/src/dispatch");

function validate(argv: readonly string[]): void {
	const parsed = parseArgs(["node", "anamnesis", ...argv]);
	validateCommandFlags(
		parsed.command ?? "",
		parsed.flags,
		parsed.positional[0],
	);
}

function failure(argv: readonly string[]): string {
	try {
		validate(argv);
	} catch (error) {
		expect(error).toBeInstanceOf(FlagUsageError);
		return (error as Error).message;
	}
	throw new Error(`expected ${argv.join(" ")} to be rejected`);
}

describe("validateCommandFlags", () => {
	it("rejects an unknown option and suggests the closest known name", () => {
		expect(failure(["apply", "--project", "/tmp/x"])).toBe(
			"unknown option --project for `anamnesis apply`\ndid you mean --project-root?",
		);
		expect(failure(["status", "--no-such-flag"])).toBe(
			"unknown option --no-such-flag for `anamnesis status`",
		);
		expect(failure(["init", "--dryrun"])).toContain("did you mean --dry-run?");
		expect(failure(["work", "status", "-x"])).toBe(
			"unknown option -x for `anamnesis work`",
		);
	});

	it("rejects every known command when it receives an unknown option", () => {
		for (const command of Object.keys(COMMAND_FLAGS)) {
			expect(failure([command, "--zz-unknown"])).toBe(
				`unknown option --zz-unknown for \`anamnesis ${command}\``,
			);
		}
	});

	it("rejects a value option without a value", () => {
		expect(failure(["apply", "--project-root"])).toBe(
			"option --project-root for `anamnesis apply` requires a value",
		);
		expect(failure(["work", "close", "--work", "--json"])).toBe(
			"option --work for `anamnesis work` requires a value",
		);
	});

	it("rejects a boolean option that received a value", () => {
		expect(failure(["apply", "--dry-run=false"])).toBe(
			"option --dry-run for `anamnesis apply` does not take a value (got 'false')",
		);
		expect(failure(["apply", "--dry-run", "extra"])).toContain(
			"does not take a value (got 'extra')",
		);
	});

	it("accepts known options, global options, positionals and a bare --", () => {
		expect(() =>
			validate(["apply", "--project-root", "/tmp/x", "--dry-run", "--verbose"]),
		).not.toThrow();
		expect(() => validate(["work", "status", "--json", "-h"])).not.toThrow();
		expect(() =>
			validate(["context", "query", "a", "b", "--", "c"]),
		).not.toThrow();
		expect(() => validate(["no-such-command", "--anything"])).not.toThrow();
	});

	it("only warns about unknown options on hook subcommands", () => {
		const parsed = parseArgs([
			"node",
			"anamnesis",
			"work",
			"hook-user-prompt",
			"--client",
			"codex",
			"--future-option",
		]);
		expect(
			validateCommandFlags("work", parsed.flags, parsed.positional[0]),
		).toEqual(["ignored unknown option --future-option for `anamnesis work`"]);
		expect(failure(["checkpoint", "hook-stop", "--client"])).toBe(
			"option --client for `anamnesis checkpoint` requires a value",
		);
		expect(failure(["work", "status", "--future-option"])).toBe(
			"unknown option --future-option for `anamnesis work`",
		);
	});
});

describe("suggestFlag", () => {
	it("prefers prefix matches and ignores distant names", () => {
		expect(suggestFlag("project", ["project-root", "json"])).toBe(
			"project-root",
		);
		expect(suggestFlag("jsno", ["project-root", "json"])).toBe("json");
		expect(suggestFlag("completely-different", ["json"])).toBeUndefined();
	});
});

const FLAG_READ =
	/flags(?:\.([a-zA-Z_]+)|\[\s*"([^"]+)"\s*\])|Flag\(\s*(?:args\.)?flags\s*,\s*"([^"]+)"/g;
const DYNAMIC_READ = /flags\[\s*[a-zA-Z_]/;
const UNTRACKED_READ = /\}\s*=\s*(?:args\.)?flags\b|flags\[\s*['\x60]/;

function readNames(source: string): Set<string> {
	const names = new Set<string>();
	for (const match of source.matchAll(FLAG_READ)) {
		const name = match[1] ?? match[2] ?? match[3];
		if (name !== undefined) names.add(name);
	}
	return names;
}

function quotedNames(source: string, pattern: RegExp): Set<string> {
	const names = new Set<string>();
	for (const match of source.matchAll(pattern)) names.add(match[1]!);
	return names;
}

function dispatchSource(file: string): string {
	return fs.readFileSync(path.join(dispatchDir, file), "utf8");
}

const benchmarkSource = dispatchSource("benchmark.ts");
const benchmarkDynamicNames = new Set([
	...quotedNames(benchmarkSource, /pathFlag\("([^"]+)"\)/g),
	...quotedNames(
		benchmarkSource.slice(
			benchmarkSource.indexOf("CHARTS_FROM_CONFLICTING_FLAGS"),
			benchmarkSource.indexOf(
				"];",
				benchmarkSource.indexOf("CHARTS_FROM_CONFLICTING_FLAGS"),
			),
		),
		/"([^"]+)"/g,
	),
]);
const workInputNames = readNames(
	fs.readFileSync(path.join(repoRoot, "cli/src/cli/work_input.ts"), "utf8"),
);

const COMMAND_SOURCES: Readonly<Record<string, readonly string[]>> = {
	apply: ["apply.ts"],
	update: ["apply.ts"],
};
const EXTRA_READS: Readonly<Record<string, ReadonlySet<string>>> = {
	work: workInputNames,
	checkpoint: new Set(["client", "occurred-at"]),
	benchmark: benchmarkDynamicNames,
};
const ACCEPTED_BUT_UNREAD: Readonly<Record<string, ReadonlySet<string>>> = {
	update: new Set(["dry-run"]),
};

function namesReadBy(command: string): Set<string> {
	const files = COMMAND_SOURCES[command] ?? [`${command}.ts`];
	const names = new Set<string>();
	for (const file of files) {
		for (const name of readNames(dispatchSource(file))) names.add(name);
	}
	for (const name of EXTRA_READS[command] ?? []) names.add(name);
	return names;
}

describe("COMMAND_FLAGS completeness", () => {
	it("covers every dispatch module", () => {
		const modules = fs
			.readdirSync(dispatchDir)
			.filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
			.map((file) => file.replace(/\.ts$/, ""));
		const covered = new Set(
			Object.keys(COMMAND_FLAGS).flatMap(
				(command) => COMMAND_SOURCES[command] ?? [`${command}.ts`],
			),
		);
		for (const module of modules) expect(covered).toContain(`${module}.ts`);
	});

	it("only benchmark reads options through a computed name", () => {
		const dynamic = fs
			.readdirSync(dispatchDir)
			.filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
			.filter((file) => DYNAMIC_READ.test(dispatchSource(file)));
		expect(dynamic).toEqual(["benchmark.ts"]);
	});

	it("reads options only in forms that the completeness checks see", () => {
		const sources = [
			...fs
				.readdirSync(dispatchDir)
				.filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
				.map(dispatchSource),
			fs.readFileSync(path.join(repoRoot, "cli/src/cli/work_input.ts"), "utf8"),
		];
		for (const source of sources)
			expect(UNTRACKED_READ.test(source)).toBe(false);
	});

	it("lists every option each command reads", () => {
		for (const command of Object.keys(COMMAND_FLAGS)) {
			const spec = commandFlagSpec(command)!;
			for (const name of namesReadBy(command)) {
				expect(
					spec[name],
					`--${name} is read by \`anamnesis ${command}\``,
				).toBeDefined();
			}
		}
	});

	it("lists no option that the command never reads", () => {
		for (const [command, spec] of Object.entries(COMMAND_FLAGS)) {
			const read = namesReadBy(command);
			const allowed = ACCEPTED_BUT_UNREAD[command] ?? new Set<string>();
			for (const name of Object.keys(spec)) {
				expect(
					read.has(name) || allowed.has(name),
					`--${name} for \`anamnesis ${command}\` is never read`,
				).toBe(true);
			}
		}
	});

	it("marks options read through value helpers as value options", () => {
		for (const command of Object.keys(COMMAND_FLAGS)) {
			const files = COMMAND_SOURCES[command] ?? [`${command}.ts`];
			for (const file of files) {
				for (const name of quotedNames(
					dispatchSource(file),
					/(?:required|optional)[A-Za-z]*Flag\(\s*flags\s*,\s*"([^"]+)"/g,
				)) {
					expect(COMMAND_FLAGS[command]![name], `${command} --${name}`).toBe(
						FlagKind.Value,
					);
				}
			}
		}
	});
});

const COMMANDS = Object.keys(COMMAND_FLAGS).join("|");
const SHELL_CALL = new RegExp(
	`anamnesis\\s+(${COMMANDS})\\b((?:[^\\n\`|;&),]|,(?!\\s))*)`,
	"g",
);
const ARRAY_CALL = new RegExp(`\\[\\s*"(${COMMANDS})"\\s*,([^\\]]*)\\]`, "g");
const SCRIPT_CALL = new RegExp(
	`index\\.js'\\),\\s*'(${COMMANDS})'\\s*,([^\\]]*)\\]`,
	"g",
);
const OPTION = /(?<![\w-])--([a-z][a-z0-9-]*)/g;

const EXECUTABLE_ROOTS = [
	"base",
	"fragments",
	".claude/hooks",
	".codex",
	".anamnesis/codex-native-hooks",
	".anamnesis/codex-hooks",
];
const DOC_ROOTS = [
	"README.md",
	"AGENTS.md",
	"CONTRIBUTING.md",
	"docs",
	".anamnesis/codex-instructions",
	"cli/src/cli/help.ts",
	"cli/src/dispatch",
	"cli/src/commands",
	"cli/src/core",
	"cli/src/report",
];
const DOC_ONLY_OPTIONS: ReadonlySet<string> = new Set([
	"context --resolved",
	"context --review-preset",
	"init --review-preset",
	"init --allow-unsigned-remote-fragments",
	"projects --all",
	"projects --exec-adapters",
	"work --since",
	"work --statusline",
]);

function walk(target: string, out: string[]): void {
	if (!fs.existsSync(target)) return;
	const stat = fs.statSync(target);
	if (stat.isFile()) {
		out.push(target);
		return;
	}
	for (const entry of fs.readdirSync(target)) {
		if (entry === "node_modules" || entry === "benchmark-evidence") continue;
		walk(path.join(target, entry), out);
	}
}

function callerOptions(
	roots: readonly string[],
	patterns: readonly RegExp[],
): Map<string, string> {
	const files: string[] = [];
	for (const root of roots) walk(path.join(repoRoot, root), files);
	const found = new Map<string, string>();
	for (const file of files) {
		if (!/\.(sh|mjs|js|json|toml|md|yaml|py|ts)$/.test(file)) continue;
		if (file.endsWith(".test.ts")) continue;
		const text = fs.readFileSync(file, "utf8");
		for (const pattern of patterns) {
			for (const call of text.matchAll(pattern)) {
				for (const option of call[2]!.matchAll(OPTION)) {
					const key = `${call[1]} --${option[1]}`;
					if (!found.has(key)) found.set(key, path.relative(repoRoot, file));
				}
			}
		}
	}
	return found;
}

function accepted(key: string): boolean {
	const [command, option] = key.split(" --");
	return commandFlagSpec(command!)?.[option!] !== undefined;
}

describe("existing callers", () => {
	it("accepts every option that hooks and adapters pass", () => {
		const options = callerOptions(EXECUTABLE_ROOTS, [SHELL_CALL, ARRAY_CALL]);
		expect(options.has("work --client")).toBe(true);
		expect(options.has("checkpoint --client")).toBe(true);
		expect(options.has("work --project-root")).toBe(true);
		const rejected = [...options].filter(([key]) => !accepted(key));
		expect(rejected).toEqual([]);
	});

	it("accepts every option that repo scripts pass", () => {
		const options = callerOptions(["scripts"], [SHELL_CALL, SCRIPT_CALL]);
		expect(options.has("init --no-context-bootstrap")).toBe(true);
		const rejected = [...options].filter(([key]) => !accepted(key));
		expect(rejected).toEqual([]);
	});

	it("accepts every option that user docs show, apart from design-only notes", () => {
		const options = callerOptions(DOC_ROOTS, [SHELL_CALL]);
		expect(options.size).toBeGreaterThan(20);
		const rejected = [...options]
			.filter(([key]) => !accepted(key))
			.filter(([key]) => !DOC_ONLY_OPTIONS.has(key));
		expect(rejected).toEqual([]);
	});

	it("keeps the design-only list limited to options the CLI does not accept", () => {
		for (const key of DOC_ONLY_OPTIONS) expect(accepted(key)).toBe(false);
	});

	it("keeps global options out of command tables", () => {
		for (const spec of Object.values(COMMAND_FLAGS)) {
			for (const name of Object.keys(GLOBAL_FLAGS)) {
				expect(spec[name]).toBeUndefined();
			}
		}
	});
});
