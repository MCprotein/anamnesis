#!/usr/bin/env node
// anamnesis Codex SessionStart hook.
//
// Codex native hooks expect JSON output. This wrapper reads the same context
// that the Claude Code SessionStart shell hooks expose, then returns compact
// source pointers by default as hookSpecificOutput.additionalContext. Set
// ANAMNESIS_SESSION_CONTEXT_MODE=full to emit full file bodies for
// compatibility/debugging.

import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";

const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 768 * 1024;
const MAX_COMPACT_SUPPLEMENTAL_BYTES = 2_000;
const MAX_WORK_CONTEXT_CHARACTERS = 8_000;
const DEFAULT_MAX_WARM_HANDOFF_ARCHIVES = 5;
const MAX_STABLE_ID_LENGTH = 512;
const MAX_DIGEST_LINE_CHARACTERS = 320;
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".venv",
  "venv",
  "__pycache__",
]);

function safeObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return safeObject(JSON.parse(raw));
  } catch {
    return {};
  }
}

function safeString(value) {
  return typeof value === "string" ? value : "";
}

function validStableId(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_STABLE_ID_LENGTH &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

function isExecutable(candidate) {
  if (!candidate) return false;
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(name) {
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    if (!entry || !isAbsolute(entry)) continue;
    const candidate = join(entry, name);
    if (isExecutable(candidate)) return candidate;
  }
  return "";
}

// comment: payload.cwd and CODEX_PROJECT_DIR may be outside; a local CLI comes from this hook's project.
function trustedExecutableRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

// comment: Codex sets no project folder variable; an installed wrapper's project is the folder that holds .anamnesis/codex-native-hooks/.
function hookProjectRoot(payload) {
  const hookDir = dirname(fileURLToPath(import.meta.url));
  if (
    basename(hookDir) === "codex-native-hooks" &&
    basename(dirname(hookDir)) === ".anamnesis"
  ) {
    try {
      return realpathSync(resolve(hookDir, "..", ".."));
    } catch {
      // comment: without a real project folder, the hook falls back to the payload folder.
    }
  }
  return resolve(
    safeString(payload.cwd).trim() ||
      process.env.CODEX_PROJECT_DIR ||
      process.env.CLAUDE_PROJECT_DIR ||
      process.cwd(),
  );
}

function findExecutable(trustedRoot) {
  const explicit = process.env.ANAMNESIS_BIN ?? "";
  if (explicit && isAbsolute(explicit) && isExecutable(explicit)) {
    return explicit;
  }
  const fromPath = findOnPath("anamnesis");
  if (fromPath) return fromPath;
  if (!trustedRoot) return "";
  const local = join(trustedRoot, "node_modules", ".bin", "anamnesis");
  if (isExecutable(local)) return local;
  const checkout = join(trustedRoot, "cli", "dist", "index.js");
  try {
    const packageJson = JSON.parse(
      readFileSync(join(trustedRoot, "package.json"), "utf8"),
    );
    if (
      packageJson?.name === "@mcprotein/anamnesis" &&
      isExecutable(checkout)
    ) {
      return checkout;
    }
  } catch {
    // A source-checkout fallback is optional; normal installations use PATH.
  }
  return "";
}

function projectRootFromPayload(payload) {
  return hookProjectRoot(payload);
}

function readBoundedFile(filePath, remainingBudget) {
  const limit = Math.max(0, Math.min(MAX_FILE_BYTES, remainingBudget));
  if (limit === 0) return "";
  const buffer = readFileSync(filePath);
  const sliced = buffer.subarray(0, limit).toString("utf8");
  return buffer.length > limit
    ? `${sliced}\n\n[anamnesis: truncated ${buffer.length - limit} bytes]\n`
    : sliced;
}

function isUnderOntologyDir(filePath) {
  const normalized = filePath.split(sep).join("/");
  return /\/\.anamnesis\/ontology\/[^/]+\.yaml$/.test(normalized);
}

function isLinkedGitWorktreeRoot(dir) {
  const marker = join(dir, ".git");
  let content;
  try {
    const stat = lstatSync(marker);
    if (!stat.isFile() || stat.size > 4096) return false;
    content = readFileSync(marker, "utf8");
  } catch {
    return false;
  }
  const target = /^gitdir:[ \t]*(.*?)[ \t\r]*$/mu.exec(content)?.[1];
  if (!target) return false;
  const gitdir = resolve(dir, target);
  if (!/(?:^|[\\/])worktrees[\\/][^\\/]+[\\/]?$/u.test(gitdir)) return false;
  // comment: a submodule gitdir under modules/ can also end in worktrees/<name>, but only a linked worktree gitdir has commondir.
  try {
    return statSync(join(gitdir, "commondir")).isFile();
  } catch {
    return false;
  }
}

// comment: UTF-8 byte order equals `LC_ALL=C sort` in inject-ontology.sh and does not depend on the locale.
function compareRelativePaths(projectRoot, a, b) {
  const bytes = (filePath) =>
    Buffer.from(relative(projectRoot, filePath).split(sep).join("/"), "utf8");
  return Buffer.compare(bytes(a), bytes(b));
}

function walkOntologyFiles(projectRoot) {
  const out = [];
  const stack = [projectRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (isLinkedGitWorktreeRoot(abs)) continue;
        stack.push(abs);
        continue;
      }
      if (entry.isFile() && isUnderOntologyDir(abs)) {
        out.push(abs);
      }
    }
  }
  return out.sort((a, b) => compareRelativePaths(projectRoot, a, b));
}

