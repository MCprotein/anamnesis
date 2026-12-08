import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256 } from "../util/hash.js";
import {
	deleteWorkCursor,
	mutateWorkCursorAtomic,
	newWorkCursor,
	parseWorkCursor,
	readWorkCursor,
	switchWorkCursorAtomic,
	updateWorkCursorAtomic,
	type WorkCursor,
	workCursorPath,
	worktreeFingerprint,
	writeWorkCursorAtomic,
} from "./work_cursor.js";
import { WorkDurability } from "./work_durability.js";
import { resolveWorkStateRoot } from "./work_storage.js";
import { repoPath } from "../util/repo_root.test-support.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true });
});

function temp(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-cursor-"));
	roots.push(root);
	return root;
}

function cursor(overrides: Partial<WorkCursor> = {}): WorkCursor {
	return {
		schema_version: "anamnesis.work-cursor.v1",
		cursor_id: "cur_test",
		client_session_ref: null,
		work_id: "wu_one",
		observed_revision: 1,
		last_event_id: "lev_1",
		projection_hash: sha256("projection-1"),
		worktree_fingerprint: sha256("tree-a"),
		updated_at: "2026-08-13T00:00:00.000Z",
		...overrides,
	};
}

function concurrentCursorWrite(
	stateRoot: string,
	value: WorkCursor,
	expectedCursorRevision: number,
): Promise<{ code: number | null; stderr: string }> {
	const modulePath = repoPath("cli/src/core/work_cursor.ts");
	const script = `
		import { writeWorkCursorAtomic } from ${JSON.stringify(modulePath)};
		const cursor = JSON.parse(process.env.CURSOR_JSON);
		writeWorkCursorAtomic(process.env.STATE_ROOT, cursor, {
			expectedCursorRevision: Number(process.env.EXPECTED_REVISION),
			lockTimeoutMs: 2000,
			lockRetryMs: 1,
		});
	`;
	return new Promise((resolve) => {
		const child = spawn(repoPath("node_modules/.bin/tsx"), ["-e", script], {
			cwd: repoPath(),
			env: {
				...process.env,
				STATE_ROOT: stateRoot,
				CURSOR_JSON: JSON.stringify(value),
				EXPECTED_REVISION: String(expectedCursorRevision),
			},
			stdio: ["ignore", "ignore", "pipe"],
		});
		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("close", (code) => resolve({ code, stderr }));
	});
}

