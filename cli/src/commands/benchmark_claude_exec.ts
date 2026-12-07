import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import {
	type ClaudeStreamSummary,
	claudeStreamToCodexJsonl,
} from "./benchmark_claude_stream.js";

export const ClaudeToolProfile = {
	ReadOnly: "read-only",
	WorkspaceWrite: "workspace-write",
} as const;

export type ClaudeToolProfileId =
	(typeof ClaudeToolProfile)[keyof typeof ClaudeToolProfile];

const TOOLS_BY_PROFILE: Record<ClaudeToolProfileId, readonly string[]> = {
	[ClaudeToolProfile.ReadOnly]: ["Bash", "Read", "Glob", "Grep"],
	[ClaudeToolProfile.WorkspaceWrite]: [
		"Bash",
		"Read",
		"Glob",
		"Grep",
		"Edit",
		"Write",
	],
};

export const ClaudeEffort = {
	Low: "low",
	Medium: "medium",
	High: "high",
	XHigh: "xhigh",
	Max: "max",
} as const;

const CLAUDE_EFFORTS: readonly string[] = Object.values(ClaudeEffort);

const SECRET_ENV = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
const REDACTED = "[redacted]";

const PASSTHROUGH_ENV = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TMPDIR",
	"SHELL",
	"CLAUDE_CONFIG_DIR",
	"CLAUDE_CODE_OAUTH_TOKEN",
	"ANTHROPIC_API_KEY",
	"ANAMNESIS_HOME",
	"ANAMNESIS_STATE_HOME",
] as const;

export const CLAUDE_BIN_ENV = "ANAMNESIS_BENCH_CLAUDE_BIN";
export const DEFAULT_CLAUDE_TIMEOUT_MS = 10 * 60 * 1000;
const KILL_GRACE_MS = 5_000;
const MAX_STDOUT_BYTES = 64 * 1024 * 1024;
const STDERR_TAIL_CHARS = 1_000;

export interface ClaudeExecRequest {
	cwd: string;
	model: string;
	prompt: string;
	outputSchemaPath?: string;
	effort?: string;
	toolProfile: ClaudeToolProfileId;
	claudeBin?: string;
	timeoutMs?: number;
	parentEnv?: NodeJS.ProcessEnv;
	extraEnv?: Record<string, string>;
	signal?: AbortSignal;
	rawStreamPath?: string;
}

export interface ClaudeExecResponse {
	status: number | null;
	stdout: string;
	stderr: string;
	elapsedMs: number;
	timedOut: boolean;
	claude: ClaudeStreamSummary;
}

export function claudeBinary(request: Pick<ClaudeExecRequest, "claudeBin" | "parentEnv">): string {
	const env = request.parentEnv ?? process.env;
	return request.claudeBin ?? env[CLAUDE_BIN_ENV] ?? "claude";
}

export function buildClaudeExecArgs(request: ClaudeExecRequest): string[] {
	const tools = TOOLS_BY_PROFILE[request.toolProfile].join(",");
	const args = [
		"-p",
		"--model",
		request.model,
		"--output-format",
		"stream-json",
		"--verbose",
		"--no-session-persistence",
		"--strict-mcp-config",
		"--setting-sources",
		"project",
		"--disable-slash-commands",
		"--permission-mode",
		"dontAsk",
		"--tools",
		tools,
		"--allowedTools",
		tools,
	];
	if (request.outputSchemaPath !== undefined) {
		const { $schema: _dialect, ...schema } = JSON.parse(
			fs.readFileSync(request.outputSchemaPath, "utf8"),
		) as Record<string, unknown>;
		// comment: Claude Code rejects a draft 2020-12 "$schema" URI ("no schema with key or ref"); the remaining keywords are dialect-neutral.
		args.push("--json-schema", JSON.stringify(schema));
	}
	if (request.effort !== undefined) {
		if (!CLAUDE_EFFORTS.includes(request.effort)) {
			throw new Error(
				`unsupported Claude effort ${request.effort}; use one of: ${CLAUDE_EFFORTS.join(", ")}`,
			);
		}
		args.push("--effort", request.effort);
	}
	return args;
}

export function claudeExecEnv(
	parentEnv: NodeJS.ProcessEnv,
	extraEnv: Record<string, string> = {},
	isolatedConfigDir?: string,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const key of PASSTHROUGH_ENV) {
		const value = parentEnv[key];
		if (value !== undefined) env[key] = value;
	}
	if (env.CLAUDE_CODE_OAUTH_TOKEN !== undefined) {
		delete env.ANTHROPIC_API_KEY;
	}
	if (isolatedConfigDir !== undefined) {
		env.CLAUDE_CONFIG_DIR = isolatedConfigDir;
	}
	env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
	env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
	env.DISABLE_AUTOUPDATER = "1";
	return { ...env, ...extraEnv };
}

interface PreparedLaunch {
	bin: string;
	args: string[];
	env: NodeJS.ProcessEnv;
	cleanup: () => void;
}

