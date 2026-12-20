// Never print matching text, filenames, npm output or local policy values.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function run(command, args) {
  return execFileSync(command, args, {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024,
  });
}

function localLines(file) {
  const source = path.join(os.homedir(), ".anamnesis", file);
  try {
    return fs.readFileSync(source, "utf8").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

const normalize = s => s.replace(/\s+/g, " ").toLowerCase();
function scanner() {
  const rules = localLines("instructions/common.md")
    .map(s => normalize(s.replace(/^[-*] +/, ""))).filter(s => s.length >= 20);
  const terms = localLines("private-terms.txt").map(normalize);
  // Synthetic usernames used by repository fixtures and docs.
  const home = /(?:^|file:\/\/|[\s"'=(\x60:])(?:[a-z]:)?\/(?:Users|home)\/(?!me\/|example\/|user\/|u")[\p{L}\p{N}_.@+-]+/iu;
  const marker = /<!--\s*anamnesis:user:start\s+[a-f\d]{64}/i;
  return (value) => {
    const text = value.replace(/\\+/g, "/");
    if (home.test(text)) return "home path";
    if (marker.test(text)) return "personal instruction block";
    if (!terms.length && !rules.length) return;
    const flat = normalize(value);
    if (terms.some(term => flat.includes(term))) return "private term";
    if (rules.some(rule => flat.includes(rule))) return "personal instruction";
  };
}

function checkFile(file, scan) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  const content = stat.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file,"utf8");
  return scan("/" + file) || scan(content);
}

let stage = "local setup";
let issue;
try {
  const scan = scanner();
  stage = "source";
  const files = run("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0");
  // A clean working copy may hide a private staged revision.
  for (const file of run("git", ["diff", "--cached", "--name-only", "--diff-filter=ACMRT", "-z"]).split("\0")) {
    if (!file) continue;
    issue = scan("/" + file) || scan(run("git", ["show", ":" + file]));
    if (issue) throw new Error();
  }
  for (const file of files) {
    if (!file) continue;
    issue = checkFile(file, scan);
    if (issue) throw new Error();
  }
  stage = "archive";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-pack-"));
  try {
    const [pack] = JSON.parse(run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", dir]));
    const archive = path.join(dir, pack.filename);
    run("tar", ["-xzf", archive, "-C", dir]);
    const root = path.join(dir, "package");
    for (const file of fs.readdirSync(root, { recursive: true })) {
      const full = path.join(root, file);
      if (fs.lstatSync(full).isDirectory()) continue;
      issue = scan("/" + file) || scan(fs.readFileSync(full, "utf8"));
      if (issue) throw new Error();
    }
    if (process.argv[2]) fs.copyFileSync(archive, process.argv[2], fs.constants.COPYFILE_EXCL);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log("Release privacy checks passed (source and npm archive).");
} catch {
  console.error(`Release privacy check failed (${stage}): ${issue || "inspection incomplete"}. Publication blocked.`);
  process.exitCode = 1;
}
