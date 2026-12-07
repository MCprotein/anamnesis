import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import YAML from "yaml";
import {
	type CheckpointPolicy,
	PRODUCT_CHECKPOINT_POLICY,
} from "../core/checkpoint_config.js";
import { resolveCheckpointPolicy } from "../core/checkpoint_policy.js";
import type { CheckpointProgress } from "../core/checkpoint_progress.js";
import {
	type CheckpointWaitResult,
	CheckpointWaitStatus,
	pauseCheckpoint,
	waitCheckpoint,
} from "./checkpoint.js";
import {
	CheckpointBatchStatus,
	CheckpointStopDecision,
	type CheckpointStopResult,
	handleCheckpointPostToolBatch,
	handleCheckpointStop,
} from "./checkpoint_hook.js";

const MINUTE_MS = 60_000;
const SESSION_ID = "bench-lead-session";
const SIMULATION_START = "2026-12-01T00:00:00.000Z";

export const CheckpointScenarioId = {
	SteadyProgress: "steady_progress",
	QuietAfterOneHour: "quiet_after_1h",
	SlowGit: "slow_git_partial",
	PausedAfterOneHour: "paused_after_1h",
	LeadAsksQuestion: "lead_asks_question",
	NightWithProgress: "night_with_progress",
	NightQuiet: "night_quiet",
} as const;
export type CheckpointScenarioId =
	(typeof CheckpointScenarioId)[keyof typeof CheckpointScenarioId];

export const CheckpointProgressModel = {
	Steady: "steady",
	QuietAfter: "quiet_after",
	AlwaysPartial: "always_partial",
} as const;
export type CheckpointProgressModel =
	(typeof CheckpointProgressModel)[keyof typeof CheckpointProgressModel];

export const SimEventKind = {
	Injected: "injected",
	StopBlocked: "stop_blocked",
	StopAllowed: "stop_allowed",
	WaitStarted: "wait_started",
	WaitRefused: "wait_refused",
	Woke: "woke",
	WokeSilent: "woke_silent",
	Paused: "paused",
	Quiet: "teammates_quiet",
} as const;
export type SimEventKind = (typeof SimEventKind)[keyof typeof SimEventKind];

export interface CheckpointSimulationModel {
	session_minutes: number;
	interval_minutes: number;
	first_turn_minutes: number;
	wake_turn_minutes: number;
	block_turn_minutes: number;
	batch_every_minutes: number;
	teammate_change_minutes: number;
	event_at_minutes: number;
	night_session_minutes: number;
}

export const DEFAULT_CHECKPOINT_SIMULATION_MODEL: Readonly<CheckpointSimulationModel> =
	Object.freeze({
		session_minutes: 8 * 60,
		night_session_minutes: 12 * 60,
		interval_minutes: 20,
		first_turn_minutes: 30,
		wake_turn_minutes: 3,
		block_turn_minutes: 2,
		batch_every_minutes: 1,
		teammate_change_minutes: 5,
		event_at_minutes: 60,
	});

interface ScenarioSpec {
	id: CheckpointScenarioId;
	label: string;
	progress: CheckpointProgressModel;
	pause_at_event: boolean;
	lead_asks: boolean;
	night?: boolean;
}

