import * as fs from "node:fs";
import * as path from "node:path";
import { Document, parseDocument } from "yaml";
import { userPolicyPath, userSettingsPath } from "../core/anamnesis_home.js";
import {
	parseUserSettings,
	parseUserWorkPolicy,
} from "../core/user_work_policy.js";
import { backupUserFile } from "./context_policy.js";

export const SettingsMigrationOutcome = {
	Migrated: "migrated",
	WouldMigrate: "would-migrate",
	NoLegacyPolicy: "no-legacy-policy",
	Refused: "refused",
} as const;
export type SettingsMigrationOutcome =
	(typeof SettingsMigrationOutcome)[keyof typeof SettingsMigrationOutcome];

export interface MigrateSettingsOptions {
	dryRun: boolean;
	env?: NodeJS.ProcessEnv;
	now?: Date;
}

export interface MigrateSettingsResult {
	outcome: SettingsMigrationOutcome;
	legacyPath: string;
	settingsPath: string;
	backupPath: string | null;
	content: string | null;
	reason?: string;
}

export function migrateSettings(
	opts: MigrateSettingsOptions,
): MigrateSettingsResult {
	const legacyPath = userPolicyPath(opts.env);
	const settingsPath = userSettingsPath(opts.env);
	const base = { legacyPath, settingsPath, backupPath: null, content: null };
	if (!fs.existsSync(legacyPath)) {
		return { ...base, outcome: SettingsMigrationOutcome.NoLegacyPolicy };
	}
	const workPolicy = parseUserWorkPolicy(
		fs.readFileSync(legacyPath, "utf8"),
		legacyPath,
	);
	const existing = fs.existsSync(settingsPath)
		? fs.readFileSync(settingsPath, "utf8")
		: null;
	if (
		existing !== null &&
		parseUserSettings(existing, settingsPath).work_policy !== undefined
	) {
		return {
			...base,
			outcome: SettingsMigrationOutcome.Refused,
			reason:
				"settings.yaml already has work_policy; merge policy.yaml into it by hand, then delete policy.yaml",
		};
	}
	const document =
		existing === null ? new Document({}) : parseDocument(existing);
	document.set("work_policy", workPolicy);
	const content = String(document);
	parseUserSettings(content, settingsPath);
	if (opts.dryRun) {
		return { ...base, content, outcome: SettingsMigrationOutcome.WouldMigrate };
	}
	const backupPath = backupUserFile(
		legacyPath,
		opts.env,
		opts.now ?? new Date(),
	);
	const temp = `${settingsPath}.${process.pid}.tmp`;
	fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
	fs.writeFileSync(temp, content, "utf8");
	fs.renameSync(temp, settingsPath);
	fs.rmSync(legacyPath);
	return {
		...base,
		content,
		backupPath,
		outcome: SettingsMigrationOutcome.Migrated,
	};
}
