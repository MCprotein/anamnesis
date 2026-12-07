#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";

export const ANAMNESIS_HOOK_VERSION = "__ANAMNESIS_HOOK_VERSION__";
export const ANAMNESIS_HOOK_SHA = "__ANAMNESIS_HOOK_SHA__";
const MAX_STABLE_ID_LENGTH = 512;
const QUESTION_MARK = /[?？]/u;
const SECTION_START = /^checkpoint\s*:/u;
const ENABLED_OFF = /(^|[\s{,])enabled\s*:\s*false\b/mu;
const STOP_CONTINUE_ON = /(^|[\s{,])stop_continue\s*:\s*true\b/mu;
const AGENTFILE_NAMES = [
  "Agentfile",
  "agentfile.yaml",
  "agentfile.yml",
  ".anamnesis/agentfile.yaml",
];
const HookEvent = { PostToolBatch: "post-tool-batch", Stop: "stop" };
const PROJECT_HOOKS = {
  [HookEvent.PostToolBatch]: "work-post-tool-batch.mjs",
  [HookEvent.Stop]: "work-checkpoint-stop.mjs",
};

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

function canonical(target) {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

function anamnesisHome() {
  return process.env.ANAMNESIS_HOME
    ? resolve(process.env.ANAMNESIS_HOME)
    : join(homedir(), ".anamnesis");
}

function readText(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function userCheckpointSection() {
  const text = readText(join(anamnesisHome(), "settings.yaml"));
  if (text === null) return null;
  const lines = text.split("\n").filter((line) => !/^\s*#/u.test(line));
  const start = lines.findIndex((line) => SECTION_START.test(line));
  if (start < 0) return null;
  const section = [lines[start].replace(SECTION_START, "")];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && !/^\s/u.test(line)) break;
    section.push(line);
  }
  return section.join("\n");
}

function checkpointOffByEnv() {
  return (process.env.ANAMNESIS_CHECKPOINT ?? "").trim().toLowerCase() === "off";
}

function projectHookRegistered(roots, event) {
  const name = PROJECT_HOOKS[event];
  return roots.some((root) =>
    ["settings.json", "settings.local.json"].some((file) =>
      (readText(join(root, ".claude", file)) ?? "").includes(name),
    ),
  );
}

function homeRoots() {
  const roots = new Set();
  const home = canonical(homedir());
  if (home) roots.add(home);
  const anamnesis = anamnesisHome();
  if (basename(anamnesis) === ".anamnesis") {
    const parent = canonical(dirname(anamnesis));
    if (parent) roots.add(parent);
  }
  return roots;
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

function outsideStateRoot(real) {
  return join(
    anamnesisHome(),
    "sessions",
    createHash("sha256").update(real, "utf8").digest("hex"),
  );
}

function checkpointStateRoot(projectRoot) {
  const real = canonical(projectRoot);
  if (!real) return null;
  const homes = homeRoots();
  if (findGitMarker(real)) {
    const git = spawnSync(
      "git",
      ["-C", real, "worktree", "list", "--porcelain", "-z"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 500 },
    );
    if (git.error || git.status !== 0) return null;
    const first = git.stdout
      .split("\0")
      .find((entry) => entry.startsWith("worktree "))
      ?.slice("worktree ".length);
    const primary = first ? canonical(first) : null;
    if (!primary) return null;
    return homes.has(primary) ? outsideStateRoot(real) : join(primary, ".anamnesis");
  }
  const marked =
    existsSync(join(real, ".anamnesis")) ||
    AGENTFILE_NAMES.some((name) => existsSync(join(real, name)));
  return !homes.has(real) && marked
    ? join(real, ".anamnesis")
    : outsideStateRoot(real);
}

function sessionDigest(sessionId) {
  return createHash("sha256")
    .update(`claude\0${sessionId}`, "utf8")
    .digest("hex");
}

function checkpointMayBeDue(projectRoot, sessionId) {
  const stateRoot = checkpointStateRoot(projectRoot);
  if (!stateRoot) return true;
  let state;
  try {
    state = JSON.parse(
      readFileSync(
        join(stateRoot, "checkpoints", `session-${sessionDigest(sessionId)}.json`),
        "utf8",
      ),
    );
  } catch {
    return true;
  }
  const nextProbe = Date.parse(state?.next_probe_at);
  const checkedAt = Date.parse(state?.checked_at);
  if (!Number.isFinite(nextProbe) || !Number.isFinite(checkedAt)) return true;
  if (Date.now() >= nextProbe) return true;
  return [
    join(anamnesisHome(), "settings.yaml"),
    ...AGENTFILE_NAMES.map((name) => join(projectRoot, name)),
  ].some((file) => {
    try {
      return statSync(file).mtimeMs > checkedAt;
    } catch {
      return false;
    }
  });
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
  return isExecutable(local) ? local : "";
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

function lastParagraphAsks(message) {
  const paragraphs = safeString(message).trimEnd().split(/\n[ \t]*\n/u);
  return QUESTION_MARK.test(paragraphs[paragraphs.length - 1] ?? "");
}

function childEnv() {
  const env = { ...process.env, NO_COLOR: "1" };
  delete env.FORCE_COLOR;
  return env;
}

function runCli(projectRoot, args, envelope, timeout) {
  const executable = findExecutable(projectRoot);
  if (!executable) return "";
  const result = spawnSync(executable, args, {
    cwd: projectRoot,
    env: childEnv(),
    input: Buffer.from(`${JSON.stringify(envelope)}\n`, "utf8"),
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 1024 * 1024,
    timeout,
  });
  if (result.error || result.status !== 0) return "";
  return Buffer.isBuffer(result.stdout) ? result.stdout.toString("utf8") : "";
}

function postToolBatch(payload, projectRoot) {
  if (!validStableId(payload.prompt_id)) return;
  if (!checkpointMayBeDue(projectRoot, payload.session_id)) return;
  const context = runCli(
    projectRoot,
    ["checkpoint", "hook-post-tool-batch", "--client", "claude-code"],
    { session_id: payload.session_id, prompt_id: payload.prompt_id, events: [] },
    35_000,
  );
  if (!context) return;
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PostToolBatch",
        additionalContext: context,
      },
    })}\n`,
  );
}

function stop(payload, projectRoot, section) {
  if (payload.stop_hook_active === true) return;
  if (lastParagraphAsks(payload.last_assistant_message)) return;
  if (!STOP_CONTINUE_ON.test(section)) return;
  const reason = runCli(
    projectRoot,
    ["checkpoint", "hook-stop", "--client", "claude-code"],
    {
      session_id: payload.session_id,
      ...(validStableId(payload.prompt_id) ? { prompt_id: payload.prompt_id } : {}),
      stop_hook_active: false,
      ends_with_question: false,
    },
    20_000,
  ).trim();
  if (!reason) return;
  process.stdout.write(`${JSON.stringify({ decision: "block", reason })}\n`);
}

async function main() {
  const payload = await readPayload();
  const event = process.argv[2];
  if (event !== HookEvent.PostToolBatch && event !== HookEvent.Stop) return;
  if (checkpointOffByEnv()) return;
  const section = userCheckpointSection();
  if (section === null || ENABLED_OFF.test(section)) return;
  if (Object.hasOwn(payload, "agent_id")) return;
  if (!validStableId(payload.session_id)) return;
  const projectRoot = resolve(
    safeString(payload.cwd).trim() ||
      process.env.CLAUDE_PROJECT_DIR ||
      process.cwd(),
  );
  const roots = [projectRoot, process.env.CLAUDE_PROJECT_DIR]
    .filter((root) => typeof root === "string" && root.length > 0)
    .map((root) => resolve(root));
  if (projectHookRegistered([...new Set(roots)], event)) return;
  if (event === HookEvent.Stop) stop(payload, projectRoot, section);
  else postToolBatch(payload, projectRoot);
}

main().catch(() => {});
