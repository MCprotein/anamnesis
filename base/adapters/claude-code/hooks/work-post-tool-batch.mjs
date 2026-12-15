#!/usr/bin/env node
// anamnesis Work safe-boundary hook for Claude Code PostToolBatch.
//
// Privacy boundary: tool input/output, transcript content, prompts, and
// arbitrary fields never cross this adapter; only a derived
// checkpoint_only_batch flag is sent for Bash commands. The checkpoint CLI gets
// the transcript path (never its content) and keeps only counts and agent
// names. A batch containing a top-level agent_id is a subagent-internal
// boundary and is ignored.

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
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  resolve,
} from "node:path";

const EVENT = "PostToolBatch";
const MAX_STABLE_ID_LENGTH = 512;
const MAX_TRANSCRIPT_PATH_LENGTH = 4096;
const AGENTFILE_NAMES = [
  "Agentfile",
  "agentfile.yaml",
  "agentfile.yml",
  ".anamnesis/agentfile.yaml",
];
const CHECKPOINT_KEY = /(^|[\s{,])checkpoint\s*:/m;
const SUPPORTED_TOOLS = new Set([
  "Bash",
  "Edit",
  "Write",
  "NotebookEdit",
  "Agent",
]);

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
    if (!entry || !isAbsolute(entry)) continue;
    const candidate = join(entry, name);
    if (isExecutable(candidate)) return candidate;
  }
  return "";
}

// comment: payload.cwd may be outside the project; a local CLI comes only from CLAUDE_PROJECT_DIR.
function trustedExecutableRoot() {
  const dir = process.env.CLAUDE_PROJECT_DIR ?? "";
  return dir && isAbsolute(dir) ? resolve(dir) : "";
}

