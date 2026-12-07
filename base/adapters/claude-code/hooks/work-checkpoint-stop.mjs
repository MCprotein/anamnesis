#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";

const MAX_STABLE_ID_LENGTH = 512;
const AGENTFILE_NAMES = [
  "Agentfile",
  "agentfile.yaml",
  "agentfile.yml",
  ".anamnesis/agentfile.yaml",
];
const CHECKPOINT_KEY = /(^|[\s{,])checkpoint\s*:/m;
const QUESTION_END = /[?？]$/u;

function isExecutable(candidate) {
  if (!candidate) return false;
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function safeObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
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

function findOnPath(name) {
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    if (!entry) continue;
    const candidate = join(entry, name);
    if (isExecutable(candidate)) return candidate;
  }
  return "";
}

function findExecutable(projectRoot) {
  const explicit = process.env.ANAMNESIS_BIN ?? "";
  if (explicit && isAbsolute(explicit) && isExecutable(explicit)) return explicit;
  const fromPath = findOnPath("anamnesis");
  if (fromPath) return fromPath;
  const local = join(projectRoot, "node_modules", ".bin", "anamnesis");
  if (isExecutable(local)) return local;
  const checkout = join(projectRoot, "cli", "dist", "index.js");
  try {
    const packageJson = JSON.parse(
      readFileSync(join(projectRoot, "package.json"), "utf8"),
    );
    if (packageJson?.name === "@mcprotein/anamnesis" && isExecutable(checkout)) {
      return checkout;
    }
  } catch {
    return "";
  }
  return "";
}

async function readPayload() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  try {
    return safeObject(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    return {};
  }
}

function findGitMarker(start) {
  let current = start;
  while (true) {
    if (existsSync(join(current, ".git"))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function canonicalStateRoot(projectRoot) {
  if (!findGitMarker(projectRoot)) {
    try {
      return join(realpathSync(projectRoot), ".anamnesis");
    } catch {
      return null;
    }
  }
  const git = spawnSync(
    "git",
    ["-C", projectRoot, "worktree", "list", "--porcelain", "-z"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 500 },
  );
  if (!git.error && git.status === 0) {
    const first = git.stdout
      .split("\0")
      .find((entry) => entry.startsWith("worktree "))
      ?.slice("worktree ".length);
    return first ? join(realpathSync(first), ".anamnesis") : null;
  }
  return null;
}

function sessionCursorMayExist(projectRoot, sessionId) {
  if (process.env.ANAMNESIS_BIN) return true;
  const stateRoot = canonicalStateRoot(projectRoot);
  if (!stateRoot) return true;
  const digest = createHash("sha256")
    .update(`claude\0${sessionId}`, "utf8")
    .digest("hex");
  return existsSync(join(stateRoot, "work-cursors", `hook_${digest}.yaml`));
}

// comment: a text match only skips the CLI launch; the CLI parses and validates the policy.
function checkpointConfigured(projectRoot) {
  const home = process.env.ANAMNESIS_HOME
    ? resolve(process.env.ANAMNESIS_HOME)
    : join(homedir(), ".anamnesis");
  return [
    join(home, "policy.yaml"),
    ...AGENTFILE_NAMES.map((name) => join(projectRoot, name)),
  ].some((file) => {
    try {
      return CHECKPOINT_KEY.test(readFileSync(file, "utf8"));
    } catch {
      return false;
    }
  });
}

function childEnv() {
  const env = { ...process.env, NO_COLOR: "1" };
  delete env.FORCE_COLOR;
  return env;
}

async function main() {
  const payload = await readPayload();
  if (Object.hasOwn(payload, "agent_id")) return;
  if (payload.stop_hook_active === true) return;
  if (!validStableId(payload.session_id)) return;
  if (QUESTION_END.test(safeString(payload.last_assistant_message).trimEnd())) {
    return;
  }
  const projectRoot = resolve(
    safeString(payload.cwd).trim() ||
      process.env.CLAUDE_PROJECT_DIR ||
      process.cwd(),
  );
  if (!checkpointConfigured(projectRoot)) return;
  if (!sessionCursorMayExist(projectRoot, payload.session_id)) return;
  const executable = findExecutable(projectRoot);
  if (!executable) return;
  const envelope = {
    session_id: payload.session_id,
    ...(validStableId(payload.prompt_id) ? { prompt_id: payload.prompt_id } : {}),
    stop_hook_active: false,
    ends_with_question: false,
  };
  const result = spawnSync(
    executable,
    ["checkpoint", "hook-stop", "--client", "claude-code"],
    {
      cwd: projectRoot,
      env: childEnv(),
      input: Buffer.from(`${JSON.stringify(envelope)}\n`, "utf8"),
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 1024 * 1024,
      timeout: 20_000,
    },
  );
  if (result.error || result.status !== 0) return;
  const reason = Buffer.isBuffer(result.stdout)
    ? result.stdout.toString("utf8").trim()
    : "";
  if (!reason) return;
  process.stdout.write(`${JSON.stringify({ decision: "block", reason })}\n`);
}

main().catch(() => {});
