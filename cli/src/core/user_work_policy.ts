import * as fs from "node:fs";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { userPolicyPath, userSettingsPath } from "./anamnesis_home.js";
import {
	type CheckpointConfig,
	checkpointConfigSchema,
	DEFAULT_CHECKPOINT_PROMPT,
	PRODUCT_CHECKPOINT_POLICY,
} from "./checkpoint_config.js";
import {
	hashWorkPolicyValue,
	type WorkPolicyConfig,
	type WorkPolicyLayer,
	workPolicyConfigSchema,
} from "./work_policy.js";

export const USER_POLICY_SOURCE = "user:policy.yaml";
export const USER_SETTINGS_SOURCE = "user:settings.yaml";

export const UserSettingsOrigin = {
	Settings: "settings.yaml",
	LegacyPolicy: "policy.yaml",
} as const;
export type UserSettingsOrigin =
	(typeof UserSettingsOrigin)[keyof typeof UserSettingsOrigin];

export const userSettingsSchema = z
	.object({
		work_policy: workPolicyConfigSchema.optional(),
		checkpoint: checkpointConfigSchema.optional(),
	})
	.strict();
export type UserSettings = z.infer<typeof userSettingsSchema>;

export const WorkPolicyBundlePreset = {
	Recommended: "recommended",
} as const;
export type WorkPolicyBundlePreset =
	(typeof WorkPolicyBundlePreset)[keyof typeof WorkPolicyBundlePreset];

const WORK_POLICY_BUNDLES: Readonly<
	Record<WorkPolicyBundlePreset, UserSettings>
> = {
	[WorkPolicyBundlePreset.Recommended]: {
		work_policy: {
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
		},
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

export function workPolicyBundle(preset: WorkPolicyBundlePreset): UserSettings {
	return structuredClone(WORK_POLICY_BUNDLES[preset]);
}

export interface UserWorkPolicy {
	path: string;
	origin: UserSettingsOrigin;
	source: string;
	config: WorkPolicyConfig;
	has_work_policy: boolean;
	content_hash: string;
	checkpoint?: CheckpointConfig;
	ignored_legacy_path: string | null;
}

function parseYamlFile(content: string, filePath: string): unknown {
	try {
		return parseYaml(content) ?? {};
	} catch (error) {
		const position = (
			error as { linePos?: Array<{ line: number; col: number }> }
		).linePos?.[0];
		throw new UserWorkPolicyError(
			position
				? `${filePath}: YAML parse error at line ${position.line}, column ${position.col}`
				: `${filePath}: YAML parse error`,
		);
	}
}

function parseWith<T>(
	schema: z.ZodType<T>,
	raw: unknown,
	filePath: string,
	label: string,
): T {
	const parsed = schema.safeParse(raw);
	if (!parsed.success) {
		const issues = parsed.error.issues
			.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
			.join("; ");
		throw new UserWorkPolicyError(`${filePath}: invalid ${label}: ${issues}`);
	}
	return parsed.data;
}

export function parseUserWorkPolicy(
	content: string,
	filePath: string,
): WorkPolicyConfig {
	return parseWith(
		workPolicyConfigSchema,
		parseYamlFile(content, filePath),
		filePath,
		"work policy",
	);
}

export function parseUserSettings(
	content: string,
	filePath: string,
): UserSettings {
	return parseWith(
		userSettingsSchema,
		parseYamlFile(content, filePath),
		filePath,
		"user settings",
	);
}

function readOptional(filePath: string): string | null {
	try {
		return fs.readFileSync(filePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new UserWorkPolicyError(
			`${filePath}: cannot read: ${(error as Error).message}`,
		);
	}
}

export function readUserSettingsFile(
	env: NodeJS.ProcessEnv = process.env,
): { path: string; settings: UserSettings } | null {
	const filePath = userSettingsPath(env);
	const content = readOptional(filePath);
	return content === null
		? null
		: { path: filePath, settings: parseUserSettings(content, filePath) };
}

export function readUserWorkPolicy(
	env: NodeJS.ProcessEnv = process.env,
): UserWorkPolicy | null {
	const legacyPath = userPolicyPath(env);
	const settings = readUserSettingsFile(env);
	if (settings?.settings.work_policy === undefined) {
		const content = readOptional(legacyPath);
		if (content !== null) {
			const config = parseUserWorkPolicy(content, legacyPath);
			const checkpoint = settings?.settings.checkpoint;
			return {
				path: legacyPath,
				origin: UserSettingsOrigin.LegacyPolicy,
				source: USER_POLICY_SOURCE,
				config,
				has_work_policy: true,
				content_hash: hashWorkPolicyValue(config),
				...(checkpoint ? { checkpoint } : {}),
				ignored_legacy_path: null,
			};
		}
	}
	if (!settings) return null;
	const config = settings.settings.work_policy ?? {};
	return {
		path: settings.path,
		origin: UserSettingsOrigin.Settings,
		source: USER_SETTINGS_SOURCE,
		config,
		has_work_policy: settings.settings.work_policy !== undefined,
		content_hash: hashWorkPolicyValue(config),
		...(settings.settings.checkpoint
			? { checkpoint: settings.settings.checkpoint }
			: {}),
		ignored_legacy_path: fs.existsSync(legacyPath) ? legacyPath : null,
	};
}

export function userSettingsNotice(
	policy: UserWorkPolicy | null,
): string | null {
	if (policy?.origin === UserSettingsOrigin.LegacyPolicy) {
		return `${policy.path} is deprecated; run anamnesis migrate settings to move it into settings.yaml`;
	}
	if (policy?.ignored_legacy_path) {
		return `${policy.ignored_legacy_path} is ignored because ${policy.path} exists; move its values into settings.yaml work_policy and delete it`;
	}
	return null;
}

export function userWorkPolicyLayer(policy: UserWorkPolicy): WorkPolicyLayer {
	return {
		kind: "user",
		config: policy.config,
		source_refs: [{ source: policy.source, ref: policy.content_hash }],
	};
}

export function stringifyUserSettings(settings: UserSettings): string {
	return stringifyYaml(userSettingsSchema.parse(settings), {
		indent: 2,
		lineWidth: 100,
	});
}
