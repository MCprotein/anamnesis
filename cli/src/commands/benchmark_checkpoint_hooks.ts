import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import YAML from "yaml";
import {
	checkpointSessionKey,
	newCheckpointSessionState,
	writeCheckpointSessionState,
} from "../core/checkpoint_state.js";
import { resolveWorkStateRoot } from "../core/work_storage.js";

const MINUTE_MS = 60_000;
const HOOK_DIR = path.join("base", "adapters", "claude-code", "hooks");

export const CheckpointHookCaseId = {
	NodeFloor: "node_floor",
	BriefingFastPath: "work_briefing_fast_path",
	BriefingCli: "work_briefing_cli",
	BatchNoCheckpoint: "batch_no_checkpoint",
	BatchNotDue: "batch_enabled_not_due",
	BatchDue: "batch_due_injects",
	StopNoCheckpoint: "stop_no_checkpoint",
	StopContinueOff: "stop_continue_off",
	StopQuestion: "stop_last_paragraph_question",
	StopBlocks: "stop_blocks",
} as const;
export type CheckpointHookCaseId =
	(typeof CheckpointHookCaseId)[keyof typeof CheckpointHookCaseId];

export const HookOutputExpectation = {
	Any: "any",
	Empty: "empty",
	Injected: "injected",
	Block: "block",
} as const;
export type HookOutputExpectation =
	(typeof HookOutputExpectation)[keyof typeof HookOutputExpectation];

export const HookRole = {
	Reference: "reference",
	Checkpoint: "checkpoint",
} as const;
export type HookRole = (typeof HookRole)[keyof typeof HookRole];

export interface HookCostCase {
	id: CheckpointHookCaseId;
	label: string;
	role: HookRole;
	hook: string;
	expected_cli_launches_per_run: number;
	expected_output: HookOutputExpectation;
	runs: number;
	cli_launches: number;
	output_mismatches: number;
	ok: boolean;
	p50_ms: number;
	p95_ms: number;
	mean_ms: number;
	min_ms: number;
	max_ms: number;
	round_p50_ms: number[];
	round_p50_spread_ms: number;
}

export interface HookCostResult {
	runs: number;
	rounds: number;
	warmup_runs: number;
	cases: HookCostCase[];
}

export interface HookCostOptions {
	library_root: string;
	cli_entry: string;
	runs: number;
	rounds: number;
}

interface Fixture {
	work_on: string;
	work_off: string;
	home_off: string;
	home_on: string;
	home_on_no_stop: string;
	env_base: NodeJS.ProcessEnv;
	launch_log: string;
}

interface CaseSpec {
	id: CheckpointHookCaseId;
	label: string;
	role: HookRole;
	hook: string | null;
	project: (fixture: Fixture) => string;
	home: (fixture: Fixture) => string;
	launches: number;
	output: HookOutputExpectation;
	payload: (run: number, project: string) => Record<string, unknown>;
	before?: (fixture: Fixture, run: number) => void;
}

const BATCH_HOOK = "work-post-tool-batch.mjs";
const STOP_HOOK = "work-checkpoint-stop.mjs";
const BRIEFING_HOOK = "work-briefing.sh";
const NOT_DUE_SESSION = "bench-not-due";
const DUE_SESSION = "bench-due";

function batchPayload(
	sessionId: string,
): (run: number, project: string) => Record<string, unknown> {
	return (run, project) => ({
		session_id: sessionId,
		prompt_id: `prompt-${run}`,
		cwd: project,
		tool_calls: [{ tool_name: "Bash", tool_use_id: `tool-${run}` }],
	});
}

function stopPayload(
	sessionPrefix: string,
	message: string,
): (run: number, project: string) => Record<string, unknown> {
	return (run, project) => ({
		session_id: `${sessionPrefix}-${run}`,
		prompt_id: `prompt-${run}`,
		cwd: project,
		stop_hook_active: false,
		last_assistant_message: message,
	});
}