function newestArchivedHandoffs(handoffDir, limit) {
  if (limit <= 0) return [];
  const candidates = [];
  let entries;
  try {
    entries = readdirSync(handoffDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (
      !entry.name.endsWith(".md") ||
      entry.name === "active.md" ||
      entry.name === "draft.md"
    ) {
      continue;
    }
    const abs = join(handoffDir, entry.name);
    if (isInactiveHandoffArchive(abs)) continue;
    let mtime = 0;
    try {
      mtime = statSync(abs).mtimeMs;
    } catch {
      continue;
    }
    candidates.push({ abs, mtime });
  }
  return candidates
    .sort((a, b) => b.mtime - a.mtime || a.abs.localeCompare(b.abs))
    .slice(0, limit)
    .map((candidate) => candidate.abs);
}

function agentfilePath(projectRoot) {
  for (const rel of [
    "Agentfile",
    "agentfile.yaml",
    "agentfile.yml",
    ".anamnesis/agentfile.yaml",
  ]) {
    const candidate = join(projectRoot, rel);
    if (fileExists(candidate)) return candidate;
  }
  return "";
}

function integerSettingFromAgentfile(projectRoot, key) {
  const filePath = agentfilePath(projectRoot);
  if (!filePath) return undefined;
  const text = readFileSync(filePath, "utf8");
  const pattern = new RegExp(`^\\s*${key}\\s*:\\s*(\\d+)\\s*(?:#.*)?$`, "m");
  const match = text.match(pattern);
  return match ? Number.parseInt(match[1], 10) : undefined;
}

function systemGraphReadOrder(projectRoot) {
  const personal = join(projectRoot, ".anamnesis", "system_graph.yaml");
  const root = join(projectRoot, "system_graph.yaml");
  const filePath = agentfilePath(projectRoot);
  if (!filePath) return [root, personal];
  const text = readFileSync(filePath, "utf8");
  const pattern =
    /^\s*ontology_file\s*:\s*["']?\.anamnesis\/system_graph\.yaml["']?\s*(?:#.*)?$/m;
  return pattern.test(text) ? [personal, root] : [root, personal];
}

function nonnegativeInteger(value, fallback) {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value)
        ? Number.parseInt(value, 10)
        : Number.NaN;
  return Number.isInteger(numeric) && numeric >= 0 ? numeric : fallback;
}

function handoffRetentionPolicy(projectRoot) {
  return {
    maxWarmHandoffArchives: nonnegativeInteger(
      process.env.ANAMNESIS_MAX_WARM_HANDOFF_ARCHIVES ??
        integerSettingFromAgentfile(projectRoot, "max_warm_handoff_archives"),
      DEFAULT_MAX_WARM_HANDOFF_ARCHIVES,
    ),
  };
}

function activeHandoffArchiveRefs(activePath) {
  if (!fileExists(activePath)) return [];
  const refs = new Set();
  const lines = readFileSync(activePath, "utf8").split(/\r?\n/);
  let inOpenSection = false;
  const pattern =
    /\.anamnesis\/handoff\/(?!active\.md)(?!draft\.md)(?!drafts\/)[^`\s)]+\.md/g;
  for (const line of lines) {
    if (line === "## Current focus" || line === "## Active tasks") {
      inOpenSection = true;
      continue;
    }
    if (line.startsWith("## ")) {
      inOpenSection = false;
      continue;
    }
    if (!inOpenSection || !line.startsWith("- ")) continue;
    for (const match of line.matchAll(pattern)) {
      refs.add(match[0]);
    }
  }
  return [...refs].sort();
}

function archivePathFromRef(projectRoot, ref) {
  if (
    typeof ref !== "string" ||
    ref.includes("..") ||
    !ref.startsWith(".anamnesis/handoff/") ||
    !ref.endsWith(".md") ||
    ref.startsWith(".anamnesis/handoff/drafts/")
  ) {
    return "";
  }
  const abs = resolve(projectRoot, ref);
  if (abs !== projectRoot && !abs.startsWith(`${projectRoot}${sep}`)) return "";
  return abs;
}

function handoffFrontmatter(filePath) {
  if (!fileExists(filePath)) return {};
  const text = readFileSync(filePath, "utf8");
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return {};
  const out = {};
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const item = line.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.*?)\s*$/);
    if (!item) continue;
    out[item[1]] = item[2].replace(/^['"]|['"]$/g, "").trim();
  }
  return out;
}

function isInactiveHandoffArchive(filePath) {
  const frontmatter = handoffFrontmatter(filePath);
  const status = safeString(frontmatter.handoff_status).toLowerCase();
  const tier = safeString(frontmatter.retention_tier).toLowerCase();
  return (
    status === "closed" ||
    status === "deprecated" ||
    status === "superseded" ||
    tier === "cold" ||
    tier === "deprecated" ||
    safeString(frontmatter.superseded_by).length > 0
  );
}

function selectedHandoffArchives(projectRoot, activePath, handoffDir) {
  const policy = handoffRetentionPolicy(projectRoot);
  if (!fileExists(activePath)) {
    return newestArchivedHandoffs(
      handoffDir,
      policy.maxWarmHandoffArchives,
    );
  }
  return activeHandoffArchiveRefs(activePath)
    .map((ref) => archivePathFromRef(projectRoot, ref))
    .filter((filePath) => filePath && fileExists(filePath))
    .filter((filePath) => !isInactiveHandoffArchive(filePath));
}

function fileExists(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function dirExists(filePath) {
  try {
    return statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function pushFileSection(sections, projectRoot, title, filePath, budget) {
  if (!filePath || !fileExists(filePath) || budget.remaining <= 0) return;
  const rel = relative(projectRoot, filePath).split(sep).join("/");
  const body = readBoundedFile(filePath, budget.remaining);
  budget.remaining -= Buffer.byteLength(body, "utf8");
  sections.push([title ?? `--- ${rel} ---`, body.trimEnd()].join("\n"));
}

function sessionContextMode() {
  return process.env.ANAMNESIS_SESSION_CONTEXT_MODE === "full" ? "full" : "compact";
}

function fileStats(filePath) {
  const body = readFileSync(filePath, "utf8");
  return {
    bytes: Buffer.byteLength(body, "utf8"),
    lines: body.length === 0 ? 0 : body.split(/\r?\n/).length - (body.endsWith("\n") ? 1 : 0),
  };
}

function sourcePointer(projectRoot, filePath, label) {
  const rel = relative(projectRoot, filePath).split(sep).join("/");
  const stats = fileStats(filePath);
  const suffix = label ? `; ${label}` : "";
  return `- ${rel} (${stats.bytes} bytes, ${stats.lines} lines${suffix})`;
}

function activeHandoffSummary(activePath) {
  if (!fileExists(activePath)) return [];
  const lines = readFileSync(activePath, "utf8").split(/\r?\n/);
  const out = [];
  let inSummarySection = false;
  for (const line of lines) {
    if (line === "## Current focus" || line === "## Active tasks") {
      inSummarySection = true;
      continue;
    }
    if (line.startsWith("## ")) {
      inSummarySection = false;
      continue;
    }
    if (inSummarySection && line.startsWith("- ")) {
      out.push(line);
      if (out.length >= 12) break;
    }
  }
  return out;
}

// comment: keep this limit and marker equal to inject-ontology.sh and cli/src/core/invariant_digest.ts.
function clipDigestLine(text, location) {
  if (text.length <= MAX_DIGEST_LINE_CHARACTERS) return text;
  const characters = Array.from(text);
  if (characters.length <= MAX_DIGEST_LINE_CHARACTERS) return text;
  return `${characters.slice(0, MAX_DIGEST_LINE_CHARACTERS).join("")}… [truncated; full text: ${location}]`;
}

function invariantDigest(files, projectRoot, maxLines = 12) {
  const out = [];
  const pattern =
    /(must|never|always|invariant|rule|severity:\s*"?must|필수|금지|항상|절대)/i;
  for (const filePath of files) {
    if (!fileExists(filePath)) continue;
    const rel = relative(projectRoot, filePath).split(sep).join("/");
    const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      if (!pattern.test(line)) continue;
      out.push(`- ${rel}: ${clipDigestLine(line.trimStart(), `${rel}:${index + 1}`)}`);
      if (out.length >= maxLines) return out;
    }
  }
  return out;
}

function buildOntologySection(projectRoot, budget, mode = sessionContextMode()) {
  const ontologyFiles = walkOntologyFiles(projectRoot);
  const [preferredGraph, otherGraph] = systemGraphReadOrder(projectRoot);
  const systemGraph = fileExists(preferredGraph) ? preferredGraph : otherGraph;
  if (ontologyFiles.length === 0 && !fileExists(systemGraph)) return null;

  const sections = [
    [
      "=== anamnesis: ontology context ===",
      "",
      "Project ontology and invariants. Read exact source files before relying on relationships, paths, or operational rules.",
    ].join("\n"),
  ];
  if (mode !== "full") {
    sections.push("Mode: compact (set ANAMNESIS_SESSION_CONTEXT_MODE=full for full file injection)");
    sections.push("Source pointers:");
    if (fileExists(systemGraph)) {
      sections.push(sourcePointer(projectRoot, systemGraph, "user-managed top-level ontology"));
    }
    for (const filePath of ontologyFiles) {
      sections.push(sourcePointer(projectRoot, filePath, "managed ontology slice"));
    }
    const digest = invariantDigest(
      [fileExists(systemGraph) ? systemGraph : "", ...ontologyFiles].filter(Boolean),
      projectRoot,
    );
    sections.push("", "Invariant digest:");
    if (digest.length > 0) {
      sections.push(...digest);
    } else {
      sections.push("- (none detected; use source pointers for exact project context)");
    }
    sections.push(
      "",
      "Retrieval rule: read the exact source file before relying on an invariant, relationship, entity, path, or operational rule.",
      "Context query rule: for read and edit tasks, read already-identified original sources directly; an explicit path alone does not establish sufficient evidence. When required evidence is missing, unresolved, ambiguous, stale or insufficient, run `anamnesis context query \"<terms>\"` and read returned source_path/stable_ref before claiming or editing. Editing alone does not require a query. If retrieval is already required by the request or current evidence, batch that query with independent startup checks; do not add a preliminary directory scan or reread loaded instructions. Read newly returned sources after inspecting the query result.",
    );
    return sections.join("\n");
  }
  pushFileSection(
    sections,
    projectRoot,
    `--- ${relative(projectRoot, systemGraph).split(sep).join("/")} (user-managed) ---`,
    systemGraph,
    budget,
  );
  for (const filePath of ontologyFiles) {
    pushFileSection(
      sections,
      projectRoot,
      `--- ${relative(projectRoot, filePath).split(sep).join("/")} ---`,
      filePath,
      budget,
    );
  }
  return sections.join("\n\n");
}

