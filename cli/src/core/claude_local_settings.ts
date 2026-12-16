import * as fs from "node:fs";
import * as path from "node:path";
import {
  claudeHookCommand,
  ensureHookRegistration,
  hookCommandRegistered,
  readSettings,
  removeExactHookEntry,
  syncHookRegistrations,
  writeSettings,
  type HookRegistration,
  type HookSyncResult,
} from "./settings.js";
import { personalPathBlockReasons } from "./personal_exec_guard.js";

export const CLAUDE_LOCAL_SETTINGS_PATH = ".claude/settings.local.json";
export const CLAUDE_LOCAL_HOOK_RECORD_PATH =
  ".anamnesis/claude-settings-local.json";
export const CLAUDE_LOCAL_HOOK_RECORD_SCHEMA =
  "anamnesis.claude_settings_local.v1";

export const LOCAL_HOOK_RECORD_STATE = {
  missing: "missing",
  ok: "ok",
  invalid: "invalid",
} as const;

export interface LocalHookEntry {
  event: string;
  matcher?: string;
  command: string;
}

export interface LocalHookSyncResult {
  results: HookSyncResult[];
  removed: LocalHookEntry[];
  warnings: string[];
}

interface LocalHookRecord {
  state: string;
  entries: LocalHookEntry[];
}

function entryKey(entry: LocalHookEntry): string {
  return JSON.stringify([entry.event, entry.matcher ?? null, entry.command]);
}

function entryOf(reg: HookRegistration): LocalHookEntry {
  return {
    event: reg.event,
    ...(reg.matcher !== undefined ? { matcher: reg.matcher } : {}),
    command: claudeHookCommand(reg.command),
  };
}

function isLocalHookEntry(value: unknown): value is LocalHookEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry["event"] === "string" &&
    typeof entry["command"] === "string" &&
    (entry["matcher"] === undefined || typeof entry["matcher"] === "string")
  );
}

export function readLocalHookRecord(projectRoot: string): LocalHookRecord {
  const fp = path.join(projectRoot, CLAUDE_LOCAL_HOOK_RECORD_PATH);
  if (!fs.existsSync(fp)) {
    return { state: LOCAL_HOOK_RECORD_STATE.missing, entries: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, "utf8")) as Record<
      string,
      unknown
    >;
    const entries = parsed["registrations"];
    if (
      parsed["schema_version"] !== CLAUDE_LOCAL_HOOK_RECORD_SCHEMA ||
      !Array.isArray(entries) ||
      !entries.every(isLocalHookEntry)
    ) {
      return { state: LOCAL_HOOK_RECORD_STATE.invalid, entries: [] };
    }
    return { state: LOCAL_HOOK_RECORD_STATE.ok, entries };
  } catch {
    return { state: LOCAL_HOOK_RECORD_STATE.invalid, entries: [] };
  }
}

function writeLocalHookRecord(
  projectRoot: string,
  entries: readonly LocalHookEntry[],
): void {
  const fp = path.join(projectRoot, CLAUDE_LOCAL_HOOK_RECORD_PATH);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const temp = `${fp}.${process.pid}.tmp`;
  fs.writeFileSync(
    temp,
    `${JSON.stringify(
      { schema_version: CLAUDE_LOCAL_HOOK_RECORD_SCHEMA, registrations: entries },
      null,
      2,
    )}\n`,
    "utf8",
  );
  fs.renameSync(temp, fp);
}

function sameEntries(
  a: readonly LocalHookEntry[],
  b: readonly LocalHookEntry[],
): boolean {
  if (a.length !== b.length) return false;
  const keys = new Set(a.map(entryKey));
  return b.every((entry) => keys.has(entryKey(entry)));
}

function invalidRecordWarning(): string {
  return `${CLAUDE_LOCAL_HOOK_RECORD_PATH} could not be read, so anamnesis did not change ${CLAUDE_LOCAL_SETTINGS_PATH}; fix or delete the record and re-run apply`;
}

function readLocalSettings(
  projectRoot: string,
  warnings: string[],
): Record<string, unknown> | undefined {
  try {
    return readSettings(projectRoot, CLAUDE_LOCAL_SETTINGS_PATH);
  } catch (error) {
    warnings.push(
      `${CLAUDE_LOCAL_SETTINGS_PATH} could not be parsed (${(error as Error).message}); anamnesis did not change it`,
    );
    return undefined;
  }
}

