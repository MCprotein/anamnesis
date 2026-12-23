import * as os from "node:os";
import { stripVTControlCharacters } from "node:util";

const MAX_FAILURES = 5;
const MAX_ERROR_LINES = 3;
const MAX_PART = 240;
const MAX_DETAIL = 2_000;
const PATH = "[path]";

// comment: vitest prints its report after all test output, so lines before the first heading are logs.
const REPORT_HEADING = /^⎯+ (?:Failed (?:Suites|Tests)|Unhandled Errors)\b/u;
const UNHANDLED = /^⎯+ ((?:Unhandled|Uncaught) (?!Errors\b).+?) ⎯+$/u;
const FAILED = /^FAIL\s+(\S.*)$/u;
const END_OF_ERROR = /^(?:$|❯|⎯|FAIL\s|If this is a long-running test,)/u;

/**
 * Short failure text for a verification command. The text goes to a tracked
 * public document, so it has a length limit and no absolute paths.
 */
export function commandFailureDetail(
	result: {
		stdout?: string | null;
		stderr?: string | null;
		status?: number | null;
		signal?: string | null;
		error?: Error;
	},
	projectRoots: string[],
	home = os.homedir(),
): string {
	const streams = [result.stderr, result.stdout].map((text) =>
		cleanLines(text ?? ""),
	);
	const failures = streams.flatMap(testFailures);
	const redact = (text: string) => redactPaths(text, projectRoots, home);
	const parts = failures
		.slice(0, MAX_FAILURES)
		.map(({ name, error }) =>
			[name, error]
				.filter(Boolean)
				.map((text) => clip(redact(text), MAX_PART))
				.join(": "),
		);
	if (failures.length > MAX_FAILURES) {
		parts.push(`(+${failures.length - MAX_FAILURES} more failures)`);
	}
	if (parts.length === 0) {
		// comment: other tools (tsc, npm) report in either stream, so keep a part of both.
		for (const lines of streams) {
			const text = lines.filter((line) => line && !line.startsWith("> "));
			if (text.length > 0) {
				parts.push(clipMiddle(redact(text.join("\n")), MAX_DETAIL / 2 - 50));
			}
		}
	}
	if (result.error) parts.push(clip(redact(result.error.message), MAX_PART));
	else if (result.signal) parts.push(`signal ${result.signal}`);
	return clip(parts.join("\n") || `exit ${result.status}`, MAX_DETAIL);
}

function cleanLines(text: string): string[] {
	return stripVTControlCharacters(text)
		.split(/\r?\n|\r/u)
		.map((line) => line.replace(/\p{Cc}/gu, " ").trim());
}

function testFailures(lines: string[]): { name: string; error: string }[] {
	const heading = lines.findIndex((line) => REPORT_HEADING.test(line));
	const found: { name: string; error: string }[] = [];
	for (let i = Math.max(0, heading); i < lines.length; i++) {
		const names: string[] = [];
		// comment: vitest prints tests with the same error as consecutive FAIL lines.
		for (; i < lines.length; i++) {
			const name = (FAILED.exec(lines[i]!) ?? UNHANDLED.exec(lines[i]!))?.[1];
			if (name === undefined) break;
			names.push(name);
		}
		if (names.length === 0) continue;
		const error: string[] = [];
		while (
			error.length < MAX_ERROR_LINES &&
			i < lines.length &&
			!END_OF_ERROR.test(lines[i]!)
		) {
			error.push(lines[i++]!);
		}
		i--;
		found.push(...names.map((name) => ({ name, error: error.join(" ") })));
	}
	return found;
}

export function redactPaths(
	text: string,
	projectRoots: string[],
	home = os.homedir(),
): string {
	let out = text;
	for (const root of [...projectRoots].sort((a, b) => b.length - a.length)) {
		if (root.length > 1) out = out.replaceAll(`${root}/`, "");
	}
	if (home.length > 1) out = out.replaceAll(home, "/-/home");
	// comment: each pattern starts only where a match can start, so one very long line stays fast.
	return (
		out
			// A quoted path can contain spaces.
			.replace(
				/(["'`])(?:file:)?(?:~?\/|[A-Za-z]:[\\/])[^"'`\n\\/]*[\\/][^"'`\n]*\1/gu,
				`$1${PATH}$1`,
			)
			.replace(/(?<!\.\.\/)(?:\.\.\/)+(?:Users|home|-\/home)\/[^\s"'`()<>|:,;]*/gu, PATH)
			.replace(
				/(?<![\w./])(?:file:)?~?\/+(?:[^\s/"'`()<>|:,;]+(?: [^\s/"'`()<>|:,;]+)*\/+)+[^\s"'`()<>|:,;]*/gu,
				PATH,
			)
			.replace(/\b[A-Za-z]:[\\/][^\s"'`()<>|,;]+/gu, PATH)
			// Claude Code names a project folder after its absolute path.
			.replace(/(?<!\w)-(?:Users|home)-[^\s/"'`]+/gu, PATH)
			.replace(/(?<![\w.+-])(?:[\w.+-]+@(?:[\w-]+\.)+[A-Za-z]{2,})+/gu, "[email]")
	);
}

function clip(text: string, limit: number): string {
	return text.length <= limit
		? text
		: `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "")}…`;
}

function clipMiddle(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const half = Math.floor(limit / 2);
	const tail = text.slice(-half).replace(/^[\uDC00-\uDFFF]/u, "");
	return `${clip(text, half)}\n${tail}`;
}