function findExecutable(trustedRoot) {
  const explicit = process.env.ANAMNESIS_BIN ?? "";
  if (explicit && isAbsolute(explicit) && isExecutable(explicit)) return explicit;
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
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  try {
    return safeObject(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    return {};
  }
}

function sanitizedEnvelope(payload) {
  if (Object.hasOwn(payload, "agent_id")) return null;
  if (
    !validStableId(payload.session_id) ||
    !validStableId(payload.prompt_id)
  ) {
    return null;
  }
  const toolCalls = Array.isArray(payload.tool_calls) ? payload.tool_calls : [];
  const events = [];
  for (const rawEvent of toolCalls) {
    const event = safeObject(rawEvent);
    const toolName = safeString(event.tool_name);
    if (!SUPPORTED_TOOLS.has(toolName)) continue;
    if (!validStableId(event.tool_use_id)) return null;
    events.push({ tool_name: toolName, tool_use_id: event.tool_use_id });
  }
  return {
    session_id: payload.session_id,
    prompt_id: payload.prompt_id,
    events,
  };
}

// comment: a checkpoint command (for example a new wait) is not a re-check of the check items, so it must not count as evidence.
const CHECKPOINT_COMMAND =
  /^(?:\S*\/)?(?:anamnesis|npx\s+(?:-y\s+)?(?:@mcprotein\/)?anamnesis|node\s+\S*\/index\.js|npx\s+tsx\s+\S*\/index\.ts)\s+checkpoint(?:\s|$)/u;
const SHELL_CONTROL = /[;&|<>`\n\r]|\$\(/u;

function checkpointCommand(command) {
  const text = safeString(command).trim();
  return (
    text.length > 0 &&
    !SHELL_CONTROL.test(text) &&
    CHECKPOINT_COMMAND.test(text)
  );
}

function checkpointOnlyBatch(payload) {
  const toolCalls = Array.isArray(payload.tool_calls) ? payload.tool_calls : [];
  return (
    toolCalls.length > 0 &&
    toolCalls.every((rawEvent) => {
      const event = safeObject(rawEvent);
      return (
        event.tool_name === "Bash" &&
        checkpointCommand(safeObject(event.tool_input).command)
      );
    })
  );
}

// comment: only the main transcript of this session is accepted, so the CLI never reads another file.
function sessionTranscriptPath(payload) {
  const value = payload.transcript_path;
  if (
    typeof value !== "string" ||
    value.length > MAX_TRANSCRIPT_PATH_LENGTH ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    !isAbsolute(value) ||
    basename(value) !== `${payload.session_id}.jsonl`
  ) {
    return null;
  }
  return value;
}

function policyFiles(projectRoot) {
  const home = process.env.ANAMNESIS_HOME
    ? resolve(process.env.ANAMNESIS_HOME)
    : join(homedir(), ".anamnesis");
  return [
    join(home, "settings.yaml"),
    ...AGENTFILE_NAMES.map((name) => join(projectRoot, name)),
  ];
}

// comment: a text match only skips the CLI launch; the CLI parses and validates the policy.
function checkpointConfigured(projectRoot) {
  return policyFiles(projectRoot).some((file) => {
    try {
      return CHECKPOINT_KEY.test(readFileSync(file, "utf8"));
    } catch {
      return false;
    }
  });
}

// comment: a report check of this turn waits for a later tool batch, so the CLI must run once to record it.
function reportCheckWaitsForTool(stateRoot, envelope) {
  try {
    const pending = JSON.parse(
      readFileSync(
        join(
          stateRoot,
          "checkpoints",
          `briefing-${sessionDigest(envelope.session_id)}.json`,
        ),
        "utf8",
      ),
    );
    const turn = `sha256:${createHash("sha256").update(envelope.prompt_id, "utf8").digest("hex")}`;
    return pending?.tool_after_injection === false && pending?.turn === turn;
  } catch {
    return false;
  }
}

function checkpointMayBeDue(projectRoot, envelope) {
  const stateRoot = canonicalStateRoot(projectRoot);
  if (!stateRoot) return true;
  if (reportCheckWaitsForTool(stateRoot, envelope)) return true;
  let state;
  try {
    state = JSON.parse(
      readFileSync(
        join(
          stateRoot,
          "checkpoints",
          `session-${sessionDigest(envelope.session_id)}.json`,
        ),
        "utf8",
      ),
    );
  } catch {
    return true;
  }
  const now = Date.now();
  const nextProbe = Date.parse(state?.next_probe_at);
  const checkedAt = Date.parse(state?.checked_at);
  if (!Number.isFinite(nextProbe) || !Number.isFinite(checkedAt)) return true;
  if (now >= nextProbe) return true;
  return policyFiles(projectRoot).some((file) => {
    try {
      return statSync(file).mtimeMs > checkedAt;
    } catch {
      return false;
    }
  });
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
  // An explicit executable is an operator/test override; let the CLI decide.
  if (process.env.ANAMNESIS_BIN) return true;
  const stateRoot = canonicalStateRoot(projectRoot);
  if (!stateRoot) return true;
  return existsSync(
    join(stateRoot, "work-cursors", `hook_${sessionDigest(sessionId)}.yaml`),
  );
}

function sessionDigest(sessionId) {
  return createHash("sha256")
    .update(`claude\0${sessionId}`, "utf8")
    .digest("hex");
}

function childEnv() {
  const env = { ...process.env, NO_COLOR: "1" };
  delete env.FORCE_COLOR;
  return env;
}

function writeContext(stdout) {
  if (stdout.length === 0) return;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: EVENT,
        additionalContext: stdout.toString("utf8"),
      },
    }) + "\n",
  );
}

function failOpen() {}

async function main() {
  const payload = await readPayload();
  const envelope = sanitizedEnvelope(payload);
  if (!envelope) return;
  const projectRoot = resolve(
    safeString(payload.cwd).trim() ||
      process.env.CLAUDE_PROJECT_DIR ||
      process.env.CODEX_PROJECT_DIR ||
      process.cwd(),
  );
  const workNeeded =
    envelope.events.length > 0 &&
    sessionCursorMayExist(projectRoot, envelope.session_id);
  const checkpointNeeded =
    checkpointConfigured(projectRoot) &&
    checkpointMayBeDue(projectRoot, envelope);
  if (!workNeeded && !checkpointNeeded) return;
  const executable = findExecutable(trustedExecutableRoot());
  if (!executable) {
    failOpen();
    return;
  }
  const args = checkpointNeeded
    ? ["checkpoint", "hook-post-tool-batch", "--client", "claude-code"]
    : ["work", "hook-post-tool-use", "--client", "claude-code"];
  const transcriptPath = checkpointNeeded
    ? sessionTranscriptPath(payload)
    : null;
  const forwarded = {
    ...envelope,
    events: workNeeded ? envelope.events : [],
    ...(checkpointNeeded ? { checkpoint_tool_tracking: true } : {}),
    ...(transcriptPath ? { checkpoint_transcript_path: transcriptPath } : {}),
    ...(checkpointNeeded && checkpointOnlyBatch(payload)
      ? { checkpoint_only_batch: true }
      : {}),
  };
  const result = spawnSync(
    executable,
    args,
    {
      cwd: projectRoot,
      env: childEnv(),
      input: Buffer.from(`${JSON.stringify(forwarded)}\n`, "utf8"),
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 8 * 1024 * 1024,
      timeout: 35_000,
    },
  );
  if (result.error || result.status !== 0) {
    failOpen();
    return;
  }
  writeContext(Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0));
}

main().catch(() => failOpen());
