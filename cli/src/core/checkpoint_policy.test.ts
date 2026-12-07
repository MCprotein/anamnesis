import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import {
	CHECKPOINT_PROMPT_MAX_CHARACTERS,
	PRODUCT_CHECKPOINT_POLICY,
} from "./checkpoint_config.js";
import {
	CheckpointSource,
	mergeCheckpointLayers,
	resolveCheckpointPolicy,
} from "./checkpoint_policy.js";
import {
	parseUserSettings,
	parseUserWorkPolicy,
	readUserWorkPolicy,
	UserWorkPolicyError,
} from "./user_work_policy.js";
import { resolveWorkPolicy } from "./work_policy.js";
import { collectWorkPolicyLayers } from "./work_policy_layers.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-checkpoint-"));
	roots.push(dir);
	return dir;
}

function writeUserPolicy(home: string, content: string): NodeJS.ProcessEnv {
	fs.writeFileSync(path.join(home, "settings.yaml"), content, "utf8");
	return { ANAMNESIS_HOME: home };
}

function writeAgentfile(root: string, settings: Record<string, unknown>): void {
	fs.writeFileSync(
		path.join(root, "Agentfile"),
		YAML.stringify({
			version: 2,
			project: { name: "checkpoint-policy-test" },
			tools: ["claude-code"],
			fragments: [],
			settings,
		}),
	);
}

