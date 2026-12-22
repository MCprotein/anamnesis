#!/usr/bin/env node
// anamnesis Work recovery hook for Claude Code SessionStart (source: compact).
//
// Unchanged Work is briefed once, so a compaction can drop that briefing from
// the context. This hook restores it once, read-only, for a linked session.
//
// Privacy boundary: only source and session_id cross this adapter. The
// transcript path and other fields never do. Every failure is silent.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";

const MAX_STABLE_ID_LENGTH = 512;
const MAX_CONTEXT_CHARACTERS = 8_000;

function isExecutable(candidate) {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function validStableId(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_STABLE_ID_LENGTH &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

function findOnPath(name) {
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    if (!entry || !isAbsolute(entry)) continue;
    const candidate = join(entry, name);
    if (isExecutable(candidate)) return candidate;
  }
  return "";
}

// comment: payload.cwd may be outside the project; a local CLI comes only from CLAUDE_PROJECT_DIR.
function findExecutable() {
  const explicit = process.env.ANAMNESIS_BIN ?? "";
  if (isAbsolute(explicit) && isExecutable(explicit)) return explicit;
  const fromPath = findOnPath("anamnesis");
  if (fromPath) return fromPath;
  const dir = process.env.CLAUDE_PROJECT_DIR ?? "";
  if (!isAbsolute(dir)) return "";
  const root = resolve(dir);
  const local = join(root, "node_modules", ".bin", "anamnesis");
  if (isExecutable(local)) return local;
  const checkout = join(root, "cli", "dist", "index.js");
  try {
    const packageJson = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    );
    if (packageJson?.name === "@mcprotein/anamnesis" && isExecutable(checkout)) {
      return checkout;
    }
  } catch {
    // Source-checkout fallback is optional.
  }
  return "";
}

async function readPayload() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}

function insideGit(start) {
  for (let current = start; ; current = dirname(current)) {
    if (existsSync(join(current, ".git"))) return true;
    if (dirname(current) === current) return false;
  }
}

function canonicalStateRoot(projectRoot) {
  if (!insideGit(projectRoot)) {
    return join(realpathSync(projectRoot), ".anamnesis");
  }
  const git = spawnSync(
    "git",
    ["-C", projectRoot, "worktree", "list", "--porcelain", "-z"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 500 },
  );
  if (git.error || git.status !== 0) return null;
  const first = git.stdout
    .split("\0")
    .find((entry) => entry.startsWith("worktree "))
    ?.slice("worktree ".length);
  return first ? join(realpathSync(first), ".anamnesis") : null;
}

function sessionCursorMayExist(projectRoot, sessionId) {
  // An explicit executable is an operator/test override; let the CLI decide.
  if (process.env.ANAMNESIS_BIN) return true;
  const stateRoot = canonicalStateRoot(projectRoot);
  if (!stateRoot) return true;
  const digest = createHash("sha256")
    .update(`claude\0${sessionId}`, "utf8")
    .digest("hex");
  return existsSync(join(stateRoot, "work-cursors", `hook_${digest}.yaml`));
}

async function main() {
  const payload = await readPayload();
  if (payload.source !== "compact" || Object.hasOwn(payload, "agent_id")) return;
  if (!validStableId(payload.session_id)) return;
  const cwd = typeof payload.cwd === "string" ? payload.cwd.trim() : "";
  const projectRoot = resolve(
    cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd(),
  );
  if (!sessionCursorMayExist(projectRoot, payload.session_id)) return;
  const executable = findExecutable();
  if (!executable) return;
  const env = { ...process.env, NO_COLOR: "1" };
  delete env.FORCE_COLOR;
  const result = spawnSync(
    executable,
    ["work", "hook-session-start", "--client", "claude-code"],
    {
      cwd: projectRoot,
      env,
      input: `${JSON.stringify({ source: "compact", session_id: payload.session_id })}\n`,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
    },
  );
  if (result.error || result.status !== 0) return;
  const context = result.stdout.trim();
  if (!context || context.length > MAX_CONTEXT_CHARACTERS) return;
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: context,
      },
    })}\n`,
  );
}

main().catch(() => {});
