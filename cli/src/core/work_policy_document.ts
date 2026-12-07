import type { z } from "zod";
import { type CheckpointConfig, checkpointConfigSchema } from "./checkpoint_config.js";
import { type WorkPolicyConfig, workPolicyConfigSchema } from "./work_policy.js";

// comment: checkpoint shares the policy files but stays out of Work policy hashes and contract snapshots.
export const workPolicyDocumentSchema = workPolicyConfigSchema
	.extend({ checkpoint: checkpointConfigSchema.optional() })
	.strict();

export type WorkPolicyDocument = z.infer<typeof workPolicyDocumentSchema>;

export function workSectionsOf(
	document: WorkPolicyDocument | undefined,
): WorkPolicyConfig | undefined {
	if (!document) return undefined;
	const { checkpoint, ...work } = document;
	if (checkpoint !== undefined && Object.keys(work).length === 0) return undefined;
	return work;
}

export function checkpointSectionOf(
	document: WorkPolicyDocument | undefined,
): CheckpointConfig | undefined {
	return document?.checkpoint;
}
