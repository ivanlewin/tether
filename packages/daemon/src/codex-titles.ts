// Codex owns its names. Read its metadata without changing native sessions or their database.
import { DatabaseSync } from "node:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CODEX_HOME, cleanCodexUserText } from "./codex-history.ts";

function nativeTitles(): Map<string, string> {
  const titles = new Map<string, string>();
  if (!existsSync(CODEX_HOME)) return titles;
  const states = readdirSync(CODEX_HOME).filter((n) => /^state_\d+\.sqlite$/.test(n)).sort((a, b) => Number(b.match(/\d+/)![0]) - Number(a.match(/\d+/)![0]));
  for (const file of states) {
    let native: DatabaseSync | undefined;
    try {
      native = new DatabaseSync(join(CODEX_HOME, file), { readOnly: true });
      const columns = new Set((native.prepare("pragma table_info(threads)").all() as { name: string }[]).map((c) => c.name));
      if (!columns.has("id") || !columns.has("title")) continue;
      const names = ["id", "title", "name", "first_user_message"].filter((c) => columns.has(c));
      for (const row of native.prepare(`select ${names.join(",")} from threads`).all() as { id: string; title?: string; name?: string; first_user_message?: string }[]) {
        const title = cleanCodexUserText(row.name || row.title || row.first_user_message || "");
        if (title) titles.set(row.id, title);
      }
      break;
    } catch { /* A locked or older metadata database can fall back to the portable name index. */ }
    finally { native?.close(); }
  }
  const index = join(CODEX_HOME, "session_index.jsonl");
  if (existsSync(index)) {
    const fallback = new Map<string, string>();
    let contents = "";
    try { contents = readFileSync(index, "utf8"); } catch { /* Codex can replace the file during a rename. */ }
    for (const line of contents.split("\n")) {
      try {
        const r = JSON.parse(line);
        if (typeof r.id === "string" && typeof r.thread_name === "string") {
          const title = cleanCodexUserText(r.thread_name);
          if (title) fallback.set(r.id, title);
        }
      } catch { /* An incomplete last line is normal while Codex writes. */ }
    }
    for (const [id, title] of fallback) if (!titles.has(id)) titles.set(id, title);
  }
  return titles;
}

export function syncCodexTitles(db: DatabaseSync) {
  const titles = nativeTitles();
  if (!titles.size) return;
  const rows = db.prepare("select id, ai_title from sessions where agent = 'codex'").all() as { id: string; ai_title: string | null }[];
  const update = db.prepare("update sessions set ai_title = ? where id = ?");
  const remove = db.prepare("delete from messages where session_id = ? and kind = 'ai_title'");
  const insert = db.prepare("insert into messages(session_id, role, kind, text) values (?, 'meta', 'ai_title', ?)");
  db.exec("begin");
  try {
    for (const row of rows) {
      const title = titles.get(row.id);
      if (!title || row.ai_title === title) continue;
      update.run(title, row.id); remove.run(row.id); insert.run(row.id, title);
    }
    db.exec("commit");
  } catch (e) { db.exec("rollback"); throw e; }
}
