import {
	CHECKPOINT_FIELDS,
	type CheckpointConfig,
	type CheckpointField,
	type CheckpointPolicy,
	PRODUCT_CHECKPOINT_POLICY,
} from "./checkpoint_config.js";
import { readUserWorkPolicy } from "./user_work_policy.js";
import { projectWorkPolicyDocument } from "./work_policy_layers.js";

export const CheckpointSource = {
	Product: "product",
	User: "user",
	Project: "project",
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
	for (const layer of lowToHigh) {
		if (!layer.config) continue;
		const config: CheckpointConfig = {
			...layer.config,
			enabled: layer.config.enabled ?? true,
		};
		const defined = Object.fromEntries(
			Object.entries(config).filter(([, value]) => value !== undefined),
		) as Partial<CheckpointPolicy>;
		policy = { ...policy, ...defined };
		for (const field of CHECKPOINT_FIELDS) {
			if (config[field] !== undefined) sources[field] = layer.source;
		}
	}
	return { policy, sources };
}

export function resolveCheckpointPolicy(
	projectRoot: string,
	env: NodeJS.ProcessEnv = process.env,
): ResolvedCheckpointPolicy {
	return mergeCheckpointLayers([
		{ source: CheckpointSource.User, config: readUserWorkPolicy(env)?.checkpoint },
		{
			source: CheckpointSource.Project,
			config: projectWorkPolicyDocument(projectRoot)?.checkpoint,
		},
	]);
}
