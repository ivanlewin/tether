import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { subagentOf } from "../src/subagents.ts";

const line = (o: object) => JSON.stringify(o) + "\n";
const sid = "11111111-2222-4333-8444-555555555555";

function fixture(withMeta: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "tether-subagents-"));
  const session = join(dir, `${sid}.jsonl`);
  writeFileSync(session,
    line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-15T12:00:00Z", message: { role: "user", content: "Look into it" } }) +
    line({ type: "assistant", uuid: "a1", parentUuid: "u1", timestamp: "2026-12-15T12:00:01Z", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Agent", input: { description: "Find the bug", prompt: "Find the bug in the parser." } }] } }));
  const subs = join(dir, sid, "subagents");
  mkdirSync(subs, { recursive: true });
  writeFileSync(join(subs, "agent-abc.jsonl"),
    line({ type: "user", uuid: "s1", parentUuid: null, isSidechain: true, agentId: "abc", message: { role: "user", content: "Find the bug in the parser." } }) +
    line({ type: "assistant", uuid: "s2", parentUuid: "s1", isSidechain: true, agentId: "abc", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_2", name: "Grep", input: { pattern: "parse" } }] } }) +
    line({ type: "user", uuid: "s3", parentUuid: "s2", isSidechain: true, agentId: "abc", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "src/parse.ts" }] } }) +
    line({ type: "assistant", uuid: "s4", parentUuid: "s3", isSidechain: true, agentId: "abc", message: { role: "assistant", content: [{ type: "text", text: "The bug is in parse.ts." }] } }));
  if (withMeta) writeFileSync(join(subs, "agent-abc.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "toolu_1", finished: true }));
  return { dir, session };
}

for (const withMeta of [true, false]) {
  test(`an Agent call finds its subagent's steps ${withMeta ? "by its meta file" : "by its prompt (no meta file)"}`, () => {
    const { dir, session } = fixture(withMeta);
    try {
      const sub = subagentOf(session, "toolu_1");
      assert.ok(sub);
      assert.deepEqual(sub.items.map((i) => i.kind), ["user", "tool", "assistant"]);
      const tool = sub.items[1] as any;
      assert.equal(tool.name, "Grep");
      assert.equal(tool.result.text, "src/parse.ts");
      assert.equal(sub.agent_type, withMeta ? "Explore" : null);
      assert.equal(sub.finished, withMeta ? true : false);
      assert.equal(subagentOf(session, "toolu_other"), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
