#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";

const MAX_STABLE_ID_LENGTH = 512;
const MAX_TRANSCRIPT_PATH_LENGTH = 4096;
const STOP_CONTINUE_ON = /(^|[\s{,])stop_continue\s*:\s*true\b/m;
const QUESTION_MARK = /[?？]/u;
const BRIEFING_MARKER =
  /^[ \t ﻿`*_#>+-]*(\d+[.)][ \t ]*)?[`*_]*\[checkpoint\]/iu;
const CODE_FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const INDENTED_CODE = /^( {4}|\t)[ \t]*(?![ \t]|[-*+>]|\d+[.)])/u;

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

// comment: only the user layer can turn on stop_continue; a text match skips the CLI launch and the CLI validates the policy.
function stopContinueConfigured() {
  const home = process.env.ANAMNESIS_HOME
    ? resolve(process.env.ANAMNESIS_HOME)
    : join(homedir(), ".anamnesis");
  try {
    const text = readFileSync(join(home, "settings.yaml"), "utf8")
      .split("\n")
      .filter((line) => !/^\s*#/u.test(line))
      .join("\n");
    return STOP_CONTINUE_ON.test(text);
  } catch {
    return false;
  }
}

function lastParagraphAsks(message) {
  const paragraphs = safeString(message).trimEnd().split(/\n[ \t]*\n/u);
  return QUESTION_MARK.test(paragraphs[paragraphs.length - 1] ?? "");
}

function hasBriefingMarker(message) {
  let fence = null;
  for (const line of message.split(/\r?\n/u)) {
    const match = CODE_FENCE.exec(line);
    if (fence === null) {
      if (match && !(match[1][0] === "`" && match[2].includes("`"))) {
        fence = match[1];
        continue;
      }
      if (!INDENTED_CODE.test(line) && BRIEFING_MARKER.test(line)) return true;
      continue;
    }
    if (
      match &&
      match[1][0] === fence[0] &&
      match[1].length >= fence.length &&
      match[2].trim() === ""
    ) {
      fence = null;
    }
  }
  return false;
}

// comment: only the main transcript of this session is accepted, so the CLI never reads another file; its content stays out of this envelope.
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
  if (lastParagraphAsks(payload.last_assistant_message)) return;
  if (!stopContinueConfigured()) return;
  const projectRoot = resolve(
    safeString(payload.cwd).trim() ||
      process.env.CLAUDE_PROJECT_DIR ||
      process.cwd(),
  );
  const executable = findExecutable(trustedExecutableRoot());
  if (!executable) return;
  const transcriptPath = sessionTranscriptPath(payload);
  const envelope = {
    session_id: payload.session_id,
    ...(validStableId(payload.prompt_id) ? { prompt_id: payload.prompt_id } : {}),
    stop_hook_active: false,
    ends_with_question: false,
    ...(typeof payload.last_assistant_message === "string"
      ? { briefing_present: hasBriefingMarker(payload.last_assistant_message) }
      : {}),
    ...(transcriptPath ? { checkpoint_transcript_path: transcriptPath } : {}),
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