const SCENARIOS: readonly ScenarioSpec[] = [
	{
		id: CheckpointScenarioId.SteadyProgress,
		label: "Teammate worktrees change all session",
		progress: CheckpointProgressModel.Steady,
		pause_at_event: false,
		lead_asks: false,
	},
	{
		id: CheckpointScenarioId.QuietAfterOneHour,
		label: "All teammates go quiet after 1 h",
		progress: CheckpointProgressModel.QuietAfter,
		pause_at_event: false,
		lead_asks: false,
	},
	{
		id: CheckpointScenarioId.SlowGit,
		label: "git is slow; every fingerprint is partial",
		progress: CheckpointProgressModel.AlwaysPartial,
		pause_at_event: false,
		lead_asks: false,
	},
	{
		id: CheckpointScenarioId.PausedAfterOneHour,
		label: "`checkpoint pause` at 1 h, teammates still active",
		progress: CheckpointProgressModel.Steady,
		pause_at_event: true,
		lead_asks: false,
	},
	{
		id: CheckpointScenarioId.LeadAsksQuestion,
		label: "Lead ends every turn with a question",
		progress: CheckpointProgressModel.Steady,
		pause_at_event: false,
		lead_asks: true,
	},
	{
		id: CheckpointScenarioId.NightWithProgress,
		label: "Unattended night, teammates keep changing",
		progress: CheckpointProgressModel.Steady,
		pause_at_event: false,
		lead_asks: false,
		night: true,
	},
	{
		id: CheckpointScenarioId.NightQuiet,
		label: "Unattended night, teammates quiet after the first turn",
		progress: CheckpointProgressModel.QuietAfter,
		pause_at_event: false,
		lead_asks: false,
		night: true,
	},
];

function scenarioModel(
	spec: ScenarioSpec,
	model: CheckpointSimulationModel,
): CheckpointSimulationModel {
	if (!spec.night) return model;
	return {
		...model,
		session_minutes: model.night_session_minutes,
		event_at_minutes: model.first_turn_minutes,
	};
}

export interface SimEvent {
	minute: number;
	kind: SimEventKind;
	detail: string;
}

export interface CheckpointScenarioResult {
	id: CheckpointScenarioId;
	label: string;
	session_minutes: number;
	event_at_minutes: number;
	injections: number;
	stop_blocks: number;
	stop_blocks_after_event: number;
	wakes: number;
	wakes_after_event: number;
	lead_activations: number;
	wake_bound: WakeBound;
	within_bound: boolean;
	last_activation_minute: number | null;
	end_state: string;
	events: SimEvent[];
}

export interface CheckpointSimulationResult {
	policy: Pick<
		CheckpointPolicy,
		| "interval"
		| "stop_continue"
		| "wake_timer"
		| "max_unproductive"
		| "max_idle_wakes"
	>;
	model: CheckpointSimulationModel;
	assumptions: string[];
	scenarios: CheckpointScenarioResult[];
}

interface SimContext {
	root: string;
	env: NodeJS.ProcessEnv;
	spec: ScenarioSpec;
	model: CheckpointSimulationModel;
	policy: CheckpointPolicy;
	start_ms: number;
	now_ms: number;
	end_ms: number;
	turn: number;
	paused: boolean;
	quiet_logged: boolean;
	events: SimEvent[];
}

export async function runCheckpointSimulation(
	model: CheckpointSimulationModel = DEFAULT_CHECKPOINT_SIMULATION_MODEL,
): Promise<CheckpointSimulationResult> {
	const scenarios: CheckpointScenarioResult[] = [];
	let policy: CheckpointPolicy | null = null;
	for (const spec of SCENARIOS) {
		const run = await runScenario(spec, scenarioModel(spec, model));
		policy ??= run.policy;
		scenarios.push(run.result);
	}
	const resolved = policy ?? PRODUCT_CHECKPOINT_POLICY;
	return {
		policy: {
			interval: resolved.interval,
			stop_continue: resolved.stop_continue,
			wake_timer: resolved.wake_timer,
			max_unproductive: resolved.max_unproductive,
			max_idle_wakes: resolved.max_idle_wakes,
		},
		model: { ...model },
		assumptions: [
			"The lead follows every checkpoint text: after a held Stop it re-checks, starts `checkpoint wait` in the background if no wait runs yet, and stops. If a wait already runs, it does not start another.",
			"After a wake that says `To wait again`, the lead re-checks, starts the next wait, and stops.",
			"Each wake turn has a new prompt_id, so a held Stop in an earlier turn does not suppress a new one.",
			"Claude Code sets stop_hook_active on the Stop that follows a held Stop, so that Stop is allowed.",
			"Teammate progress is injected as a progress fingerprint; git is not run in the simulation.",
			"The simulation calls the hook handlers directly once per tool batch. The wrapper's file-based due check is not simulated; it uses the same next_probe_at and last_checkpoint_at values, so the counts are the same.",
			`Night scenarios: the user gives one task, then no human input arrives for ${model.night_session_minutes / 60} h. In the quiet night, teammates stop changing when the first lead turn ends.`,
		],
		scenarios,
	};
}

