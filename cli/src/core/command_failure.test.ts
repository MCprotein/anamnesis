import { describe, expect, it } from "vitest";
import { runCommand } from "../commands/dogfood.js";
import { commandFailureDetail } from "./command_failure.js";

const ROOT = "/Users/someone/code/project";
const HOME = "/Users/someone";
const RED = "\u001b[31m";
const BOLD = "\u001b[1m\u001b[41m";
const RESET = "\u001b[39m\u001b[49m\u001b[22m";

const REPORT = [
	"stderr | cli/src/ok.test.ts > passes",
	"noise from a passing test",
	" FAIL  not a real failure",
	"",
	`${RED}⎯⎯⎯⎯⎯⎯⎯${RESET} Failed Tests 3 ${RED}⎯⎯⎯⎯⎯⎯⎯${RESET}`,
	"",
	`${BOLD} FAIL ${RESET} cli/src/a.test.ts${RED} > ${RESET}suite > fails one`,
	`${RED}AssertionError: expected 1 to be 2${RESET}`,
	"",
	"- Expected",
	" ❯ cli/src/a.test.ts:5:37",
	"",
	" FAIL  cli/src/a.test.ts > same error 1",
	" FAIL  cli/src/a.test.ts > same error 2",
	"Error: Test timed out in 30000ms.",
	'If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".',
	" ❯ cli/src/a.test.ts:6:50",
	"⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯",
	"",
	"Vitest caught 1 unhandled error during the test run.",
	"",
	"⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯⎯",
	"Error: late",
].join("\n");

const detail = (stderr: string, stdout = ""): string =>
	commandFailureDetail({ stderr, stdout, status: 1 }, [ROOT], HOME);

describe("commandFailureDetail", () => {
	const expected = [
		"cli/src/a.test.ts > suite > fails one: AssertionError: expected 1 to be 2",
		"cli/src/a.test.ts > same error 1: Error: Test timed out in 30000ms.",
		"cli/src/a.test.ts > same error 2: Error: Test timed out in 30000ms.",
		"Unhandled Rejection: Error: late",
	].join("\n");

	it("names the failed tests and hides logs of passing tests", () => {
		expect(detail(REPORT)).toBe(expected);
		expect(detail("npm warn something", REPORT)).toBe(expected);
	});

	it("is the detail of a failed dogfood command", () => {
		const script = `process.stdout.write("x".repeat(3_000_000)); process.stderr.write(${JSON.stringify(REPORT)}); process.exitCode = 1;`;
		const check = runCommand([process.execPath, "-e", script], {
			cwd: process.cwd(),
		});
		expect(check.outcome).toBe("fail");
		expect(check.detail).toBe(expected);
	});

	it("limits the number of failures and the length", () => {
		const many = Array.from(
			{ length: 9 },
			(_, i) => ` FAIL  t${i} ${"가😀".repeat(300)}\nError: ${"e".repeat(900)}\n`,
		).join("\n");
		const text = detail(many);
		expect(text.length).toBeLessThanOrEqual(2_000);
		expect(text).toContain("t0 ");
		expect(text.isWellFormed()).toBe(true);
		expect(detail(" FAIL  a\nError: b\n\n".repeat(7))).toContain(
			"(+2 more failures)",
		);
		expect(detail("a😀".repeat(9_000), "b😀".repeat(9_000)).length).toBeLessThanOrEqual(2_000);
	});

	it("keeps both streams when there is no test report", () => {
		expect(
			detail("npm warn config", "> pkg@1.0.0 typecheck\n> tsc\n\ncli/src/a.ts(1,2): error TS2322: bad"),
		).toBe("npm warn config\ncli/src/a.ts(1,2): error TS2322: bad");
		expect(commandFailureDetail({ status: 3 }, [ROOT], HOME)).toBe("exit 3");
		expect(
			commandFailureDetail({ status: null, signal: "SIGKILL" }, [ROOT], HOME),
		).toBe("signal SIGKILL");
	});

	it.each([
		[`${ROOT}/cli/src/a.ts:3`, "cli/src/a.ts:3"],
		[`open '${HOME}/secret dir/x.txt'`, "open '[path]'"],
		[`at ${HOME}/Library/Application Support/app/x.json:3`, "at [path]:3"],
		["at (file:///private/var/folders/ab/x.mjs:1:2)", "at ([path]:1:2)"],
		["❯ run ../../../../Users/someone/code/other/x.js:302:11", "❯ run [path]:302:11"],
		["경로 /home/someone/x 없음", "경로 [path] 없음"],
		["C:\\Users\\someone\\x.ts failed", "[path] failed"],
		["projects/-Users-someone-code-project/x", "projects/[path]/x"],
		["mail someone@example.com", "mail [email]"],
		["vitest@4.1.10 5/5 cli/src/a.ts ../lib/b.js", "vitest@4.1.10 5/5 cli/src/a.ts ../lib/b.js"],
	])("redacts private data in %s", (input, output) => {
		expect(detail(` FAIL  t\nError: ${input}`)).toBe(`t: Error: ${output}`);
		expect(detail(input)).toBe(output);
	});
});