function buildHandoffSection(projectRoot, budget, mode = sessionContextMode()) {
  const handoffDir = join(projectRoot, ".anamnesis", "handoff");
  if (!dirExists(handoffDir)) return null;

  const active = join(handoffDir, "active.md");
  const archives = selectedHandoffArchives(projectRoot, active, handoffDir);
  if (!fileExists(active) && archives.length === 0) return null;

  const sections = [
    [
      "=== anamnesis: handoff ===",
      "",
      "Previous-session handoff. Use active.md as the compact index; read active warm archive pointers for detail.",
      "Cold/deprecated archives are excluded from SessionStart.",
    ].join("\n"),
  ];
  if (mode !== "full") {
    sections.push("Mode: compact (set ANAMNESIS_SESSION_CONTEXT_MODE=full for full file injection)");
    sections.push("Source pointers:");
    if (fileExists(active)) sections.push(sourcePointer(projectRoot, active));
    for (const archive of archives) sections.push(sourcePointer(projectRoot, archive));
    const summary = activeHandoffSummary(active);
    if (summary.length > 0) {
      sections.push("", "Active task summary:", ...summary);
    }
    const retrieval = fileExists(active)
      ? archives.length > 0
        ? "Retrieval rule: read active.md and the referenced warm archive before continuing non-trivial in-flight work."
        : "Retrieval rule: read active.md before continuing non-trivial in-flight work; no warm archive is startup-active."
      : "Retrieval rule: read the referenced warm archive before continuing non-trivial in-flight work.";
    sections.push(
      "",
      retrieval,
      "Context query rule: for read and edit tasks, read already-identified original sources directly; an explicit path alone does not establish sufficient evidence. When required evidence is missing, unresolved, ambiguous, stale or insufficient, run `anamnesis context query \"<terms>\"` and read returned source_path/stable_ref before claiming or editing. Editing alone does not require a query. If retrieval is already required by the request or current evidence, batch that query with independent startup checks; do not add a preliminary directory scan or reread loaded instructions. Read newly returned sources after inspecting the query result.",
      "--- end of handoff ---",
    );
    return sections.join("\n");
  }
  pushFileSection(sections, projectRoot, `Source: ${relative(projectRoot, active).split(sep).join("/")}`, active, budget);
  for (const archive of archives) {
    const rel = relative(projectRoot, archive).split(sep).join("/");
    const label = fileExists(active)
      ? "active referenced archived handoff"
      : "warm archived handoff";
    pushFileSection(sections, projectRoot, `--- ${label}: ${rel} ---`, archive, budget);
  }
  sections.push("--- end of handoff ---");
  return sections.join("\n\n");
}

