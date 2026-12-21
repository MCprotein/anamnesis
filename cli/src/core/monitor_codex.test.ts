import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { codexRows } from "./monitor_codex.js";

it.skipIf(spawnSync("sqlite3", ["-version"]).status !== 0)(
	"scopes native agents to both project endpoints and only returns metadata",
	async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "monitor-db-"));
		try {
			const dir = path.join(home, "shared db");
			fs.mkdirSync(dir);
			fs.writeFileSync(
				path.join(home, "config.toml"),
				"sqlite_home = " + JSON.stringify(dir) + " # shared",
			);
			const run = (db: string, sql: string) =>
				execFileSync("sqlite3", ["-init", os.devNull, path.join(dir, db), sql]);
			expect(await codexRows(["project"], home)).toEqual([]);
			run(
				"state_5.sqlite",
				`CREATE TABLE threads(id,agent_path,cwd,created_at,updated_at);
 CREATE TABLE thread_spawn_edges(child_thread_id,parent_thread_id);
 INSERT INTO threads VALUES ('p',NULL,'project',0,0),('q',NULL,'other',0,0),
 ('a','/root/live','project',0,unixepoch()),('b','/root/done','project',0,unixepoch()),('c','/root/old','project',0,unixepoch()),('d','/root/foreign','project',0,unixepoch()),('e','/root/outside','other',0,unixepoch());
 INSERT INTO thread_spawn_edges VALUES ('a','p'),('b','p'),('c','p'),('d','q'),('e','p');`,
			);
			expect((await codexRows(["project"], home))[0]).toContain("상태 미확인");
			run(
				"logs_2.sqlite",
				`CREATE TABLE logs(thread_id,ts,target,feedback_log_body);
 INSERT INTO logs VALUES ('a',unixepoch(),'codex_core::tools::parallel','SECRET'),('b',unixepoch()-3,'codex_otel.agent_communication','kind="result" state="send" receiver_thread_id=p'),('b',unixepoch(),'codex_otel.agent_communication','state="receive"'),('c',unixepoch()-100,'codex_core::tools::parallel','SECRET');`,
			);
			const rows = await codexRows(["project"], home);
			expect(rows[0]).toContain("작업 중 추정 · live");
			expect(rows[1]).toContain("상태 미확인 · old");
			expect(rows[2]).toContain("결과 전송 · done");
			expect(rows.join()).not.toMatch(/SECRET|foreign|outside/);
			expect(await codexRows(["project' OR 1=1 --"], home)).toEqual([]);
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	},
);