async function runScenario(
	spec: ScenarioSpec,
	model: CheckpointSimulationModel,
): Promise<{ result: CheckpointScenarioResult; policy: CheckpointPolicy }> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-cp-sim-"));
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-cp-home-"));
	try {
		writeSimulationFixture(root, home, model);
		const startMs = Date.parse(SIMULATION_START);
		const env = { ANAMNESIS_HOME: home };
		const policy = resolveCheckpointPolicy(root, env).policy;
		const ctx: SimContext = {
			root,
			env,
			spec,
			model,
			policy,
			start_ms: startMs,
			now_ms: startMs,
			end_ms: startMs + model.session_minutes * MINUTE_MS,
			turn: 0,
			paused: false,
			quiet_logged: false,
			events: [],
		};
		const endState = await driveLead(ctx);
		return { result: summarize(ctx, endState), policy };
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(home, { recursive: true, force: true });
	}
}

function writeSimulationFixture(
	root: string,
	home: string,
	model: CheckpointSimulationModel,
): void {
	fs.writeFileSync(
		path.join(root, "Agentfile"),
		YAML.stringify({
			version: 2,
			project: { name: "checkpoint-benchmark" },
			tools: ["claude-code"],
			fragments: [],
			settings: { work_policy: { reconciliation: { preset: "off" } } },
		}),
	);
	fs.writeFileSync(
		path.join(home, "settings.yaml"),
		YAML.stringify({
			checkpoint: {
				enabled: true,
				interval: `PT${model.interval_minutes}M`,
				stop_continue: true,
				wake_timer: true,
			},
		}),
	);
}

export const SESSION_ENDED_WHILE_WAITING = "session ended while a wait ran";
export const LEAD_STOPPED_WITHOUT_WAIT = "lead stopped; no wait running";

export function waitEndedWithoutOutput(status: string): string {
	return `wait ended without output (${status})`;
}

async function driveLead(ctx: SimContext): Promise<string> {
	let outcome = await runTurn(ctx, ctx.model.first_turn_minutes, false);
	while (outcome) {
		if (ctx.now_ms > ctx.end_ms) return SESSION_ENDED_WHILE_WAITING;
		if (outcome.output === null) {
			log(ctx, SimEventKind.WokeSilent, outcome.status);
			return waitEndedWithoutOutput(outcome.status);
		}
		log(ctx, SimEventKind.Woke, outcome.status);
		outcome = await runTurn(
			ctx,
			ctx.model.wake_turn_minutes,
			outcome.status === CheckpointWaitStatus.Woke,
		);
	}
	return LEAD_STOPPED_WITHOUT_WAIT;
}

async function runTurn(
	ctx: SimContext,
	minutes: number,
	waitFirst: boolean,
): Promise<CheckpointWaitResult | null> {
	ctx.turn += 1;
	work(ctx, minutes);
	if (waitFirst) return startWait(ctx, false);
	if (!holdsStop(stop(ctx, false))) return null;
	work(ctx, ctx.model.block_turn_minutes);
	return startWait(ctx, true);
}