function buildWorkSection(projectRoot, payload) {
  if (payload.source !== "compact" || !validStableId(payload.session_id)) {
    return { context: null, systemMessage: null };
  }
  const executable = findExecutable(trustedExecutableRoot());
  if (!executable) return workFailure("executable_unavailable");
  const input = Buffer.from(
    `${JSON.stringify({
      source: "compact",
      session_id: payload.session_id,
    })}\n`,
    "utf8",
  );
  const result = spawnSync(
    executable,
    ["work", "hook-session-start", "--client", "codex", "--json"],
    {
      cwd: projectRoot,
      env: process.env,
      input,
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 64 * 1024,
      timeout: 10_000,
    },
  );
  if (isOlderCliWithoutCompaction(result)) {
    return { context: null, systemMessage: null };
  }
  if (result.error) {
    return workFailure(
      result.error.code === "ETIMEDOUT" ? "timeout" : "spawn_failed",
    );
  }
  if (result.status !== 0) return workFailure("command_failed");
  if (!Buffer.isBuffer(result.stdout)) return workFailure("malformed_result");
  try {
    const parsed = safeObject(JSON.parse(result.stdout.toString("utf8")));
    if (!isWorkHookResult(parsed)) return workFailure("malformed_result");
    return { context: parsed.context, systemMessage: null };
  } catch {
    return workFailure("malformed_result");
  }
}