const CASES: readonly CaseSpec[] = [
	{
		id: CheckpointHookCaseId.NodeFloor,
		label: "Empty Node process (floor)",
		role: HookRole.Reference,
		hook: null,
		project: (f) => f.work_off,
		home: (f) => f.home_off,
		launches: 0,
		output: HookOutputExpectation.Empty,
		payload: () => ({}),
	},
	{
		id: CheckpointHookCaseId.BriefingFastPath,
		label: "Work briefing, Work off (fast path)",
		role: HookRole.Reference,
		hook: BRIEFING_HOOK,
		project: (f) => f.work_off,
		home: (f) => f.home_off,
		launches: 0,
		output: HookOutputExpectation.Empty,
		payload: (run, project) => ({
			session_id: `briefing-${run}`,
			prompt_id: `prompt-${run}`,
			cwd: project,
			prompt: "benchmark prompt",
		}),
	},
	{
		id: CheckpointHookCaseId.BriefingCli,
		label: "Work briefing, Work on (CLI launched)",
		role: HookRole.Reference,
		hook: BRIEFING_HOOK,
		project: (f) => f.work_on,
		home: (f) => f.home_off,
		launches: 1,
		output: HookOutputExpectation.Any,
		payload: (run, project) => ({
			session_id: `briefing-${run}`,
			prompt_id: `prompt-${run}`,
			cwd: project,
			prompt: "benchmark prompt",
		}),
	},
	{
		id: CheckpointHookCaseId.BatchNoCheckpoint,
		label: "PostToolBatch, no checkpoint setting",
		role: HookRole.Checkpoint,
		hook: BATCH_HOOK,
		project: (f) => f.work_off,
		home: (f) => f.home_off,
		launches: 0,
		output: HookOutputExpectation.Empty,
		payload: batchPayload("bench-off"),
	},
	{
		id: CheckpointHookCaseId.BatchNotDue,
		label: "PostToolBatch, on, before the interval",
		role: HookRole.Checkpoint,
		hook: BATCH_HOOK,
		project: (f) => f.work_off,
		home: (f) => f.home_on,
		launches: 0,
		output: HookOutputExpectation.Empty,
		payload: batchPayload(NOT_DUE_SESSION),
		before: (f, run) => {
			if (run === 0) writeNotDueState(f.work_off);
		},
	},
	{
		id: CheckpointHookCaseId.BatchDue,
		label: "PostToolBatch, interval passed (injects)",
		role: HookRole.Checkpoint,
		hook: BATCH_HOOK,
		project: (f) => f.work_off,
		home: (f) => f.home_on,
		launches: 1,
		output: HookOutputExpectation.Injected,
		payload: batchPayload(DUE_SESSION),
		before: (f) => writeDueState(f.work_off),
	},
	{
		id: CheckpointHookCaseId.StopNoCheckpoint,
		label: "Stop, no checkpoint setting",
		role: HookRole.Checkpoint,
		hook: STOP_HOOK,
		project: (f) => f.work_off,
		home: (f) => f.home_off,
		launches: 0,
		output: HookOutputExpectation.Empty,
		payload: stopPayload("stop-none", "Done."),
	},
	{
		id: CheckpointHookCaseId.StopContinueOff,
		label: "Stop, checkpoint on, stop_continue false",
		role: HookRole.Checkpoint,
		hook: STOP_HOOK,
		project: (f) => f.work_off,
		home: (f) => f.home_on_no_stop,
		launches: 0,
		output: HookOutputExpectation.Empty,
		payload: stopPayload("stop-off", "Done."),
	},
	{
		id: CheckpointHookCaseId.StopQuestion,
		label: "Stop, on, last paragraph asks a question",
		role: HookRole.Checkpoint,
		hook: STOP_HOOK,
		project: (f) => f.work_off,
		home: (f) => f.home_on,
		launches: 0,
		output: HookOutputExpectation.Empty,
		payload: stopPayload("stop-ask", "Done.\n\nShould I continue?"),
	},
	{
		id: CheckpointHookCaseId.StopBlocks,
		label: "Stop, on, held once (blocks)",
		role: HookRole.Checkpoint,
		hook: STOP_HOOK,
		project: (f) => f.work_off,
		home: (f) => f.home_on,
		launches: 1,
		output: HookOutputExpectation.Block,
		payload: stopPayload("stop-block", "Done."),
	},
];