async function startWait(
	ctx: SimContext,
	stopHookActive: boolean,
): Promise<CheckpointWaitResult | null> {
	const startedMs = ctx.now_ms;
	let slept = false;
	const result = await waitCheckpoint({
		project_root: ctx.root,
		session_id: SESSION_ID,
		for_duration: null,
		env: ctx.env,
		clock: () => ctx.now_ms,
		progress: () => progressAt(ctx),
		sleep: async (ms) => {
			slept = true;
			log(ctx, SimEventKind.WaitStarted, `${ms / MINUTE_MS} min`);
			stopAfterWaitStart(ctx, stopHookActive);
			advanceTo(ctx, startedMs + ms);
		},
	});
	if (slept) return result;
	log(ctx, SimEventKind.WaitRefused, result.status);
	stopAfterWaitStart(ctx, stopHookActive);
	return null;
}

function stopAfterWaitStart(ctx: SimContext, stopHookActive: boolean): void {
	if (!holdsStop(stop(ctx, stopHookActive))) return;
	work(ctx, ctx.model.block_turn_minutes);
	stop(ctx, true);
}

function holdsStop(result: CheckpointStopResult): boolean {
	return result.decision === CheckpointStopDecision.Block;
}

function work(ctx: SimContext, minutes: number): void {
	const step = ctx.model.batch_every_minutes;
	for (let elapsed = step; elapsed <= minutes; elapsed += step) {
		advanceTo(ctx, ctx.now_ms + step * MINUTE_MS);
		const result = handleCheckpointPostToolBatch({
			project_root: ctx.root,
			client: "claude-code",
			payload: {
				session_id: SESSION_ID,
				prompt_id: `turn-${ctx.turn}`,
				events: [],
			},
			now: iso(ctx.now_ms),
			env: ctx.env,
		});
		if (result.checkpoint === CheckpointBatchStatus.Injected) {
			log(ctx, SimEventKind.Injected, "PostToolBatch context");
		}
	}
}

function stop(ctx: SimContext, stopHookActive: boolean): CheckpointStopResult {
	const result = handleCheckpointStop({
		project_root: ctx.root,
		client: "claude-code",
		payload: {
			session_id: SESSION_ID,
			prompt_id: `turn-${ctx.turn}`,
			stop_hook_active: stopHookActive,
			ends_with_question: ctx.spec.lead_asks,
		},
		now: iso(ctx.now_ms),
		env: ctx.env,
		progress: () => progressAt(ctx),
	});
	log(
		ctx,
		holdsStop(result) ? SimEventKind.StopBlocked : SimEventKind.StopAllowed,
		result.reason,
	);
	return result;
}

function advanceTo(ctx: SimContext, targetMs: number): void {
	const eventMs = ctx.start_ms + ctx.model.event_at_minutes * MINUTE_MS;
	if (
		ctx.spec.progress === CheckpointProgressModel.QuietAfter &&
		!ctx.quiet_logged &&
		targetMs >= eventMs
	) {
		ctx.quiet_logged = true;
		ctx.events.push({
			minute: ctx.model.event_at_minutes,
			kind: SimEventKind.Quiet,
			detail: "no more teammate changes",
		});
	}
	if (ctx.spec.pause_at_event && !ctx.paused && targetMs >= eventMs) {
		ctx.paused = true;
		ctx.now_ms = Math.max(ctx.now_ms, eventMs);
		const paused = pauseCheckpoint({
			project_root: ctx.root,
			session_id: SESSION_ID,
			env: ctx.env,
			now: iso(ctx.now_ms),
			is_alive: () => true,
			is_wait_process: () => true,
			signal: () => {},
		});
		log(
			ctx,
			SimEventKind.Paused,
			paused.stopped_wait_pid === null
				? "no wait running"
				: "running wait stopped",
		);
	}
	ctx.now_ms = Math.max(ctx.now_ms, targetMs);
}

