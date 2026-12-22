// Times the Codex part of one `anamnesis monitor` refresh.
//   npx tsx docs/benchmark-evidence/monitor-cross-agent/run.mts [--real]
// It writes results.json next to this file. The fixture is synthetic. `--real`
// also reads the local Codex and Claude Code folders and keeps only counts and
// times: no path, name or ID.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	codexActivity,
	codexRecords,
} from "../../../cli/src/core/monitor_codex.js";

const self = fileURLToPath(import.meta.url);
const rounds = 10;
const later = 5;
const shape = { recentThreads: 56, oldThreads: 4000, jobs: 36, logKiB: 400 };
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

type Sample = { read: number; build: number };
async function measure(claude: string, codex: string, root: string) {
	const samples: Sample[] = [];
	let counts = {};
	for (let i = 0; i <= later; i++) {
		const start = performance.now();
		const records = await codexRecords(claude, codex);
		const read = performance.now();
		const activity = codexActivity(records, [root], ["session"]);
		const end = performance.now();
		if (!records.available) throw new Error("database not available");
		samples.push({ read: read - start, build: end - read });
		counts = {
			threads: records.threads.length,
			jobs: records.jobs.length,
			runningJobs: records.jobs.filter((j) => j.status === "running").length,
			rows: activity.total,
		};
		await wait(100);
	}
	return { samples, counts };
}

function fixture(dir: string, pids: number[]) {
	const codex = path.join(dir, "codex");
	const claude = path.join(dir, "claude");
	const jobs = path.join(claude, "plugins/data/codex-x/state/w/jobs");
	fs.mkdirSync(codex, { recursive: true });
	fs.mkdirSync(jobs, { recursive: true });
	const now = Date.now();
	const iso = (ago: number) => new Date(now - ago * 1000).toISOString();
	const event = (type: string, ago: number) =>
		JSON.stringify({
			timestamp: iso(ago),
			type: "event_msg",
			payload: { type },
		});
	const filler = JSON.stringify({
		timestamp: iso(60),
		type: "response_item",
		payload: { type: "message", text: "x".repeat(2000) },
	});
	const body = Array(Math.ceil((shape.logKiB * 1024) / filler.length)).fill(
		filler,
	);
	const sql = [
		"CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path,created_at,updated_at,source,cwd,agent_nickname,model,reasoning_effort,agent_path,originator);",
		"CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id TEXT PRIMARY KEY,status);",
		"BEGIN;",
	];
	const seconds = Math.floor(now / 1000);
	for (let i = 0; i < shape.recentThreads + shape.oldThreads; i++) {
		const recent = i < shape.recentThreads;
		const live = i < pids.length;
		const file = path.join(codex, `t${i}.jsonl`);
		if (recent)
			fs.writeFileSync(
				file,
				[
					event("task_started", 90),
					...body,
					...(live ? [] : [event("task_complete", 30)]),
				].join("\n") + "\n",
			);
		const at = recent ? seconds - 30 : seconds - 86400 - i;
		// The first threads belong to jobs. The others are their subagents.
		const child = recent && i >= shape.jobs;
		sql.push(
			`INSERT INTO threads VALUES ('t${i}','${file}',${at - 60},${at},'${child ? '{"subagent"' : "vscode"}','/work/app',NULL,'model','low',${child ? `'/root/a${i}'` : "NULL"},'Claude Code');`,
		);
		if (child)
			sql.push(
				`INSERT INTO thread_spawn_edges VALUES ('t${i % shape.jobs}','t${i}','open');`,
			);
	}
	for (let i = 0; i < shape.jobs; i++)
		fs.writeFileSync(
			path.join(jobs, `task-${i}.json`),
			JSON.stringify({
				id: `task-${i}`,
				sessionId: "session",
				threadId: `t${i}`,
				startedAt: iso(0),
				workspaceRoot: "/work/other",
				...(i < pids.length
					? { status: "running", pid: pids[i] }
					: { status: "completed", pid: null, completedAt: iso(0) }),
			}),
		);
	execFileSync("sqlite3", [path.join(codex, "state_5.sqlite")], {
		input: sql.join("\n") + "\nCOMMIT;",
	});
	return { claude, codex };
}