export function measureCheckpointHookCost(
	options: HookCostOptions,
): HookCostResult {
	if (!fs.existsSync(options.cli_entry)) {
		throw new Error(
			`CLI entry not found: ${options.cli_entry}. Run \`npm run build\` first.`,
		);
	}
	const rounds: CaseSamples[][] = [];
	for (let roundIndex = 0; roundIndex < options.rounds; roundIndex += 1) {
		const scratch = fs.mkdtempSync(
			path.join(os.tmpdir(), "anamnesis-cp-hooks-"),
		);
		try {
			const fixture = createFixture(scratch, options.cli_entry);
			rounds.push(
				CASES.map((spec) =>
					measureCase(spec, fixture, options.library_root, options.runs),
				),
			);
		} finally {
			fs.rmSync(scratch, { recursive: true, force: true });
		}
	}
	return {
		runs: options.runs,
		rounds: options.rounds,
		warmup_runs: 1,
		cases: CASES.map((spec, index) =>
			summarizeCase(
				spec,
				rounds.map((roundSamples) => roundSamples[index] as CaseSamples),
			),
		),
	};
}

interface CaseSamples {
	samples: number[];
	launches: number;
	mismatches: number;
}

function summarizeCase(spec: CaseSpec, rounds: CaseSamples[]): HookCostCase {
	const sorted = rounds.flatMap((item) => item.samples).sort((a, b) => a - b);
	const roundP50 = rounds.map((item) =>
		round(
			percentile(
				[...item.samples].sort((a, b) => a - b),
				0.5,
			),
		),
	);
	const mismatches = rounds.reduce((sum, item) => sum + item.mismatches, 0);
	return {
		id: spec.id,
		label: spec.label,
		role: spec.role,
		hook: spec.hook ?? 'node -e ""',
		expected_cli_launches_per_run: spec.launches,
		expected_output: spec.output,
		runs: sorted.length,
		cli_launches: rounds.reduce((sum, item) => sum + item.launches, 0),
		output_mismatches: mismatches,
		ok: mismatches === 0,
		p50_ms: round(percentile(sorted, 0.5)),
		p95_ms: round(percentile(sorted, 0.95)),
		mean_ms: round(
			sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
		),
		min_ms: round(sorted[0] ?? 0),
		max_ms: round(sorted.at(-1) ?? 0),
		round_p50_ms: roundP50,
		round_p50_spread_ms: round(Math.max(...roundP50) - Math.min(...roundP50)),
	};
}

function measureCase(
	spec: CaseSpec,
	fixture: Fixture,
	libraryRoot: string,
	runs: number,
): CaseSamples {
	const project = spec.project(fixture);
	const env = {
		...fixture.env_base,
		ANAMNESIS_HOME: spec.home(fixture),
	};
	const samples: number[] = [];
	let launches = 0;
	let mismatches = 0;
	for (let run = -1; run < runs; run += 1) {
		const index = run + 1;
		spec.before?.(fixture, index);
		const before = launchCount(fixture.launch_log);
		const started = process.hrtime.bigint();
		const result = runHook(spec, libraryRoot, project, env, index);
		const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
		if (run < 0) continue;
		samples.push(elapsed);
		const launched = launchCount(fixture.launch_log) - before;
		launches += launched;
		if (
			result.status !== 0 ||
			launched !== spec.launches ||
			!outputMatches(spec.output, result.stdout)
		) {
			mismatches += 1;
		}
	}
	return { samples, launches, mismatches };
}

function runHook(
	spec: CaseSpec,
	libraryRoot: string,
	project: string,
	env: NodeJS.ProcessEnv,
	run: number,
): { status: number | null; stdout: string } {
	const input = `${JSON.stringify(spec.payload(run, project))}\n`;
	const hookPath = spec.hook
		? path.join(libraryRoot, HOOK_DIR, spec.hook)
		: null;
	const [command, args] =
		hookPath === null
			? [process.execPath, ["-e", ""]]
			: hookPath.endsWith(".sh")
				? ["/bin/sh", [hookPath]]
				: [process.execPath, [hookPath]];
	const result = spawnSync(command, args, {
		cwd: project,
		env,
		input,
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
		timeout: 60_000,
	});
	return { status: result.status, stdout: result.stdout ?? "" };
}

function outputMatches(
	expected: HookOutputExpectation,
	stdout: string,
): boolean {
	const text = stdout.trim();
	if (expected === HookOutputExpectation.Any) return true;
	if (expected === HookOutputExpectation.Empty) return text === "";
	if (expected === HookOutputExpectation.Injected) {
		return text.includes("anamnesis checkpoint (every");
	}
	try {
		return (JSON.parse(text) as { decision?: unknown }).decision === "block";
	} catch {
		return false;
	}
}