describe("Work cursor", () => {
	it("survives three resume/update cycles and signals lag before refresh", () => {
		const root = temp();
		for (let revision = 1; revision <= 3; revision += 1) {
			const current = cursor({
				observed_revision: revision,
				last_event_id: `lev_${revision}`,
				projection_hash: sha256(`projection-${revision}`),
			});
			writeWorkCursorAtomic(root, current);
			expect(
				readWorkCursor(root, current.cursor_id, {
					work_id: current.work_id,
					revision,
					last_event_id: current.last_event_id,
					projection_hash: current.projection_hash,
				}),
			).toMatchObject({ status: "current", reload_required: false });

			expect(
				readWorkCursor(root, current.cursor_id, {
					work_id: current.work_id,
					revision: revision + 1,
					last_event_id: `lev_${revision + 1}`,
					projection_hash: sha256(`projection-${revision + 1}`),
				}),
			).toMatchObject({ status: "lagging", reload_required: true });
		}
	});

	it("treats deletion and corruption as reload signals without touching Work truth", () => {
		const root = temp();
		const workTruth = path.join(root, "work-units", "wu_one", "ledger.jsonl");
		fs.mkdirSync(path.dirname(workTruth), { recursive: true });
		fs.writeFileSync(workTruth, "committed\n");
		writeWorkCursorAtomic(root, cursor());

		fs.writeFileSync(workCursorPath(root, "cur_test"), "not: [valid");
		expect(readWorkCursor(root, "cur_test")).toMatchObject({
			status: "corrupt",
			reload_required: true,
		});
		expect(fs.readFileSync(workTruth, "utf8")).toBe("committed\n");

		expect(deleteWorkCursor(root, "cur_test")).toBe(true);
		expect(readWorkCursor(root, "cur_test")).toEqual({
			status: "missing",
			cursor: null,
			reload_required: true,
		});
		expect(fs.readFileSync(workTruth, "utf8")).toBe("committed\n");
	});

	it("signals a cursor switch and keeps separate sessions independent", () => {
		const root = temp();
		writeWorkCursorAtomic(
			root,
			cursor({ cursor_id: "cur_a", work_id: "wu_one" }),
		);
		writeWorkCursorAtomic(
			root,
			cursor({ cursor_id: "cur_b", work_id: "wu_two" }),
		);
		expect(
			readWorkCursor(root, "cur_a", {
				work_id: "wu_two",
				revision: 1,
				last_event_id: "lev_1",
				projection_hash: sha256("projection-1"),
			}),
		).toMatchObject({ status: "switched", reload_required: true });
		expect(readWorkCursor(root, "cur_b")).toMatchObject({
			status: "current",
			cursor: { work_id: "wu_two" },
		});
	});

	it("reloads on a cursor revision ahead of current Work truth", () => {
		const root = temp();
		const ahead = cursor({ observed_revision: 9 });
		writeWorkCursorAtomic(root, ahead);
		expect(
			readWorkCursor(root, ahead.cursor_id, {
				work_id: ahead.work_id,
				revision: 1,
				last_event_id: ahead.last_event_id,
				projection_hash: ahead.projection_hash,
			}),
		).toMatchObject({ status: "lagging", reload_required: true });
	});

	it("rejects cursor directory and final-path symlinks", () => {
		const root = temp();
		const elsewhere = temp();
		fs.symlinkSync(elsewhere, path.join(root, "work-cursors"), "dir");
		expect(() => writeWorkCursorAtomic(root, cursor())).toThrow(
			/symbolic link/,
		);

		fs.unlinkSync(path.join(root, "work-cursors"));
		fs.mkdirSync(path.join(root, "work-cursors"));
		fs.symlinkSync(
			path.join(elsewhere, "escaped.yaml"),
			workCursorPath(root, "cur_test"),
		);
		expect(() => writeWorkCursorAtomic(root, cursor())).toThrow(
			/symbolic link/,
		);
	});

	it("shares Work truth but gives a linked worktree a distinct stable fingerprint", () => {
		const checkout = temp();
		const linked = path.join(temp(), "linked");
		execFileSync("git", ["init", "-q", checkout]);
		execFileSync("git", [
			"-C",
			checkout,
			"config",
			"user.email",
			"test@example.com",
		]);
		execFileSync("git", ["-C", checkout, "config", "user.name", "Test"]);
		fs.writeFileSync(path.join(checkout, "README.md"), "test\n");
		execFileSync("git", ["-C", checkout, "add", "README.md"]);
		execFileSync("git", ["-C", checkout, "commit", "-qm", "initial"]);
		execFileSync("git", [
			"-C",
			checkout,
			"worktree",
			"add",
			"-q",
			"-b",
			"linked",
			linked,
		]);

		const primary = resolveWorkStateRoot(checkout);
		const secondary = resolveWorkStateRoot(linked);
		expect(secondary.state_root).toBe(primary.state_root);
		expect(worktreeFingerprint(checkout)).toBe(primary.worktree_fingerprint);
		expect(worktreeFingerprint(linked)).toBe(secondary.worktree_fingerprint);
		expect(secondary.worktree_fingerprint).not.toBe(
			primary.worktree_fingerprint,
		);
	});

	it("publishes by file fsync, rename, then directory fsync", () => {
		const root = temp();
		const calls: string[] = [];
		const io = {
			openSync: ((file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
				calls.push(flags === "r" ? "open-dir" : "open-temp");
				return fs.openSync(file, flags, mode);
			}) as typeof fs.openSync,
			writeFileSync: ((
				file: number,
				data: string,
				encoding: BufferEncoding,
			) => {
				calls.push("write");
				fs.writeFileSync(file, data, encoding);
			}) as typeof fs.writeFileSync,
			fsyncSync: ((fd: number) => {
				calls.push(calls.includes("rename") ? "fsync-dir" : "fsync-file");
				fs.fsyncSync(fd);
			}) as typeof fs.fsyncSync,
			closeSync: fs.closeSync,
			renameSync: ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
				calls.push("rename");
				fs.renameSync(oldPath, newPath);
			}) as typeof fs.renameSync,
			mkdirSync: fs.mkdirSync,
		};
		writeWorkCursorAtomic(root, cursor(), io);
		expect(calls).toEqual([
			"open-temp",
			"write",
			"fsync-file",
			"rename",
			"open-dir",
			"fsync-dir",
		]);
		expect(fs.statSync(workCursorPath(root, "cur_test")).mode & 0o777).toBe(
			0o600,
		);
	});

	it("publishes an ephemeral cursor without file or directory fsync", () => {
		const root = temp();
		let fsyncCalls = 0;
		const io = {
			openSync: fs.openSync,
			writeFileSync: fs.writeFileSync,
			fsyncSync: ((fd: number) => {
				fsyncCalls += 1;
				fs.fsyncSync(fd);
			}) as typeof fs.fsyncSync,
			closeSync: fs.closeSync,
			renameSync: fs.renameSync,
			mkdirSync: fs.mkdirSync,
		};
		writeWorkCursorAtomic(root, cursor(), io, {
			durability: WorkDurability.ephemeral,
		});
		expect(fsyncCalls).toBe(0);
		expect(fs.existsSync(workCursorPath(root, "cur_test"))).toBe(true);
	});

	it("round-trips optional reconciliation state while accepting legacy cursors", () => {
		const root = temp();
		const legacy = cursor();
		fs.mkdirSync(path.dirname(workCursorPath(root, legacy.cursor_id)), {
			recursive: true,
		});
		fs.writeFileSync(
			workCursorPath(root, legacy.cursor_id),
			`schema_version: anamnesis.work-cursor.v1\ncursor_id: cur_test\nclient_session_ref: null\nwork_id: wu_one\nobserved_revision: 1\nlast_event_id: lev_1\nprojection_hash: ${legacy.projection_hash}\nworktree_fingerprint: ${legacy.worktree_fingerprint}\nupdated_at: 2026-08-13T00:00:00.000Z\n`,
			{ mode: 0o600 },
		);
		const legacyRead = readWorkCursor(root, legacy.cursor_id);
		expect(legacyRead).toMatchObject({
			status: "current",
			cursor: { cursor_revision: 0 },
		});
		if (legacyRead.cursor) {
			expect("reconciliation" in legacyRead.cursor).toBe(false);
		}

		const current = cursor({
			reconciliation: {
				last_reconciled_head: sha256("head"),
				last_reconciled_revision: 2,
				last_reconciled_at: "2026-08-13T01:02:03.000Z",
				meaningful_actions_since_confirmed: 3,
				pending_delivery: {
					fingerprint: sha256("pending"),
					ledger_head: sha256("pending-head"),
					contract_revision: 2,
					contract_hash: sha256("contract"),
					policy_hash: sha256("policy"),
				},
				confirmed_delivery_fingerprint: sha256("confirmed"),
				injected_unconfirmed: {
					delivery: {
						fingerprint: sha256("injected"),
						ledger_head: sha256("injected-head"),
						contract_revision: 2,
						contract_hash: sha256("contract"),
						policy_hash: sha256("policy"),
					},
					injected_at: "2026-08-13T01:03:00.000Z",
					boundary_id: sha256("boundary"),
					meaningful_actions_observed: 3,
				},
				recent_meaningful_action_boundary_ids: [sha256("recent")],
			},
		});
		writeWorkCursorAtomic(root, current);
		expect(readWorkCursor(root, current.cursor_id)).toMatchObject({
			status: "current",
			cursor: { reconciliation: current.reconciliation },
		});
	});

	it("uses bounded locking and cursor revision CAS so concurrent writers cannot lose updates", async () => {
		const root = temp();
		writeWorkCursorAtomic(root, cursor());
		expect(readWorkCursor(root, "cur_test")).toMatchObject({
			cursor: { cursor_revision: 1 },
		});

		const [left, right] = await Promise.all([
			concurrentCursorWrite(
				root,
				cursor({ updated_at: "2026-08-13T00:00:01.000Z" }),
				1,
			),
			concurrentCursorWrite(
				root,
				cursor({ updated_at: "2026-08-13T00:00:02.000Z" }),
				1,
			),
		]);
		expect([left.code, right.code].sort()).toEqual([0, 1]);
		expect(`${left.stderr}\n${right.stderr}`).toMatch(
			/stale Work cursor write/,
		);
		expect(readWorkCursor(root, "cur_test")).toMatchObject({
			status: "current",
			cursor: { cursor_revision: 2 },
		});
	});

	it("rejects stale writers while keeping legacy unconditional writes compatible", () => {
		const root = temp();
		writeWorkCursorAtomic(root, cursor());
		writeWorkCursorAtomic(root, cursor(), { expectedCursorRevision: 1 });
		expect(() =>
			writeWorkCursorAtomic(root, cursor(), { expectedCursorRevision: 1 }),
		).toThrow(/stale Work cursor write/);
		writeWorkCursorAtomic(root, cursor());
		expect(readWorkCursor(root, "cur_test")).toMatchObject({
			cursor: { cursor_revision: 3 },
		});
	});

	it("switches Work truth and resets only disposable reconciliation state", () => {
		const root = temp();
		const workLedger = path.join(root, "work-units", "wu_one", "ledger.jsonl");
		const handoff = path.join(root, "handoff", "active.md");
		fs.mkdirSync(path.dirname(workLedger), { recursive: true });
		fs.mkdirSync(path.dirname(handoff), { recursive: true });
		fs.writeFileSync(workLedger, "ledger truth\n");
		fs.writeFileSync(handoff, "handoff truth\n");
		const current = cursor({
			reconciliation: {
				last_reconciled_head: sha256("head"),
				last_reconciled_revision: 1,
				last_reconciled_at: "2026-08-13T00:00:00.000Z",
				meaningful_actions_since_confirmed: 4,
				pending_delivery: null,
				confirmed_delivery_fingerprint: sha256("confirmed"),
				recent_meaningful_action_boundary_ids: [sha256("recent")],
			},
		});
		writeWorkCursorAtomic(root, current);
		switchWorkCursorAtomic(
			root,
			current,
			{
				work_id: "wu_two",
				revision: 7,
				last_event_id: "lev_7",
				projection_hash: sha256("projection-7"),
			},
			{ expectedCursorRevision: 1 },
		);
		expect(readWorkCursor(root, "cur_test")).toMatchObject({
			status: "current",
			cursor: {
				work_id: "wu_two",
				observed_revision: 7,
				last_event_id: "lev_7",
				projection_hash: sha256("projection-7"),
				cursor_revision: 2,
				reconciliation: {
					last_reconciled_head: null,
					last_reconciled_revision: null,
					last_reconciled_at: null,
					meaningful_actions_since_confirmed: 0,
					pending_delivery: null,
					confirmed_delivery_fingerprint: null,
					recent_meaningful_action_boundary_ids: [],
				},
			},
		});
		expect(fs.readFileSync(workLedger, "utf8")).toBe("ledger truth\n");
		expect(fs.readFileSync(handoff, "utf8")).toBe("handoff truth\n");
	});

	it("parses legacy cursor content with revision zero until its next atomic write", () => {
		const legacy = cursor();
		const parsed = parseWorkCursor(
			`schema_version: anamnesis.work-cursor.v1\ncursor_id: ${legacy.cursor_id}\nclient_session_ref: null\nwork_id: ${legacy.work_id}\nobserved_revision: 1\nlast_event_id: lev_1\nprojection_hash: ${legacy.projection_hash}\nworktree_fingerprint: ${legacy.worktree_fingerprint}\nupdated_at: 2026-08-13T00:00:00.000Z\n`,
		);
		expect(parsed.cursor_revision).toBe(0);
	});

	it("offers command-friendly construction and CAS update helpers", () => {
		const root = temp();
		const initial = newWorkCursor({
			cursor_id: "cur_command",
			client_session_ref: "session-1",
			worktree_fingerprint: sha256("tree"),
			updated_at: "2026-08-13T00:00:00.000Z",
			truth: {
				work_id: "wu_one",
				revision: 1,
				last_event_id: "lev_1",
				projection_hash: sha256("projection-1"),
			},
		});
		writeWorkCursorAtomic(root, initial, { expectedCursorRevision: null });
		const stored = readWorkCursor(root, initial.cursor_id);
		expect(stored).toMatchObject({ cursor: { cursor_revision: 1 } });
		if (!stored.cursor) throw new Error("expected stored cursor");
		updateWorkCursorAtomic(
			root,
			stored.cursor,
			{
				work_id: "wu_one",
				revision: 2,
				last_event_id: "lev_2",
				projection_hash: sha256("projection-2"),
			},
			"2026-08-13T00:00:01.000Z",
		);
		expect(readWorkCursor(root, initial.cursor_id)).toMatchObject({
			cursor: {
				cursor_revision: 2,
				observed_revision: 2,
				client_session_ref: "session-1",
			},
		});
	});

	it("mutates under one durable lock and can return metadata without writing", () => {
		const root = temp();
		const initial = cursor({ cursor_revision: undefined });
		writeWorkCursorAtomic(root, initial, { expectedCursorRevision: null });
		const changed = mutateWorkCursorAtomic(root, initial.cursor_id, (current) => ({
			next_cursor: {
				...current,
				updated_at: "2026-08-13T00:00:01.000Z",
			},
			result: { observed: current.cursor_revision },
		}));
		expect(changed.result).toEqual({ observed: 1 });
		expect(changed.cursor.cursor_revision).toBe(2);
		const unchanged = mutateWorkCursorAtomic(
			root,
			initial.cursor_id,
			(current) => ({ next_cursor: null, result: current.updated_at }),
		);
		expect(unchanged.result).toBe("2026-08-13T00:00:01.000Z");
		expect(unchanged.cursor.cursor_revision).toBe(2);
		expect(readWorkCursor(root, initial.cursor_id).cursor?.cursor_revision).toBe(2);
	});

	it("strictly rejects malformed reconciliation state", () => {
		const root = temp();
		for (const reconciliation of [
			{
				last_reconciled_head: null,
				last_reconciled_revision: null,
				last_reconciled_at: null,
				meaningful_actions_since_confirmed: -1,
				pending_delivery: null,
				confirmed_delivery_fingerprint: null,
			},
			{
				last_reconciled_head: null,
				last_reconciled_revision: null,
				last_reconciled_at: null,
				meaningful_actions_since_confirmed: 0,
				pending_delivery: null,
				confirmed_delivery_fingerprint: null,
				extra: true,
			},
			{
				last_reconciled_head: sha256("head"),
				last_reconciled_revision: 1,
				last_reconciled_at: "2026-02-31T00:00:00.000Z",
				meaningful_actions_since_confirmed: 0,
				pending_delivery: null,
				confirmed_delivery_fingerprint: null,
			},
		]) {
			expect(() =>
				writeWorkCursorAtomic(
					root,
					cursor({ reconciliation } as Partial<WorkCursor>),
				),
			).toThrow(/invalid Work cursor/);
		}
	});

	it("strictly rejects unknown top-level fields without breaking legacy v1", () => {
		const root = temp();
		expect(() =>
			writeWorkCursorAtomic(root, {
				...cursor(),
				unexpected: true,
			} as WorkCursor),
		).toThrow(/unknown field unexpected/);
	});

	it("never follows cursor directory or final-file symlinks for read or delete", () => {
		const root = temp();
		const elsewhere = temp();
		writeWorkCursorAtomic(elsewhere, cursor());
		fs.symlinkSync(
			path.join(elsewhere, "work-cursors"),
			path.join(root, "work-cursors"),
			"dir",
		);
		expect(readWorkCursor(root, "cur_test")).toMatchObject({
			status: "corrupt",
			reload_required: true,
		});
		expect(() => deleteWorkCursor(root, "cur_test")).toThrow(/symbolic link/);
		expect(readWorkCursor(elsewhere, "cur_test")).toMatchObject({
			status: "current",
		});

		fs.unlinkSync(path.join(root, "work-cursors"));
		fs.mkdirSync(path.join(root, "work-cursors"));
		fs.symlinkSync(
			workCursorPath(elsewhere, "cur_test"),
			workCursorPath(root, "cur_test"),
		);
		expect(readWorkCursor(root, "cur_test")).toMatchObject({
			status: "corrupt",
			reload_required: true,
		});
		expect(() => deleteWorkCursor(root, "cur_test")).toThrow(/symbolic link/);
		expect(readWorkCursor(elsewhere, "cur_test")).toMatchObject({
			status: "current",
		});
	});

	it("never follows a symlinked ancestor above the state root", () => {
		const base = temp();
		const victim = temp();
		const victimState = path.join(victim, "state");
		fs.mkdirSync(victimState);
		writeWorkCursorAtomic(victimState, cursor());
		fs.symlinkSync(victim, path.join(base, "link"), "dir");
		const escapedState = path.join(base, "link", "state");

		expect(readWorkCursor(escapedState, "cur_test")).toMatchObject({
			status: "corrupt",
			reload_required: true,
		});
		expect(() => deleteWorkCursor(escapedState, "cur_test")).toThrow(
			/symbolic link/,
		);
		expect(fs.existsSync(workCursorPath(victimState, "cur_test"))).toBe(true);
		expect(() => writeWorkCursorAtomic(escapedState, cursor())).toThrow(
			/symbolic link/,
		);
	});
});
