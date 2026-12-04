import { test } from "node:test";
import assert from "node:assert/strict";
import { readApiResponse } from "../web/api.js";

test("a newer page reports an older daemon's 404 as an update requirement", async () => {
  await assert.rejects(readApiResponse(new Response(JSON.stringify({ error: "not_found" }), { status: 404 })), /background service is out of date.*Restart Tether/);
});
test("Codex errors retain the server's cause", async () => {
  await assert.rejects(readApiResponse(new Response(JSON.stringify({ message: "Cannot start Codex: ENOENT" }), { status: 502 })), /Cannot start Codex: ENOENT/);
});
test("non-JSON failures include status instead of a generic failure", async () => {
  await assert.rejects(readApiResponse(new Response("Bad gateway", { status: 502 }), "Could not load models"), /Could not load models \(HTTP 502\)/);
});
test("successful models pass through unchanged", async () => {
  assert.deepEqual(await readApiResponse(new Response('{"models":[{"id":"test"}]}')), { models: [{ id: "test" }] });
});
