#!/usr/bin/env node
// tether index | search <query> | session <id> | serve | install-agent | uninstall-agent | set-openai-key
import { installAgent, uninstallAgent } from "./agent.ts";
import { openDb } from "./db.ts";
import { indexAll } from "./indexer.ts";
import { search } from "./search.ts";
import { nativeId, tetherId } from "./ids.ts";
import { startServer, startWatcher, DEFAULT_PORT } from "./server.ts";
import { checkKey, saveKeyInteractively } from "./voice.ts";
import { configureCosts, describeKey, fetchOpenAISpend, knownKeys, rememberKey } from "./costs.ts";

const [cmd, ...rest] = process.argv.slice(2);
const db = openDb(process.env.TETHER_DB);

switch (cmd) {
  case "index": {
    console.log(indexAll(db));
    break;
  }
  case "search": {
    const query = rest.join(" ");
    const t0 = performance.now();
    const results = search(db, query, { limit: 15 });
    for (const r of results) {
      console.log(`\n${r.title.slice(0, 90)}  (${r.hit_count} hits, ${r.updated_at?.slice(0, 10)})`);
      console.log(`  ${tetherId(r.id)}  ${r.cwd ?? ""}`);
      for (const h of r.hits) console.log(`  ${h.role}/${h.kind}: ${h.snippet.replace(/\s+/g, " ")}`);
    }
    console.log(`\n${results.length} sessions in ${Math.round(performance.now() - t0)} ms`);
    break;
  }
  case "session": {
    // What a Tether id (tether_<uuid>) or an agent's own session id points to, as JSON.
    const id = nativeId(rest[0] ?? "");
    const row = db.prepare(
      `select id, agent, path, cwd, git_branch, coalesce(custom_title, ai_title, first_prompt) as title,
              started_at, updated_at, message_count from sessions where id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    if (!row) {
      console.error(rest[0] ? `No session ${rest[0]} in the Tether index.` : "usage: tether session <tether_id | session id>");
      process.exit(1);
    }
    console.log(JSON.stringify({ tether_id: tetherId(id), session_id: id, ...row, id: undefined, url: `http://127.0.0.1:${process.env.TETHER_PORT ?? DEFAULT_PORT}/?session=${tetherId(id)}` }, null, 2));
    break;
  }
  case "serve": {
    const port = Number(process.env.TETHER_PORT ?? DEFAULT_PORT);
    console.log("indexing…", indexAll(db));
    startWatcher(db);
    startServer(db, port);
    console.log(`tether listening on http://127.0.0.1:${port}`);
    break;
  }
  case "install-agent": {
    installAgent();
    break;
  }
  case "uninstall-agent": {
    uninstallAgent();
    break;
  }
  case "set-openai-key": {
    try {
      if (!(await saveKeyInteractively())) process.exit(1);
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    }
    const problem = await checkKey();
    if (problem) {
      console.error(`Saved, but OpenAI refused the key: ${problem}`);
      process.exit(1);
    }
    console.log(`Saved. OpenAI accepted the key. Open http://127.0.0.1:${DEFAULT_PORT}/ and press the microphone to talk.`);
    break;
  }
  case "set-openai-admin-key": {
    configureCosts(db);
    try {
      if (!(await saveKeyInteractively("admin"))) process.exit(1);
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    }
    const r = await fetchOpenAISpend();
    if (r.status !== "ok") {
      const why = r.status === "error" ? r.error : r.status === "no_key" ? "There is no API key yet (tether set-openai-key)." : "The Keychain did not give the key back.";
      console.error(`Saved, but Tether cannot read the costs: ${why}`);
      process.exit(1);
    }
    const month = r.periods.find((p) => p.key === "month")!.usd;
    if (r.keys.length > 1) console.log(`Keys counted: ${r.keys.map((k) => k.name ?? k.id).join(", ")}.`);
    console.log(`Saved. Found the key ${r.key.name ? `"${r.key.name}" ` : ""}(${r.key.id}${r.key.project ? `, project ${r.key.project}` : ""}). This month it cost $${month.toFixed(2)}.`);
    console.log("The sidebar shows OpenAI's figures within a minute.");
    break;
  }
  case "add-openai-key-id": {
    // An earlier key whose costs count too (for example one that was replaced). Its tracking id
    // (key_…) is on OpenAI's API keys page.
    configureCosts(db);
    const id = rest[0] ?? "";
    if (!/^key_[A-Za-z0-9]{8,}$/.test(id)) {
      console.error("usage: tether add-openai-key-id key_…");
      process.exit(1);
    }
    const k = await describeKey(id);
    rememberKey(k);
    console.log(`Added ${k.name ? `"${k.name}" ` : ""}${id}. Tether counts the costs of: ${knownKeys().map((x) => x.name ? `${x.name} (${x.id})` : x.id).join(", ")}.`);
    break;
  }
  default:
    console.error("usage: tether index | search <query> | session <id> | serve | install-agent | uninstall-agent | set-openai-key | set-openai-admin-key | add-openai-key-id <key_…>");
    process.exit(1);
}
