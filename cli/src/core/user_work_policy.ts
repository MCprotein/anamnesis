import * as fs from "node:fs";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { userPolicyPath } from "./anamnesis_home.js";
import {
	type CheckpointConfig,
	DEFAULT_CHECKPOINT_PROMPT,
	PRODUCT_CHECKPOINT_POLICY,
} from "./checkpoint_config.js";
import {
	hashWorkPolicyValue,
	type WorkPolicyConfig,
	type WorkPolicyLayer,
} from "./work_policy.js";
import {
	type WorkPolicyDocument,
	workPolicyDocumentSchema,
	workSectionsOf,
} from "./work_policy_document.js";

export const USER_POLICY_SOURCE = "user:policy.yaml";

export const WorkPolicyBundlePreset = {
	Recommended: "recommended",
} as const;
export type WorkPolicyBundlePreset =
	(typeof WorkPolicyBundlePreset)[keyof typeof WorkPolicyBundlePreset];

const WORK_POLICY_BUNDLES: Readonly<
	Record<WorkPolicyBundlePreset, WorkPolicyDocument>
> = {
	[WorkPolicyBundlePreset.Recommended]: {
		reconciliation: {
			preset: "custom",
			triggers: [
				"work_resume",
				"compaction_resume",
				"contract_revision",
				"before_work_close",
			],
		},
		review: { preset: "advisory" },
		delegation: { parallelism: "auto", max_agents: 4 },
		checkpoint: {
			enabled: true,
			interval: PRODUCT_CHECKPOINT_POLICY.interval,
			prompt: DEFAULT_CHECKPOINT_PROMPT,
			stop_continue: false,
		},
	},
};

export class UserWorkPolicyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UserWorkPolicyError";
	}
}

export function parseWorkPolicyBundlePreset(
	value: unknown,
): WorkPolicyBundlePreset {
	const presets = Object.values(WorkPolicyBundlePreset) as string[];
	if (typeof value === "string" && presets.includes(value))
		return value as WorkPolicyBundlePreset;
	throw new UserWorkPolicyError(
		`unknown policy preset: ${String(value)} (expected one of: ${presets.join(", ")})`,
	);
}

export function workPolicyBundle(
	preset: WorkPolicyBundlePreset,
): WorkPolicyDocument {
	return structuredClone(WORK_POLICY_BUNDLES[preset]);
}

export interface UserWorkPolicy {
	path: string;
	config: WorkPolicyConfig;
	has_work_policy: boolean;
	content_hash: string;
	checkpoint?: CheckpointConfig;
}

export function parseUserWorkPolicy(
	content: string,
	filePath: string,
): WorkPolicyConfig {
	return workSectionsOf(parseUserPolicyDocument(content, filePath)) ?? {};
}

export function parseUserPolicyDocument(
	content: string,
	filePath: string,
): WorkPolicyDocument {
	let raw: unknown;
	try {
		raw = parseYaml(content);
	} catch (error) {
		const position = (error as { linePos?: Array<{ line: number; col: number }> })
			.linePos?.[0];
		throw new UserWorkPolicyError(
			position
				? `${filePath}: YAML parse error at line ${position.line}, column ${position.col}`
				: `${filePath}: YAML parse error`,
		);
	}
	const parsed = workPolicyDocumentSchema.safeParse(raw ?? {});
	if (!parsed.success) {
		const issues = parsed.error.issues
			.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
			.join("; ");
		throw new UserWorkPolicyError(`${filePath}: invalid work policy: ${issues}`);
	}
	return parsed.data;
}

export function readUserWorkPolicy(
	env: NodeJS.ProcessEnv = process.env,
): UserWorkPolicy | null {
	const filePath = userPolicyPath(env);
	let content: string;
	try {
		content = fs.readFileSync(filePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new UserWorkPolicyError(
			`${filePath}: cannot read: ${(error as Error).message}`,
		);
	}
	const document = parseUserPolicyDocument(content, filePath);
	const sections = workSectionsOf(document);
	const config = sections ?? {};
	return {
		path: filePath,
		config,
		has_work_policy: sections !== undefined,
		content_hash: hashWorkPolicyValue(config),
		...(document.checkpoint ? { checkpoint: document.checkpoint } : {}),
	};
}

export function userWorkPolicyLayer(policy: UserWorkPolicy): WorkPolicyLayer {
	return {
		kind: "user",
		config: policy.config,
		source_refs: [{ source: USER_POLICY_SOURCE, ref: policy.content_hash }],
	};
}

export function stringifyUserWorkPolicy(config: WorkPolicyDocument): string {
	return stringifyYaml(workPolicyDocumentSchema.parse(config), {
		indent: 2,
		lineWidth: 100,
	});
}