export function syncLocalHookRegistrations(
  projectRoot: string,
  registrations: readonly HookRegistration[],
): LocalHookSyncResult {
  const warnings: string[] = [];
  const empty = { results: [], removed: [], warnings };
  const block = personalPathBlockReasons(projectRoot, [
    CLAUDE_LOCAL_SETTINGS_PATH,
  ]).get(CLAUDE_LOCAL_SETTINGS_PATH);
  if (block !== undefined) {
    warnings.push(
      `${CLAUDE_LOCAL_SETTINGS_PATH}: ${block}; hooks were not registered`,
    );
    return empty;
  }
  const record = readLocalHookRecord(projectRoot);
  if (record.state === LOCAL_HOOK_RECORD_STATE.invalid) {
    warnings.push(invalidRecordWarning());
    return empty;
  }
  let shared: Record<string, unknown> = {};
  try {
    shared = readSettings(projectRoot);
  } catch {
    warnings.push(
      ".claude/settings.json could not be parsed, so anamnesis could not check it for shared hook registrations",
    );
  }
  let local = readLocalSettings(projectRoot, warnings);
  if (local === undefined) return empty;

  const recorded = new Map(record.entries.map((e) => [entryKey(e), e]));
  const keep = new Set<string>();
  const sharedSkipped: string[] = [];
  const results: HookSyncResult[] = [];
  const created: LocalHookEntry[] = [];
  for (const reg of registrations) {
    const entry = entryOf(reg);
    if (reg.migrateOnly) {
      for (const e of record.entries) {
        if (e.command === entry.command) keep.add(entryKey(e));
      }
      continue;
    }
    if (hookCommandRegistered(shared, reg, { projectRoot })) {
      sharedSkipped.push(reg.command);
      continue;
    }
    const next = ensureHookRegistration(local, reg, { projectRoot });
    local = next.settings;
    results.push({ registration: reg, status: next.status });
    if (recorded.has(entryKey(entry))) keep.add(entryKey(entry));
    else if (next.status !== "noop") created.push(entry);
  }
  if (sharedSkipped.length > 0) {
    warnings.push(
      `.claude/settings.json already registers ${sharedSkipped.join(", ")}; anamnesis did not add them to ${CLAUDE_LOCAL_SETTINGS_PATH}`,
    );
  }

  const removed: LocalHookEntry[] = [];
  for (const entry of record.entries) {
    if (keep.has(entryKey(entry))) continue;
    const next = removeExactHookEntry(local, entry);
    local = next.settings;
    if (next.removed) removed.push(entry);
  }

  // comment: the record grows before settings.local.json changes and shrinks after, so a failed write never leaves an unrecorded entry of ours.
  let onDisk = record.entries;
  if (created.length > 0) {
    onDisk = [...record.entries, ...created];
    writeLocalHookRecord(projectRoot, onDisk);
  }
  const changed =
    removed.length > 0 || results.some((r) => r.status !== "noop");
  if (changed) writeSettings(projectRoot, local, CLAUDE_LOCAL_SETTINGS_PATH);
  const finalEntries = [
    ...record.entries.filter((e) => keep.has(entryKey(e))),
    ...created,
  ];
  if (!sameEntries(finalEntries, onDisk)) {
    writeLocalHookRecord(projectRoot, finalEntries);
  }
  return { results, removed, warnings };
}

export function syncClaudeHookRegistrations(
  projectRoot: string,
  registrations: readonly HookRegistration[],
  mode: { personal: boolean; allowExecAdapters: boolean },
): { results: HookSyncResult[]; warnings: string[] } {
  if (mode.personal) {
    if (!mode.allowExecAdapters) return { results: [], warnings: [] };
    const local = syncLocalHookRegistrations(projectRoot, registrations);
    return { results: local.results, warnings: local.warnings };
  }
  const results =
    registrations.length === 0
      ? []
      : syncHookRegistrations(projectRoot, [...registrations]).results;
  const warnings = mode.allowExecAdapters
    ? clearLocalHookRegistrations(projectRoot).warnings
    : [];
  return { results, warnings };
}

export function clearLocalHookRegistrations(
  projectRoot: string,
): LocalHookSyncResult {
  const warnings: string[] = [];
  const record = readLocalHookRecord(projectRoot);
  if (record.state === LOCAL_HOOK_RECORD_STATE.missing) {
    return { results: [], removed: [], warnings };
  }
  if (record.state === LOCAL_HOOK_RECORD_STATE.invalid) {
    warnings.push(invalidRecordWarning());
    return { results: [], removed: [], warnings };
  }
  let local = readLocalSettings(projectRoot, warnings);
  if (local === undefined) return { results: [], removed: [], warnings };
  const removed: LocalHookEntry[] = [];
  for (const entry of record.entries) {
    const next = removeExactHookEntry(local, entry);
    local = next.settings;
    if (next.removed) removed.push(entry);
  }
  if (removed.length > 0) {
    writeSettings(projectRoot, local, CLAUDE_LOCAL_SETTINGS_PATH);
  }
  fs.rmSync(path.join(projectRoot, CLAUDE_LOCAL_HOOK_RECORD_PATH), {
    force: true,
  });
  return { results: [], removed, warnings };
}