function isOlderCliWithoutCompaction(result) {
  if (result.error || result.status !== 1 || !Buffer.isBuffer(result.stderr)) {
    return false;
  }
  const lines = result.stderr.toString("utf8").trimEnd().split(/\r?\n/u);
  return (
    lines[0] === "error: unknown 'work' subcommand: hook-session-start" &&
    lines[1]?.startsWith("usage: anamnesis work ") === true
  );
}

function isWorkHookResult(value) {
  const statuses = new Set([
    "unavailable",
    "not_due",
    "briefing_due",
    "capture_staged",
  ]);
  const reasons = new Set([
    "invalid_payload",
    "missing_stable_id",
    "cursor_unavailable",
    "capture_unavailable",
    "policy_off",
    "duplicate_boundary",
    "not_due",
    "briefing_due",
    "capture_staged",
  ]);
  return (
    value.schema_version === "anamnesis.work-hook-result.v1" &&
    statuses.has(value.status) &&
    reasons.has(value.reason) &&
    (value.context === null ||
      (typeof value.context === "string" &&
        value.context.length <= MAX_WORK_CONTEXT_CHARACTERS)) &&
    (value.cursor_id === null || typeof value.cursor_id === "string") &&
    (value.boundary_id === null || typeof value.boundary_id === "string")
  );
}

