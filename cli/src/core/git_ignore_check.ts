import { execFileSync } from "node:child_process";

export function pathsNotIgnoredByGit(
  projectRoot: string,
  relPaths: readonly string[],
  options: { failClosed?: boolean } = {},
): string[] {
  if (relPaths.length === 0) return [];
  const onFailure = options.failClosed ? [...relPaths] : [];
  try {
    execFileSync("git", ["-C", projectRoot, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return onFailure;
  }
  let output: string;
  try {
    output = execFileSync(
      "git",
      ["-C", projectRoot, "check-ignore", "--no-index", "--stdin", "-z"],
      {
        input: `${relPaths.join("\0")}\0`,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status !== 1) return onFailure;
    output = "";
  }
  const ignored = new Set(output.split("\0").filter((value) => value.length > 0));
  return relPaths.filter((relPath) => !ignored.has(relPath));
}