function createFixture(scratch: string, cliEntry: string): Fixture {
	const bin = path.join(scratch, "bin");
	fs.mkdirSync(bin);
	const launchLog = path.join(scratch, "launches.log");
	fs.writeFileSync(launchLog, "");
	const shim = path.join(bin, "anamnesis");
	fs.writeFileSync(
		shim,
		[
			"#!/bin/sh",
			`printf 'x\\n' >> ${shellQuote(launchLog)}`,
			`exec ${shellQuote(process.execPath)} ${shellQuote(cliEntry)} "$@"`,
			"",
		].join("\n"),
	);
	fs.chmodSync(shim, 0o755);
	const homeOff = path.join(scratch, "home-off");
	fs.mkdirSync(homeOff);
	const homeOn = checkpointHome(scratch, "home-on", true);
	const homeOnNoStop = checkpointHome(scratch, "home-on-no-stop", false);
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key.startsWith("ANAMNESIS_") || key.endsWith("_PROJECT_DIR")) {
			delete env[key];
		}
	}
	env.PATH = [bin, process.env.PATH ?? ""].join(path.delimiter);
	env.NO_COLOR = "1";
	return {
		work_off: gitProject(scratch, "project-work-off", {
			work_policy: { reconciliation: { preset: "off" } },
		}),
		work_on: gitProject(scratch, "project-work-on", {
			work_policy: { reconciliation: { preset: "adaptive" } },
		}),
		home_off: homeOff,
		home_on: homeOn,
		home_on_no_stop: homeOnNoStop,
		env_base: env,
		launch_log: launchLog,
	};
}

function checkpointHome(
	scratch: string,
	name: string,
	stopContinue: boolean,
): string {
	const home = path.join(scratch, name);
	fs.mkdirSync(home);
	fs.writeFileSync(
		path.join(home, "settings.yaml"),
		YAML.stringify({
			checkpoint: {
				enabled: true,
				interval: "PT20M",
				stop_continue: stopContinue,
				wake_timer: true,
			},
		}),
	);
	return home;
}

function gitProject(
	scratch: string,
	name: string,
	settings: Record<string, unknown>,
): string {
	const root = path.join(scratch, name);
	fs.mkdirSync(root);
	fs.writeFileSync(
		path.join(root, "Agentfile"),
		YAML.stringify({
			version: 2,
			project: { name: "checkpoint-benchmark" },
			tools: ["claude-code"],
			fragments: [],
			settings,
		}),
	);
	git(root, ["init", "-q"]);
	git(root, ["add", "Agentfile"]);
	git(root, [
		"-c",
		"user.name=bench",
		"-c",
		"user.email=bench@example.invalid",
		"commit",
		"-q",
		"-m",
		"fixture",
	]);
	return fs.realpathSync(root);
}

function git(root: string, args: readonly string[]): void {
	const result = spawnSync("git", ["-C", root, ...args], {
		stdio: ["ignore", "ignore", "pipe"],
		encoding: "utf8",
	});
	if (result.status !== 0) {
		throw new Error(
			`git ${args[0]} failed in the hook fixture: ${result.stderr}`,
		);
	}
}

function writeNotDueState(project: string): void {
	const now = new Date();
	const state = newCheckpointSessionState(now.toISOString());
	writeSession(project, NOT_DUE_SESSION, {
		...state,
		last_checkpoint_at: now.toISOString(),
		next_probe_at: new Date(now.getTime() + 20 * MINUTE_MS).toISOString(),
	});
}

function writeDueState(project: string): void {
	const now = Date.now();
	const past = new Date(now - 21 * MINUTE_MS).toISOString();
	writeSession(project, DUE_SESSION, {
		...newCheckpointSessionState(past),
		next_probe_at: new Date(now - MINUTE_MS).toISOString(),
	});
}

function writeSession(
	project: string,
	sessionId: string,
	state: ReturnType<typeof newCheckpointSessionState>,
): void {
	writeCheckpointSessionState(
		resolveWorkStateRoot(project).state_root,
		checkpointSessionKey("claude", sessionId),
		{ ...state, session_id: sessionId },
	);
}

function launchCount(log: string): number {
	return fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length;
}

export function percentile(
	sorted: readonly number[],
	quantile: number,
): number {
	if (sorted.length === 0) return 0;
	const position = (sorted.length - 1) * quantile;
	const lower = Math.floor(position);
	const upper = Math.ceil(position);
	const weight = position - lower;
	return (sorted[lower] ?? 0) * (1 - weight) + (sorted[upper] ?? 0) * weight;
}

function round(value: number): number {
	return Math.round(value * 10) / 10;
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}
