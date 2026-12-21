import fs from "node:fs";
import path from "node:path";
import { sha256 } from "../util/hash.js";
import type { Night } from "./night_state.js";
import type { ProjectedRequirement } from "./work_projection.js";

type Item = Pick<ProjectedRequirement, "id" | "status" | "evidence_refs">;

// A guard is per session. Claims must instead be shared by all local readers
// of this ledger. A crash after claiming is ambiguous, so never expire by age.
export function claimDelivery(
	home: string,
	ledger: string,
	work: string,
	items: Item[],
	ready?: string[],
) {
	const active = items.filter(
		(r) => r.status === "in_progress" || r.status === "implemented_unverified",
	);
	const selected = ready
		? active.filter((r) => ready.includes(r.id))
		: active.length
			? active
			: items.filter((r) => r.status === "pending");
	if (!selected.length || (ready && selected.length !== ready.length))
		return false;
	const dir = path.join(
		home,
		"claims",
		sha256(JSON.stringify([fs.realpathSync(ledger), work])).slice(7),
	);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const created: string[] = [];
	try {
		for (const r of selected) {
			const key = sha256(
				JSON.stringify([r.id, r.status, [...new Set(r.evidence_refs)].sort()]),
			).slice(7);
			const file = path.join(dir, key);
			fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 });
			created.push(file);
		}
		return true;
	} catch (error) {
		// No delivery can have started before all claims were acquired.
		for (const file of created) fs.unlinkSync(file);
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
}

export function restartAllowed(
	initial: Night,
	current: Night | undefined,
	now: number,
	lastRestart?: number,
) {
	return (
		!!current &&
		current.id === initial.id &&
		current.until > now &&
		current.until === initial.until &&
		!current.reason &&
		!current.pending &&
		current.expecting === undefined &&
		current.binding === initial.binding &&
		current.terminal === initial.terminal &&
		current.accountHome === initial.accountHome &&
		current.root === initial.root &&
		current.work === initial.work &&
		(lastRestart === undefined || now - lastRestart >= 600_000)
	);
}
