import { test } from "node:test";
import assert from "node:assert/strict";
import { pickPrs, checksOf, mergeBlock, toArchive, type GhPr } from "../src/prs.ts";

const pr = (o: Partial<GhPr>): GhPr => ({
  number: 1, title: "t", url: "u", state: "OPEN", isDraft: false, isCrossRepository: false, headRefName: "b", baseRefName: "staging",
  headRefOid: "abc", createdAt: "2026-12-20T00:00:00Z", mergedAt: null, closedAt: null, mergeable: "MERGEABLE", reviewDecision: "",
  statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }], ...o,
});
const ready = { busy: false, unpushed: false, noChecksFor: 0 };

test("a branch's pull request is the open one, else the newest; forks are not the branch's", () => {
  const m = pickPrs([pr({ number: 5, state: "MERGED" }), pr({ number: 3, state: "OPEN" }), pr({ number: 9, state: "CLOSED", isCrossRepository: true })]);
  assert.equal(m.get("b")!.number, 3);
  assert.equal(pickPrs([pr({ number: 5, state: "MERGED" }), pr({ number: 7, state: "MERGED" })]).get("b")!.number, 7);
});

test("checks: running, failed, cancelled, status contexts", () => {
  assert.equal(checksOf([]).checks, "none");
  assert.equal(checksOf([{ __typename: "CheckRun", name: "a", status: "IN_PROGRESS", conclusion: null }]).checks, "pending");
  assert.equal(checksOf([{ __typename: "StatusContext", context: "Vercel", state: "PENDING" }]).checks, "pending");
  assert.deepEqual(checksOf([{ __typename: "CheckRun", name: "a", status: "COMPLETED", conclusion: "CANCELLED" }]), { checks: "failing", failing: ["a"] });
  assert.equal(checksOf([{ __typename: "CheckRun", name: "a", status: "COMPLETED", conclusion: "SKIPPED" }, { __typename: "StatusContext", context: "v", state: "SUCCESS" }]).checks, "passing");
});

test("merge when ready waits for checks, drafts, conflicts, reviews, work and unpushed commits", () => {
  assert.equal(mergeBlock(pr({}), ready), null);
  assert.match(mergeBlock(pr({ isDraft: true }), ready)!, /draft/);
  assert.match(mergeBlock(pr({}), { ...ready, busy: true })!, /works/);
  assert.match(mergeBlock(pr({}), { ...ready, unpushed: true })!, /not pushed/);
  assert.match(mergeBlock(pr({ statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "QUEUED" }] }), ready)!, /checks/);
  assert.match(mergeBlock(pr({ statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "FAILURE" }] }), ready)!, /failed \(ci\)/);
  assert.match(mergeBlock(pr({ mergeable: "CONFLICTING" }), ready)!, /conflicts/);
  assert.match(mergeBlock(pr({ mergeable: "UNKNOWN" }), ready)!, /not checked/);
  assert.match(mergeBlock(pr({ reviewDecision: "CHANGES_REQUESTED" }), ready)!, /changes/);
  // No check at all: merges after five minutes with none.
  assert.match(mergeBlock(pr({ statusCheckRollup: [] }), ready)!, /start/);
  assert.equal(mergeBlock(pr({ statusCheckRollup: [] }), { ...ready, noChecksFor: 6 * 60_000 }), null);
});

test("auto-archive: sessions from before the close, after they are quiet", () => {
  const now = Date.parse("2026-12-20T12:00:00Z");
  const closed = "2026-12-20T11:00:00Z";
  const s = (id: string, started: string, updated: string, busy = false) => ({ id, started_at: started, updated_at: updated, busy });
  assert.deepEqual(toArchive([s("a", "2026-12-20T10:00:00Z", "2026-12-20T11:05:00Z"), s("later", "2026-12-20T11:30:00Z", "2026-12-20T11:40:00Z")], closed, now), ["a"]);
  assert.equal(toArchive([s("a", "2026-12-20T10:00:00Z", "2026-12-20T11:59:00Z")], closed, now), "wait");
  assert.equal(toArchive([s("a", "2026-12-20T10:00:00Z", "2026-12-20T11:00:00Z", true)], closed, now), "wait");
  // A later session in use does not hold back the archive of the earlier ones.
  assert.deepEqual(toArchive([s("a", "2026-12-20T10:00:00Z", "2026-12-20T11:00:00Z"), s("later", "2026-12-20T11:30:00Z", "2026-12-20T11:59:00Z", true)], closed, now), ["a"]);
});