const round = (n: number) => Math.round(n * 10) / 10;
function summary(values: number[]) {
	const s = [...values].sort((a, b) => a - b);
	return {
		n: s.length,
		p50: round(s[Math.ceil(s.length / 2) - 1]!),
		p95: round(s[Math.ceil(s.length * 0.95) - 1]!),
		max: round(s.at(-1)!),
	};
}

// A new process for each round, so "first" has no cache.
function run(claude: string, codex: string, root: string) {
	return JSON.parse(
		execFileSync(
			process.execPath,
			[...process.execArgv, self, "--child", claude, codex, root],
			{ encoding: "utf8" },
		),
	) as Awaited<ReturnType<typeof measure>>;
}

async function main() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "monitor-bench-"));
	const sleepers = [0, 1].map(() =>
		spawn("sleep", ["3600"], { stdio: "ignore" }),
	);
	const pids = sleepers.map((p) => p.pid!);
	const busy: ReturnType<typeof spawn>[] = [];
	const cores = os.cpus().length;
	try {
		const homes = [0, 1, 2].map((n) =>
			fixture(path.join(dir, String(n)), pids.slice(0, n)),
		);
		const cases = homes.flatMap((home, n) => [
			{ name: `fixture, ${n} running`, ...home, root: "/work/app" },
		]);
		if (process.argv.includes("--real"))
			cases.push({
				name: "real data",
				claude:
					process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
				codex: process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
				root: os.homedir(),
			});
		const results = [];
		for (const loaded of [false, true]) {
			if (loaded) {
				for (let i = 0; i < cores * 2; i++)
					busy.push(
						spawn(process.execPath, ["-e", "for(;;);"], { stdio: "ignore" }),
					);
				await wait(3000);
			}
			const raw = cases.map(() => [] as ReturnType<typeof run>[]);
			const load = [round(os.loadavg()[0]!)];
			for (let r = 0; r < rounds; r++)
				cases.forEach((c, i) => raw[i]!.push(run(c.claude, c.codex, c.root)));
			load.push(round(os.loadavg()[0]!));
			cases.forEach((c, i) => {
				const total = (s: Sample) => s.read + s.build;
				const runs = raw[i]!;
				results.push({
					case: c.name,
					busyProcesses: loaded ? cores * 2 : 0,
					loadAverageStartEnd: load,
					counts: runs.map((r) => r.counts),
					first: summary(runs.map((r) => total(r.samples[0]!))),
					later: summary(runs.flatMap((r) => r.samples.slice(1).map(total))),
					samplesMs: runs.map((r) =>
						r.samples.map((s) => [round(s.read), round(s.build)]),
					),
				});
			});
		}
		const git = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: path.dirname(self),
				encoding: "utf8",
			}).trim();
		const report = {
			measuredAtKst:
				new Date(Date.now() + 32400000).toISOString().slice(0, 19) + "+09:00",
			codeCommit: git("log", "-1", "--format=%H", "--", "../../../cli/src"),
			codeChanged: git("status", "--porcelain", "--", "../../../cli/src") !== "",
			environment: {
				cpu: os.cpus()[0]!.model,
				cores,
				memoryGiB: Math.round(os.totalmem() / 2 ** 30),
				os: `${os.type()} ${os.release()}`,
				node: process.version,
				sqlite: execFileSync("sqlite3", ["-version"], {
					encoding: "utf8",
				}).split(" ")[0],
			},
			fixture: shape,
			rounds,
			laterPerRound: later,
			samplesMs: "[read, build] for each refresh, the first one first",
			results,
		};
		fs.writeFileSync(
			path.join(path.dirname(self), "results.json"),
			JSON.stringify(report, null, "\t") + "\n",
		);
		for (const r of results)
			console.log(r.case, "busy", r.busyProcesses, r.first, r.later);
	} finally {
		for (const p of [...sleepers, ...busy]) p.kill("SIGKILL");
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

if (process.argv[2] === "--child") {
	const [claude, codex, root] = process.argv.slice(3);
	console.log(JSON.stringify(await measure(claude!, codex!, root!)));
} else await main();