function workFailure(failureClass) {
  return {
    context: null,
    systemMessage: `[anamnesis] Work compact recovery failed (${failureClass}); SessionStart continued without Work context.`,
  };
}

// Compact recovery puts Work first and limits the lower-priority ontology and
// handoff preview. The byte ceiling is only a priority hint: host tokenization
// can still differ, so exact facts remain available through the emitted source
// pointers and normal context retrieval commands.
function boundedSupplementalContext(sections, mode, source) {
  const present = sections.filter(Boolean);
  if (present.length > 0) {
    present[0] = "[anamnesis] Native SessionStart completed built-in ontology and handoff discovery. Use the source pointers below; their manual fallback and native configuration inspection are unnecessary unless troubleshooting. Other hooks are separate.\n\n" + present[0];
  }
  const context = present.join("\n\n");
  if (mode === "full" || source !== "compact") return context;
  const bytes = Buffer.from(context, "utf8");
  if (bytes.length <= MAX_COMPACT_SUPPLEMENTAL_BYTES) return context;
  // Reserve a source-pointer prefix for every present section so a large
  // ontology cannot consume the handoff's entire discoverability budget.
  const sectionBudget = Math.floor(
    (MAX_COMPACT_SUPPLEMENTAL_BYTES - 2 * (present.length - 1)) / present.length,
  );
  return present.map((section) => boundedSection(section, sectionBudget)).join("\n\n");
}

function boundedSection(context, budget) {
  const bytes = Buffer.from(context, "utf8");
  if (bytes.length <= budget) return context;
  const marker = "\n\n[anamnesis: compact supplemental context truncated]";
  const available = Math.max(
    0,
    budget - Buffer.byteLength(marker, "utf8"),
  );
  const prefix = new TextDecoder("utf-8").decode(bytes.subarray(0, available), {
    stream: true,
  });
  return `${prefix}${marker}`;
}

async function main() {
  const payload = await readStdinJson();
  const projectRoot = projectRootFromPayload(payload);
  const mode = sessionContextMode();
  const budget = { remaining: MAX_TOTAL_BYTES };
  const work = buildWorkSection(projectRoot, payload);
  const supplemental = boundedSupplementalContext(
    [
      buildOntologySection(projectRoot, budget, mode),
      buildHandoffSection(projectRoot, budget, mode),
    ],
    mode,
    payload.source,
  );
  const sections = [work.context, supplemental].filter(Boolean);

  if (sections.length === 0 && !work.systemMessage) return;
  const response = {
    ...(sections.length === 0
      ? {}
      : {
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext: sections.join("\n\n"),
          },
        }),
    ...(work.systemMessage ? { systemMessage: work.systemMessage } : {}),
  };
  process.stdout.write(
    `${JSON.stringify(response)}\n`,
  );
}

main().catch((error) => {
  process.stderr.write(
    `[anamnesis] Codex SessionStart hook failed: ${
      error instanceof Error ? error.message : String(error)
    }\n`,
  );
});
