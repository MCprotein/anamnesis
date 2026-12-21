import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { activityTime } from "./monitor_events.js";

const exec = promisify(execFile);
function sqliteHome(home: string) {
	const config = path.join(home, "config.toml");
	if (!fs.existsSync(config)) return home;
	const top = fs.readFileSync(config, "utf8").split(/^\s*\[/m, 1)[0]!;
	const setting = top.match(
		/^\s*sqlite_home\s*=\s*("[^"\n]*"|'[^'\n]*')\s*(?:#.*)?$/m,
	)?.[1];
	if (!setting) return home;
	const dir = setting.startsWith('"')
		? JSON.parse(setting)
		: setting.slice(1, -1);
	return path.resolve(home, dir);
}
// Hex encoding keeps paths out of sqlite shell syntax, even with newlines.
const literal = (s: string) =>
	"CAST(X'" + Buffer.from(s).toString("hex") + "' AS TEXT)";
type Observation = {
	name: string;
	updated: number;
	created_at: number;
	finished: number | null;
	active: number | null;
	received: number | null;
};
export async function codexRows(
	roots: string[],
	home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
) {
	try {
		const dir = sqliteHome(home);
		const state = path.join(dir, "state_5.sqlite");
		if (!roots.length || !fs.existsSync(state)) return [];
		const logs = path.join(dir, "logs_2.sqlite");
		const scope = roots.map(literal).join(",");
		const query = async (withLogs: boolean) => {
			const sql = `PRAGMA trusted_schema=OFF;
 ${withLogs ? "ATTACH DATABASE " + literal(pathToFileURL(logs).href + "?mode=ro") + " AS lg;" : ""}
 PRAGMA query_only=ON;
 WITH recent AS MATERIALIZED (
 SELECT t.agent_path AS name,t.updated_at AS updated,t.id,t.created_at,e.parent_thread_id
 FROM threads t JOIN thread_spawn_edges e ON t.id=e.child_thread_id
 JOIN threads p ON p.id=e.parent_thread_id
 WHERE t.cwd IN (${scope}) AND p.cwd IN (${scope}) AND t.updated_at BETWEEN unixepoch()-3600 AND unixepoch()
 ORDER BY t.updated_at DESC LIMIT 24)
 SELECT name,updated,created_at,${
		withLogs
			? `
 (SELECT max(l.ts) FROM lg.logs l
  WHERE l.thread_id=r.id
    AND l.ts BETWEEN max(r.created_at,unixepoch()-3600) AND unixepoch()
    AND l.target='codex_otel.agent_communication'
    AND instr(l.feedback_log_body,'kind="result"')
    AND instr(l.feedback_log_body,'state="send"')
    AND instr(l.feedback_log_body||' ','receiver_thread_id='||r.parent_thread_id||' ')
 ) finished,
 (SELECT max(l.ts) FROM lg.logs l
  WHERE l.thread_id=r.id
    AND l.ts BETWEEN max(r.created_at,unixepoch()-3600) AND unixepoch()
    AND l.target='codex_core::tools::parallel') active,
 (SELECT max(l.ts) FROM lg.logs l
  WHERE l.thread_id=r.id
    AND l.ts BETWEEN max(r.created_at,unixepoch()-3600) AND unixepoch()
    AND l.target='codex_otel.agent_communication'
    AND instr(l.feedback_log_body,'state="receive"')) received`
			: "NULL finished,NULL active,NULL received"
} FROM recent r;`;
			const { stdout } = await exec(
				"sqlite3",
				["-batch", "-init", os.devNull, "-readonly", "-json", state, sql],
				{ timeout: 1200, maxBuffer: 65536 },
			);
			return JSON.parse(stdout.trim() || "[]") as Observation[];
		};
		const rows = await (fs.existsSync(logs)
			? query(true).catch(() => query(false))
			: query(false));
		const now = Date.now() / 1000;
		const items = rows
			.filter(
				(r) =>
					typeof r.name === "string" &&
					/^\/root\/[A-Za-z0-9_./-]{1,64}$/.test(r.name),
			)
			.map((r) => {
				const done = r.finished !== null && r.finished >= (r.active ?? 0);
				// A late receipt by itself does not establish a new turn after a result.
				const activity =
					r.finished === null
						? Math.max(r.active ?? 0, r.received ?? 0)
						: (r.active ?? 0);
				const live = !done && now - activity < 90;
				const at = done ? r.finished! : Math.max(r.updated, activity);
				return {
					rank: live ? 0 : done ? 2 : 1,
					at,
					text:
						activityTime(
							r.created_at * 1000,
							done ? r.finished! * 1000 : undefined,
							live ? "진행 추정" : "미확인",
						) +
						"  " +
						(live ? "작업 중 추정" : done ? "결과 전송" : "상태 미확인") +
						" · " +
						r.name.slice(6),
				};
			})
			.sort((a, b) => a.rank - b.rank || b.at - a.at);
		return items.length
			? [
					...items.map((i) => i.text),
					"프로젝트 DB 최근 1시간 · 수신·도구 활동 90초 이내 추정 · 결과 전송 후 해제 미확인",
				]
			: [];
	} catch {
		return [];
	}
}