function prepareLaunch(request: ClaudeExecRequest): PreparedLaunch {
	const parentEnv = request.parentEnv ?? process.env;
	const args = buildClaudeExecArgs(request);
	// comment: a token-authenticated call does not need the keychain, so it gets a fresh config dir that no other call shares.
	const isolatedConfigDir =
		parentEnv.CLAUDE_CODE_OAUTH_TOKEN !== undefined
			? fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-claude-config-"))
			: undefined;
	return {
		bin: claudeBinary(request),
		args,
		env: claudeExecEnv(parentEnv, request.extraEnv, isolatedConfigDir),
		cleanup: () => {
			if (isolatedConfigDir !== undefined) {
				fs.rmSync(isolatedConfigDir, { recursive: true, force: true });
			}
		},
	};
}

export function runClaudeExecSync(request: ClaudeExecRequest): ClaudeExecResponse {
	assertPosix();
	const started = performance.now();
	const timeoutMs = request.timeoutMs ?? DEFAULT_CLAUDE_TIMEOUT_MS;
	const launch = prepareLaunch(request);
	try {
		const result = spawnSync(launch.bin, launch.args, {
			cwd: request.cwd,
			env: launch.env,
			encoding: "utf8",
			input: request.prompt,
			maxBuffer: MAX_STDOUT_BYTES,
			timeout: timeoutMs,
			killSignal: "SIGKILL",
		});
		const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
		const timedOut = errorCode === "ETIMEDOUT";
		return finishResponse(
			request,
			result.error ? null : result.status,
			result.stdout ?? "",
			result.stderr ?? "",
			performance.now() - started,
			timedOut,
			errorCode === "ENOBUFS",
		);
	} finally {
		launch.cleanup();
	}
}

export function runClaudeExecAsync(
	request: ClaudeExecRequest,
): Promise<ClaudeExecResponse> {
	assertPosix();
	return new Promise((resolve) => {
		const started = performance.now();
		const timeoutMs = request.timeoutMs ?? DEFAULT_CLAUDE_TIMEOUT_MS;
		let settled = false;
		let timedOut = false;
		let overflowed = false;
		let killTimer: NodeJS.Timeout | undefined;
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let stdoutBytes = 0;
		const launch = prepareLaunch(request);
		const child = spawn(launch.bin, launch.args, {
			cwd: request.cwd,
			env: launch.env,
			stdio: ["pipe", "pipe", "pipe"],
			detached: true,
		});
		const killGroup = (signal: NodeJS.Signals): void => {
			if (child.pid === undefined) return;
			try {
				process.kill(-child.pid, signal);
			} catch {
				child.kill(signal);
			}
		};
		const finish = (status: number | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			request.signal?.removeEventListener("abort", stop);
			launch.cleanup();
			resolve(
				finishResponse(
					request,
					status,
					Buffer.concat(stdout).toString("utf8"),
					Buffer.concat(stderr).toString("utf8"),
					performance.now() - started,
					timedOut,
					overflowed,
				),
			);
		};
		const stop = (): void => {
			killGroup("SIGTERM");
			killTimer ??= setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
		};
		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, timeoutMs);
		if (request.signal?.aborted) stop();
		request.signal?.addEventListener("abort", stop, { once: true });
		child.stdout.on("data", (bytes: Buffer) => {
			stdoutBytes += bytes.length;
			if (stdoutBytes <= MAX_STDOUT_BYTES) {
				stdout.push(bytes);
			} else if (!overflowed) {
				overflowed = true;
				stop();
			}
		});
		child.stderr.on("data", (bytes: Buffer) => {
			stderr.push(bytes);
		});
		child.on("error", () => finish(null));
		child.on("close", (status) =>
			finish(timedOut || overflowed ? null : status),
		);
		child.stdin.on("error", () => undefined);
		child.stdin.end(request.prompt);
	});
}

function finishResponse(
	request: ClaudeExecRequest,
	status: number | null,
	rawStdout: string,
	stderr: string,
	elapsedMs: number,
	timedOut: boolean,
	overflowed = false,
): ClaudeExecResponse {
	const parentEnv = request.parentEnv ?? process.env;
	const safeStdout = redactSecrets(rawStdout, parentEnv);
	const safeStderr = redactSecrets(stderr, parentEnv);
	if (request.rawStreamPath !== undefined) {
		fs.writeFileSync(request.rawStreamPath, safeStdout);
	}
	const conversion = claudeStreamToCodexJsonl(safeStdout);
	if (overflowed) {
		conversion.summary.ok = false;
		conversion.summary.error = "claude-stdout-overflow";
	}
	if (!conversion.summary.ok && safeStderr.trim().length > 0) {
		conversion.summary.stderr_tail = safeStderr.trim().slice(-STDERR_TAIL_CHARS);
	}
	return {
		status,
		stdout: conversion.jsonl,
		stderr: safeStderr,
		elapsedMs,
		timedOut,
		claude: conversion.summary,
	};
}

export function redactSecrets(text: string, env: NodeJS.ProcessEnv): string {
	let redacted = text;
	for (const key of SECRET_ENV) {
		const value = env[key];
		if (value !== undefined && value.length >= 8) {
			redacted = redacted.split(value).join(REDACTED);
		}
	}
	return redacted;
}

function assertPosix(): void {
	if (process.platform === "win32") {
		throw new Error("Claude benchmark runner supports POSIX hosts only");
	}
}
