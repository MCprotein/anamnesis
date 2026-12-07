import * as fs from "node:fs";
import * as path from "node:path";
import { sha256 } from "../util/hash.js";
import { DISCOVERY_ORDER } from "./agentfile.js";
import { anamnesisHome, isUserHomeProjectRoot } from "./anamnesis_home.js";
import { resolveWorkStateRoot, type WorkStateRoot } from "./work_storage.js";

export const CHECKPOINT_SESSIONS_DIRNAME = "sessions";

export const CheckpointScope = {
	Project: "project",
	Outside: "outside",
} as const;
export type CheckpointScope =
	(typeof CheckpointScope)[keyof typeof CheckpointScope];

export interface CheckpointLocation {
	state_root: string;
	scope: CheckpointScope;
	git_progress: boolean;
	work: WorkStateRoot | null;
}

export function outsideCheckpointStateRoot(
	realProjectRoot: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	return path.join(
		anamnesisHome(env),
		CHECKPOINT_SESSIONS_DIRNAME,
		sha256(realProjectRoot).slice("sha256:".length),
	);
}

function hasProjectMarker(root: string): boolean {
	return (
		fs.existsSync(path.join(root, ".anamnesis")) ||
		DISCOVERY_ORDER.some((name) => fs.existsSync(path.join(root, name)))
	);
}

export function resolveCheckpointLocation(
	projectRoot: string,
	override?: string,
	env: NodeJS.ProcessEnv = process.env,
): CheckpointLocation {
	const work = resolveWorkStateRoot(projectRoot, override);
	const git = fs.existsSync(path.join(work.worktree_root, ".git"));
	const project = {
		state_root: work.state_root,
		scope: CheckpointScope.Project,
		git_progress: git,
		work,
	};
	if (override !== undefined) return project;
	const insideProject = git
		? !isUserHomeProjectRoot(path.dirname(work.state_root), env)
		: !isUserHomeProjectRoot(work.project_root, env) &&
			hasProjectMarker(work.project_root);
	if (insideProject) return project;
	return {
		state_root: outsideCheckpointStateRoot(work.project_root, env),
		scope: CheckpointScope.Outside,
		git_progress: false,
		work: null,
	};
}
