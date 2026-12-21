import { test } from "node:test";
import assert from "node:assert/strict";
import { nativeBody, nativeId, nativeUrl, tetherId } from "../src/ids.ts";

const ID = "47438684-0ca6-4ee2-a35b-a754f8792450";

test("a Tether id is tether_ and the agent's own id, both ways", () => {
  assert.equal(tetherId(ID), `tether_${ID}`);
  assert.equal(tetherId(`tether_${ID}`), `tether_${ID}`);
  assert.equal(nativeId(`tether_${ID}`), ID);
  assert.equal(nativeId(ID), ID);
});

test("requests with Tether ids reach the routes with the agent's own id", () => {
  const u = new URL(`http://localhost/sessions/tether_${ID}/image/tether_${ID}/0?session=tether_${ID}&cwd=/x`);
  nativeUrl(u);
  assert.equal(u.pathname, `/sessions/${ID}/image/${ID}/0`);
  assert.equal(u.searchParams.get("session"), ID);
  const plain = new URL(`http://localhost/sessions/${ID}/transcript`);
  nativeUrl(plain);
  assert.equal(plain.pathname, `/sessions/${ID}/transcript`);
  assert.deepEqual(nativeBody({ session_id: `tether_${ID}`, text: "hi" }), { session_id: ID, text: "hi" });
  assert.deepEqual(nativeBody({ text: "hi" }), { text: "hi" });
});
