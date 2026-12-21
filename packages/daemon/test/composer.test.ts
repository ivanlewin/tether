import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

// Exercise the real navigation/draft/size functions with the layout contract of a hidden element:
// scrollHeight is zero until its ancestor is shown. No copied version of the app functions.
const source = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
const functions = ["open", "newSession", "readDraft", "loadDraft", "grow"].map((name) => {
  const start = source.indexOf(`function ${name}(`);
  return source.slice(start, source.indexOf("\n}\n", start) + 3);
}).join("\n");

for (const target of ["new", "existing"]) for (const draft of ["", "Saved draft\nwith a second line\nand a third line"]) {
  test(`first opening ${target} session sizes ${draft ? "restored draft" : "empty message area"} after revealing the composer`, () => {
    const composer = { hidden: true };
    const text = { value: "", style: { height: "" }, focus() {}, get scrollHeight() { return composer.hidden ? 0 : this.value.includes("\n") ? 72 : 24; } };
    const elements = new Map<string, any>([["composer", composer], ["text", text]]);
    const node = () => ({ hidden: false, append() {}, appendChild() {}, replaceChildren() {}, classList: { remove() {} } });
    const context = createContext({
      current: null, newCwd: null, sess: null, act: null, run: null, pending: [], startedIn: null,
      es: null, firstId: null, draftFor: null, text, DRAFT: "draft.",
      atts: [], draftAtts: new Map(), IMG: /^image\//, renderTray() {},
      $: (id: string) => { if (!elements.has(id)) elements.set(id, node()); return elements.get(id); },
      localStorage: { getItem: () => draft ? JSON.stringify({ text: draft }) : null },
      draftKey: () => "draft.test", saveDraft() {}, stopVoice() {}, voiceOn: () => false,
      modelPicker: { close() {} }, paintHeaderPr() {}, resetQueue() {}, stopReading() {}, stopDictation() {}, closeFind() {}, renderGroups() {},
      setStatus() {}, compose() {}, sendOrStop() {}, nodes: new Map(), conv: node(), el: node,
      home: (p: string) => p, innerHeight: 800,
      document: { title: "", body: node() },
      EventSource: class { addEventListener() {} },
    });
    runInContext(functions, context);
    runInContext(target === "new" ? 'newSession("/tmp/project", false)' : 'open("test-session", false)', context);
    assert.equal(composer.hidden, false);
    assert.equal(text.value, draft);
    assert.equal(text.style.height, draft ? "72px" : "24px");
  });
}