describe("checkpoint policy", () => {
	it("rejects checkpoint inside an Agentfile work_policy and in a legacy policy.yaml", () => {
		const root = tempDir();
		writeAgentfile(root, { work_policy: { checkpoint: { prompt: "x" } } });
		expect(() =>
			resolveCheckpointPolicy(root, { ANAMNESIS_HOME: tempDir() }),
		).toThrow();
		expect(() =>
			parseUserWorkPolicy("checkpoint:\n  prompt: x\n", "policy.yaml"),
		).toThrow(UserWorkPolicyError);
	});

	it("is off by default and reports product sources", () => {
		const resolved = resolveCheckpointPolicy(tempDir(), {
			ANAMNESIS_HOME: tempDir(),
		});
		expect(resolved.policy).toEqual(PRODUCT_CHECKPOINT_POLICY);
		expect(new Set(Object.values(resolved.sources))).toEqual(
			new Set([CheckpointSource.Product]),
		);
	});

	it("turns on when a layer has a checkpoint section without enabled", () => {
		const env = writeUserPolicy(tempDir(), "checkpoint:\n  prompt: Check now.\n");
		const resolved = resolveCheckpointPolicy(tempDir(), env);
		expect(resolved.policy.enabled).toBe(true);
		expect(resolved.policy.prompt).toBe("Check now.");
		expect(resolved.sources.enabled).toBe(CheckpointSource.User);
		expect(resolved.sources.interval).toBe(CheckpointSource.Product);
	});

	it("merges field by field with project over user over product", () => {
		const env = writeUserPolicy(
			tempDir(),
			"checkpoint:\n  interval: PT30M\n  prompt: User prompt.\n  stop_continue: true\n",
		);
		const root = tempDir();
		writeAgentfile(root, { checkpoint: { enabled: false, interval: "PT10M" } });
		const resolved = resolveCheckpointPolicy(root, env);
		expect(resolved.policy).toMatchObject({
			enabled: false,
			interval: "PT10M",
			prompt: "User prompt.",
			stop_continue: true,
		});
		expect(resolved.sources).toMatchObject({
			enabled: CheckpointSource.Project,
			interval: CheckpointSource.Project,
			prompt: CheckpointSource.User,
			stop_continue: CheckpointSource.User,
			wake_timer: CheckpointSource.Product,
		});
	});

	it("never lets a project layer turn on a checkpoint the user turned off", () => {
		const resolved = mergeCheckpointLayers([
			{ source: CheckpointSource.User, config: { enabled: false } },
			{ source: CheckpointSource.Project, config: { prompt: "Project text." } },
		]);
		expect(resolved.policy.enabled).toBe(false);
		expect(resolved.sources.enabled).toBe(CheckpointSource.User);
		const explicit = mergeCheckpointLayers([
			{ source: CheckpointSource.User, config: { enabled: false } },
			{ source: CheckpointSource.Project, config: { enabled: true } },
		]);
		expect(explicit.policy.enabled).toBe(false);
	});

	it("turns on from a project-only section when no layer sets enabled", () => {
		const resolved = mergeCheckpointLayers([
			{ source: CheckpointSource.User, config: undefined },
			{ source: CheckpointSource.Project, config: { prompt: "Project text." } },
		]);
		expect(resolved.policy.enabled).toBe(true);
		expect(resolved.sources.enabled).toBe(CheckpointSource.Project);
	});

	it("turns on stop_continue only when the user layer sets it", () => {
		const projectOnly = mergeCheckpointLayers([
			{ source: CheckpointSource.User, config: { prompt: "x" } },
			{ source: CheckpointSource.Project, config: { stop_continue: true } },
		]);
		expect(projectOnly.policy.stop_continue).toBe(false);
		expect(projectOnly.sources.stop_continue).toBe(CheckpointSource.Product);
		const userOn = mergeCheckpointLayers([
			{ source: CheckpointSource.User, config: { stop_continue: true } },
			{ source: CheckpointSource.Project, config: { prompt: "x" } },
		]);
		expect(userOn.policy.stop_continue).toBe(true);
		expect(userOn.sources.stop_continue).toBe(CheckpointSource.User);
		const projectOff = mergeCheckpointLayers([
			{ source: CheckpointSource.User, config: { stop_continue: true } },
			{ source: CheckpointSource.Project, config: { stop_continue: false } },
		]);
		expect(projectOff.policy.stop_continue).toBe(false);
		expect(projectOff.sources.stop_continue).toBe(CheckpointSource.Project);
	});

	it("adds no user Work policy layer when settings.yaml has only checkpoint", () => {
		const env = writeUserPolicy(tempDir(), "checkpoint:\n  prompt: Check now.\n");
		expect(readUserWorkPolicy(env)?.has_work_policy).toBe(false);
		expect(collectWorkPolicyLayers(tempDir(), env)).toEqual([]);
	});

	it("keeps an explicit enabled: false in the same layer", () => {
		const resolved = mergeCheckpointLayers([
			{ source: CheckpointSource.User, config: { enabled: false, prompt: "x" } },
		]);
		expect(resolved.policy.enabled).toBe(false);
	});

	it("rejects an empty prompt, a long prompt, a short interval, and unknown keys", () => {
		for (const body of [
			"checkpoint:\n  prompt: '   '\n",
			`checkpoint:\n  prompt: ${"a".repeat(CHECKPOINT_PROMPT_MAX_CHARACTERS + 1)}\n`,
			"checkpoint:\n  interval: PT30S\n",
			"checkpoint:\n  interval: 20m\n",
			"checkpoint:\n  cadence: PT20M\n",
		]) {
			expect(() => parseUserSettings(body, "settings.yaml")).toThrow(
				UserWorkPolicyError,
			);
		}
	});

	it("leaves Work policy hashes and snapshots unchanged", () => {
		const base = "work_policy:\n  review:\n    preset: advisory\n";
		const plain = readUserWorkPolicy(writeUserPolicy(tempDir(), base));
		const withCheckpoint = readUserWorkPolicy(
			writeUserPolicy(tempDir(), `${base}checkpoint:\n  prompt: Check now.\n`),
		);
		expect(withCheckpoint?.config).toEqual(plain?.config);
		expect(withCheckpoint?.content_hash).toBe(plain?.content_hash);

		const root = tempDir();
		writeAgentfile(root, {
			work_policy: { review: { preset: "advisory" } },
			checkpoint: { prompt: "Project prompt." },
		});
		const home = { ANAMNESIS_HOME: tempDir() };
		const layers = collectWorkPolicyLayers(root, home);
		expect(layers[0]?.config).toEqual({ review: { preset: "advisory" } });
		expect(Object.keys(resolveWorkPolicy(layers))).not.toContain("checkpoint");
	});

	it("adds no project layer when the Agentfile settings have only checkpoint", () => {
		const root = tempDir();
		writeAgentfile(root, { checkpoint: { prompt: "Project prompt." } });
		expect(collectWorkPolicyLayers(root, { ANAMNESIS_HOME: tempDir() })).toEqual(
			[],
		);
	});
});

