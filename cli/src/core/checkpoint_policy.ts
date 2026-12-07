import {
	CHECKPOINT_FIELDS,
	type CheckpointConfig,
	type CheckpointField,
	type CheckpointPolicy,
	PRODUCT_CHECKPOINT_POLICY,
} from "./checkpoint_config.js";
import { readUserWorkPolicy } from "./user_work_policy.js";
import { projectCheckpointConfig } from "./work_policy_layers.js";

export const CheckpointSource = {
	Product: "product",
	User: "user",
	Project: "project",
	Environment: "environment",
} as const;
export type CheckpointSource =
	(typeof CheckpointSource)[keyof typeof CheckpointSource];

export type CheckpointSources = Record<CheckpointField, CheckpointSource>;

export interface ResolvedCheckpointPolicy {
	policy: CheckpointPolicy;
	sources: CheckpointSources;
}

export interface CheckpointLayer {
	source: CheckpointSource;
	config: CheckpointConfig | undefined;
}

export function mergeCheckpointLayers(
	lowToHigh: readonly CheckpointLayer[],
): ResolvedCheckpointPolicy {
	let policy: CheckpointPolicy = { ...PRODUCT_CHECKPOINT_POLICY };
	const sources = Object.fromEntries(
		CHECKPOINT_FIELDS.map((field) => [field, CheckpointSource.Product]),
	) as CheckpointSources;
	let lastSection: CheckpointSource | null = null;
	for (const layer of lowToHigh) {
		if (!layer.config) continue;
		lastSection = layer.source;
		const config: CheckpointConfig = layer.config;
		const defined = Object.fromEntries(
			Object.entries(config).filter(([, value]) => value !== undefined),
		) as Partial<CheckpointPolicy>;
		policy = { ...policy, ...defined };
		for (const field of CHECKPOINT_FIELDS) {
			if (config[field] !== undefined) sources[field] = layer.source;
		}
	}
	if (lastSection !== null && sources.enabled === CheckpointSource.Product) {
		policy.enabled = true;
		sources.enabled = lastSection;
	}
	const user = lowToHigh.find(
		(layer) => layer.source === CheckpointSource.User,
	)?.config;
	if (user?.enabled === false) {
		policy.enabled = false;
		sources.enabled = CheckpointSource.User;
	}
	if (policy.stop_continue && user?.stop_continue !== true) {
		policy.stop_continue = false;
		sources.stop_continue =
			user?.stop_continue === false
				? CheckpointSource.User
				: CheckpointSource.Product;
	}
	return { policy, sources };
}

export const CHECKPOINT_ENV = "ANAMNESIS_CHECKPOINT";
export const CHECKPOINT_ENV_OFF = "off";

export function checkpointOffByEnv(env: NodeJS.ProcessEnv): boolean {
	return env[CHECKPOINT_ENV]?.trim().toLowerCase() === CHECKPOINT_ENV_OFF;
}

export function resolveCheckpointPolicy(
	projectRoot: string,
	env: NodeJS.ProcessEnv = process.env,
): ResolvedCheckpointPolicy {
	const resolved = mergeCheckpointLayers([
		{
			source: CheckpointSource.User,
			config: readUserWorkPolicy(env)?.checkpoint,
		},
		{
			source: CheckpointSource.Project,
			config: projectCheckpointConfig(projectRoot),
		},
	]);
	if (!checkpointOffByEnv(env)) return resolved;
	return {
		policy: { ...resolved.policy, enabled: false },
		sources: { ...resolved.sources, enabled: CheckpointSource.Environment },
	};
}
