#!/usr/bin/env node
// tether index | search <query> | serve | install-agent | uninstall-agent | set-openai-key
import { installAgent, uninstallAgent } from "./agent.ts";
import { openDb } from "./db.ts";
import { indexAll } from "./indexer.ts";
import { search } from "./search.ts";
import { startServer, startWatcher, DEFAULT_PORT } from "./server.ts";
import { mintClientSecret, saveKeyInteractively } from "./voice.ts";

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
      console.log(`  ${r.id}  ${r.cwd ?? ""}`);
      for (const h of r.hits) console.log(`  ${h.role}/${h.kind}: ${h.snippet.replace(/\s+/g, " ")}`);
    }
    console.log(`\n${results.length} sessions in ${Math.round(performance.now() - t0)} ms`);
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
    try {
      const s = await mintClientSecret();
      console.log(`Saved. OpenAI accepted the key (${s.model}). Open http://127.0.0.1:${DEFAULT_PORT}/voice to talk.`);
    } catch (e) {
      console.error(`Saved, but the test failed: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
    break;
  }
  default:
    console.error("usage: tether index | search <query> | serve | install-agent | uninstall-agent | set-openai-key");
    process.exit(1);
}