function progressAt(ctx: SimContext): CheckpointProgress {
	if (ctx.spec.progress === CheckpointProgressModel.AlwaysPartial) {
		return { fingerprint: "partial", partial: true };
	}
	let elapsed = ctx.now_ms - ctx.start_ms;
	if (ctx.spec.progress === CheckpointProgressModel.QuietAfter) {
		elapsed = Math.min(elapsed, ctx.model.event_at_minutes * MINUTE_MS);
	}
	const step = Math.floor(
		elapsed / (ctx.model.teammate_change_minutes * MINUTE_MS),
	);
	return { fingerprint: `teammates-${step}`, partial: false };
}

function log(ctx: SimContext, kind: SimEventKind, detail: string): void {
	ctx.events.push({
		minute: (ctx.now_ms - ctx.start_ms) / MINUTE_MS,
		kind,
		detail,
	});
}

function summarize(
	ctx: SimContext,
	endState: string,
): CheckpointScenarioResult {
	const inSession = ctx.events.filter(
		(event) => event.minute <= ctx.model.session_minutes,
	);
	const count = (kind: SimEventKind): number =>
		inSession.filter((event) => event.kind === kind).length;
	const activationKinds: readonly SimEventKind[] = [
		SimEventKind.Injected,
		SimEventKind.StopBlocked,
		SimEventKind.Woke,
	];
	const activations = inSession.filter((event) =>
		activationKinds.includes(event.kind),
	);
	const afterEvent = (kind: SimEventKind): number =>
		inSession.filter(
			(event) =>
				event.kind === kind && event.minute > ctx.model.event_at_minutes,
		).length;
	const wakes = count(SimEventKind.Woke);
	const wakesAfterEvent = afterEvent(SimEventKind.Woke);
	const bound = wakeBound(ctx.spec, ctx.model, ctx.policy);
	return {
		id: ctx.spec.id,
		label: ctx.spec.label,
		session_minutes: ctx.model.session_minutes,
		event_at_minutes: ctx.model.event_at_minutes,
		injections: count(SimEventKind.Injected),
		stop_blocks: count(SimEventKind.StopBlocked),
		stop_blocks_after_event: afterEvent(SimEventKind.StopBlocked),
		wakes,
		wakes_after_event: wakesAfterEvent,
		lead_activations: activations.length,
		wake_bound: bound,
		within_bound:
			(bound.scope === WakeBoundScope.Session ? wakes : wakesAfterEvent) <=
			bound.limit,
		last_activation_minute: activations.at(-1)?.minute ?? null,
		end_state: endState,
		events: ctx.events,
	};
}

export const WakeBoundScope = {
	Session: "session",
	AfterEvent: "after_event",
} as const;
export type WakeBoundScope =
	(typeof WakeBoundScope)[keyof typeof WakeBoundScope];

export interface WakeBound {
	scope: WakeBoundScope;
	limit: number;
	rule: string;
}

function wakeBound(
	spec: ScenarioSpec,
	model: CheckpointSimulationModel,
	policy: CheckpointPolicy,
): WakeBound {
	const idle = policy.max_idle_wakes;
	if (spec.lead_asks) {
		return {
			scope: WakeBoundScope.Session,
			limit: 0,
			rule: "Stop is never held, so no wait starts",
		};
	}
	if (spec.pause_at_event) {
		return {
			scope: WakeBoundScope.AfterEvent,
			limit: 0,
			rule: "a paused session starts no wait; a running wait ends without output",
		};
	}
	if (spec.progress === CheckpointProgressModel.Steady) {
		return {
			scope: WakeBoundScope.Session,
			limit: Math.floor(model.session_minutes / model.interval_minutes),
			rule: "no idle limit while progress continues; one wake per interval at most",
		};
	}
	if (spec.progress === CheckpointProgressModel.AlwaysPartial) {
		return {
			scope: WakeBoundScope.Session,
			limit: idle,
			rule: `a partial fingerprint counts as idle, so max_idle_wakes (${idle}) wakes`,
		};
	}
	return {
		scope: WakeBoundScope.AfterEvent,
		limit: idle + 1,
		rule: `one wake that sees the last change, then max_idle_wakes (${idle}) idle wakes`,
	};
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}
