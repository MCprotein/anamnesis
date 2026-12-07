import * as fs from "node:fs";
import * as path from "node:path";
import {
	anamnesisHome,
	userPolicyPath,
	userSettingsPath,
} from "../core/anamnesis_home.js";
import {
	parseUserSettings,
	stringifyUserSettings,
	type UserSettings,
	UserWorkPolicyError,
	type WorkPolicyBundlePreset,
	workPolicyBundle,
} from "../core/user_work_policy.js";
import { hashWorkPolicyValue } from "../core/work_policy.js";

export const PolicyScope = {
	User: "user",
} as const;
export type PolicyScope = (typeof PolicyScope)[keyof typeof PolicyScope];

export function parsePolicyScope(value: unknown): PolicyScope {
	const scopes = Object.values(PolicyScope) as string[];
	if (typeof value === "string" && scopes.includes(value))
		return value as PolicyScope;
	throw new UserWorkPolicyError(
		`unsupported policy scope: ${String(value ?? "(none)")} (expected: ${scopes.join(", ")})`,
	);
}

export const PolicyWriteStatus = {
	Created: "created",
	Updated: "updated",
	Unchanged: "unchanged",
	Blocked: "blocked",
} as const;
export type PolicyWriteStatus =
	(typeof PolicyWriteStatus)[keyof typeof PolicyWriteStatus];

export interface ConfigurePolicyOptions {
	scope: PolicyScope;
	preset: WorkPolicyBundlePreset;
	dryRun: boolean;
	force: boolean;
	env?: NodeJS.ProcessEnv;
	now?: Date;
}

export interface ConfigurePolicyResult {
	scope: PolicyScope;
	preset: WorkPolicyBundlePreset;
	path: string;
	status: PolicyWriteStatus;
	written: boolean;
	backupPath: string | null;
	content: string;
	reason?: string;
}

export function configurePolicy(
	opts: ConfigurePolicyOptions,
): ConfigurePolicyResult {
	const filePath = userSettingsPath(opts.env);
	const bundle = workPolicyBundle(opts.preset);
	const current = currentSettings(filePath);
	const config: UserSettings = { ...(current ?? {}), ...bundle };
	const content = stringifyUserSettings(config);
	const base = {
		scope: opts.scope,
		preset: opts.preset,
		path: filePath,
		content,
		backupPath: null,
	};
	if (fs.existsSync(userPolicyPath(opts.env)) && !opts.force) {
		return {
			...base,
			status: PolicyWriteStatus.Blocked,
			written: false,
			reason:
				"policy.yaml is deprecated; run anamnesis migrate settings first, or re-run with --force",
		};
	}
	const status = plannedStatus(filePath, current, bundle, opts.force);
	if (status === PolicyWriteStatus.Blocked) {
		return {
			...base,
			status,
			written: false,
			reason:
				"settings.yaml has different work_policy or checkpoint values; re-run with --force to replace them",
		};
	}
	const shouldWrite = !opts.dryRun && status !== PolicyWriteStatus.Unchanged;
	const backupPath =
		shouldWrite && status === PolicyWriteStatus.Updated
			? backupUserFile(filePath, opts.env, opts.now ?? new Date())
			: null;
	if (shouldWrite) {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, content, "utf8");
	}
	return { ...base, status, written: shouldWrite, backupPath };
}

export function backupUserFile(
	filePath: string,
	env: NodeJS.ProcessEnv | undefined,
	now: Date,
): string {
	const backupPath = path.join(
		anamnesisHome(env),
		"backups",
		now.toISOString().replace(/[:.]/g, "-"),
		path.basename(filePath),
	);
	fs.mkdirSync(path.dirname(backupPath), { recursive: true });
	fs.copyFileSync(filePath, backupPath);
	return backupPath;
}

function currentSettings(filePath: string): UserSettings | null {
	if (!fs.existsSync(filePath)) return null;
	try {
		return parseUserSettings(fs.readFileSync(filePath, "utf8"), filePath);
	} catch (error) {
		if (!(error instanceof UserWorkPolicyError)) throw error;
		return null;
	}
}

function plannedStatus(
	filePath: string,
	current: UserSettings | null,
	bundle: UserSettings,
	force: boolean,
): PolicyWriteStatus {
	if (!fs.existsSync(filePath)) return PolicyWriteStatus.Created;
	const keys = Object.keys(bundle) as (keyof UserSettings)[];
	if (
		current &&
		keys.every(
			(key) =>
				hashWorkPolicyValue(current[key] ?? null) ===
				hashWorkPolicyValue(bundle[key] ?? null),
		)
	) {
		return PolicyWriteStatus.Unchanged;
	}
	if (current && keys.every((key) => current[key] === undefined)) {
		return PolicyWriteStatus.Updated;
	}
	return force ? PolicyWriteStatus.Updated : PolicyWriteStatus.Blocked;
}
