// The message box as a small rich editor, as in ChatGPT: the text is plain Markdown (what Claude
// Code gets), and the box shows it formatted while the person types: a bar on quote lines, a
// block for code, `code`, **bold** and headings. The marks stay visible but faint, so what is on
// screen is what is sent.
//
// It replaces a <textarea> and keeps the textarea's API on the element itself (value,
// selectionStart, selectionEnd, setSelectionRange, disabled, placeholder), so the rest of the page
// does not change. Every edit goes through `beforeinput`: the text changes, then the box is built
// again from it, with the cursor put back. It has its own undo (Cmd Z, Cmd Shift Z).

export function tidyPaste(text) {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/^\s*\n/, "").replace(/\n\s*$/, "");
}

export function richText(textarea) {
  const ed = document.createElement("div");
  ed.id = textarea.id;
  ed.className = (textarea.className + " rich").trim();
  ed.contentEditable = "true";
  ed.spellcheck = true;
  ed.setAttribute("role", "textbox");
  ed.setAttribute("aria-multiline", "true");
  ed.dataset.placeholder = textarea.placeholder || "";
  for (const a of textarea.getAttributeNames()) if (a.startsWith("aria-")) ed.setAttribute(a, textarea.getAttribute(a));
  textarea.replaceWith(ed);

  let value = "";
  let sel = [0, 0]; // the last selection inside the box
  let disabled = false;
  let composing = false;
  const undo = [], redo = [];
  let lastEdit = { at: 0, kind: "" };

  // --- the text to the screen ----------------------------------------------------------------------

  const span = (cls, t) => {
    const s = document.createElement("span");
    s.className = cls;
    s.textContent = t;
    return s;
  };

  // Class names have their own "rx-" prefix: the page's own .code, .empty and others would style them.

  // **bold**, `code`; the rest as it is.
  function inline(line, t) {
    const re = /(`+)([^`]+?)\1|\*\*([^*\n]+?)\*\*/g;
    let at = 0, m;
    while ((m = re.exec(t))) {
      if (m.index > at) line.append(t.slice(at, m.index));
      if (m[1]) {
        const c = span("rx-ic", "");
        c.append(span("rx-mk", m[1]), m[2], span("rx-mk", m[1]));
        line.append(c);
      } else {
        const b = span("rx-b", "");
        b.append(span("rx-mk", "**"), m[3], span("rx-mk", "**"));
        line.append(b);
      }
      at = m.index + m[0].length;
    }
    if (at < t.length) line.append(t.slice(at));
  }

  function render() {
    const lines = value.split("\n");
    const out = [];
    let fence = null; // the open fence ("```" or "~~~"), inside a code block
    for (const t of lines) {
      const line = document.createElement("div");
      line.className = "rx-ln";
      const f = t.match(/^\s*(```|~~~)/);
      if (fence) {
        line.classList.add("rx-code");
        if (f && f[1] === fence) {
          line.classList.add("rx-fence", "rx-end");
          fence = null;
          line.append(span("rx-mk", t));
        } else line.append(t);
      } else if (f) {
        fence = f[1];
        line.classList.add("rx-code", "rx-fence", "rx-start");
        line.append(span("rx-mk", t));
      } else if (/^>/.test(t)) {
        const m = t.match(/^>\s?/)[0];
        line.classList.add("rx-q");
        line.append(span("rx-mk", m));
        inline(line, t.slice(m.length));
      } else if (/^#{1,6}\s/.test(t)) {
        const m = t.match(/^#{1,6}\s/)[0];
        line.classList.add("rx-h");
        line.append(span("rx-mk", m));
        inline(line, t.slice(m.length));
      } else inline(line, t);
      if (!t) line.appendChild(document.createElement("br"));
      out.push(line);
    }
    ed.replaceChildren(...out);
    ed.classList.toggle("blank", value === "");
  }

  // --- offsets in the text <-> places on the screen ------------------------------------------------

  const lineOf = (node) => {
    while (node && node.parentNode !== ed) node = node.parentNode;
    return node;
  };

  // The offset in `value` of a DOM position.
  function offsetOf(node, off) {
    if (node === ed) {
      let n = 0;
      for (let i = 0; i < Math.min(off, ed.children.length); i++) n += ed.children[i].textContent.length + 1;
      return Math.min(n, value.length);
    }
    const line = lineOf(node);
    if (!line) return value.length;
    let n = 0;
    for (const l of ed.children) {
      if (l === line) break;
      n += l.textContent.length + 1;
    }
    // Characters in the line before the position.
    const r = document.createRange();
    r.setStart(line, 0);
    try {
      r.setEnd(node, off);
    } catch {
      return n;
    }
    return n + r.toString().length;
  }

  // The DOM position of an offset in `value`.
  function placeOf(at) {
    let n = 0;
    for (const l of ed.children) {
      const len = l.textContent.length;
      if (at <= n + len) {
        let left = at - n;
        const walk = document.createTreeWalker(l, NodeFilter.SHOW_TEXT);
        for (let t; (t = walk.nextNode()); ) {
          if (left <= t.data.length) return [t, left];
          left -= t.data.length;
        }
        return [l, 0];
      }
      n += len + 1;
    }
    const last = ed.lastElementChild;
    return last ? [last, last.childNodes.length] : [ed, 0];
  }

  function readSel() {
    const s = getSelection();
    if (!s.rangeCount) return sel;
    const r = s.getRangeAt(0);
    if (!ed.contains(r.startContainer)) return sel;
    const a = offsetOf(r.startContainer, r.startOffset), b = offsetOf(r.endContainer, r.endOffset);
    return (sel = [Math.min(a, b), Math.max(a, b)]);
  }

  function writeSel(a, b = a) {
    sel = [a, b];
    if (document.activeElement !== ed) return;
    const s = getSelection();
    const r = document.createRange();
    const [n1, o1] = placeOf(a), [n2, o2] = placeOf(b);
    r.setStart(n1, o1);
    r.setEnd(n2, o2);
    s.removeAllRanges();
    s.addRange(r);
    revealCaret(n2);
  }

  // The box scrolls with the cursor: it is built again after each edit, and the browser does not
  // bring the cursor into view by itself then.
  function revealCaret(node) {
    if (ed.scrollHeight <= ed.clientHeight) return;
    const s = getSelection();
    let rect = s.rangeCount ? s.getRangeAt(0).getBoundingClientRect() : null;
    // An empty line has no text to measure: use its line.
    if (!rect || (!rect.height && !rect.top)) rect = lineOf(node)?.getBoundingClientRect() ?? null;
    if (!rect) return;
    const box = ed.getBoundingClientRect();
    const pad = 6;
    if (rect.bottom > box.bottom - pad) ed.scrollTop += rect.bottom - box.bottom + pad;
    else if (rect.top < box.top + pad) ed.scrollTop -= box.top + pad - rect.top;
  }

  // --- edits ---------------------------------------------------------------------------------------

  function change(a, b, insert, kind) {
    const now = Date.now();
    // Typing runs into one undo step; a new kind of edit, or a pause, starts another.
    if (kind !== lastEdit.kind || now - lastEdit.at > 1000 || kind === "other") undo.push({ value, sel: [...sel] });
    if (undo.length > 200) undo.shift();
    redo.length = 0;
    lastEdit = { at: now, kind };
    value = value.slice(0, a) + insert + value.slice(b);
    render();
    writeSel(a + insert.length);
    ed.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function history(from, to) {
    const s = from.pop();
    if (!s) return;
    to.push({ value, sel: [...sel] });
    value = s.value;
    render();
    writeSel(...s.sel);
    lastEdit = { at: 0, kind: "" };
    ed.dispatchEvent(new Event("input", { bubbles: true }));
  }

  ed.addEventListener("beforeinput", (e) => {
    if (disabled) return e.preventDefault();
    if (e.inputType === "insertCompositionText") return; // the browser shows it; compositionend reads it
    e.preventDefault();
    const [s0, s1] = readSel();
    let [a, b] = [s0, s1];
    const tr = e.getTargetRanges?.()[0];
    if (tr) {
      a = offsetOf(tr.startContainer, tr.startOffset);
      b = offsetOf(tr.endContainer, tr.endOffset);
    }
    const t = e.inputType;
    if (t === "historyUndo") return history(undo, redo);
    if (t === "historyRedo") return history(redo, undo);
    if (t === "insertParagraph" || t === "insertLineBreak") return change(s0, s1, "\n", "other");
    if (t.startsWith("insert")) {
      let data = e.data ?? e.dataTransfer?.getData("text/plain") ?? "";
      // Text copied from a web page brings a line break per block: no empty lines at the ends,
      // and at most one empty line in a row.
      if (t === "insertFromPaste" || t === "insertFromDrop") data = tidyPaste(data);
      return change(tr ? a : s0, tr ? b : s1, data.replace(/\r\n?/g, "\n"), t === "insertText" ? "type" : "other");
    }
    if (t.startsWith("delete")) {
      if (a === b) {
        // No range from the browser: one character before or after the cursor.
        if (t.includes("Backward") && a > 0) a -= 1;
        else if (t.includes("Forward") && b < value.length) b += 1;
      }
      return change(a, b, "", "delete");
    }
  });

  ed.addEventListener("compositionstart", () => (composing = true));
  ed.addEventListener("compositionend", () => {
    composing = false;
    // The browser put the composed text in the box: read the box back.
    const text = [...ed.children].map((l) => l.textContent).join("\n");
    const at = readSel()[1];
    undo.push({ value, sel: [...sel] });
    redo.length = 0;
    value = text;
    render();
    writeSel(at);
    ed.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // Cmd Z and Cmd Shift Z, also where the browser sends no history event.
  ed.addEventListener("keydown", (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || composing) return;
    const k = e.key.toLowerCase();
    if (k === "z" || k === "y") {
      e.preventDefault();
      if (k === "y" || e.shiftKey) history(redo, undo);
      else history(undo, redo);
    }
  });

  // Copy and cut give the plain text.
  for (const type of ["copy", "cut"]) {
    ed.addEventListener(type, (e) => {
      const [a, b] = readSel();
      if (a === b) return;
      e.preventDefault();
      e.clipboardData.setData("text/plain", value.slice(a, b));
      if (type === "cut" && !disabled) change(a, b, "", "other");
    });
  }

  document.addEventListener("selectionchange", () => {
    if (document.activeElement === ed && !composing) readSel();
  });
  ed.addEventListener("focus", () => {
    // A click puts the cursor itself; otherwise go back to where it was.
    requestAnimationFrame(() => {
      const s = getSelection();
      if (!s.rangeCount || !ed.contains(s.getRangeAt(0).startContainer)) writeSel(...sel);
    });
  });

  // --- the textarea's API --------------------------------------------------------------------------

  Object.defineProperties(ed, {
    value: {
      get: () => value,
      set: (v) => {
        const next = String(v ?? "").replace(/\r\n?/g, "\n");
        // The page set the text (a completion, a quote, a draft): one undo step.
        if (next !== value) {
          undo.push({ value, sel: [...sel] });
          redo.length = 0;
          lastEdit = { at: 0, kind: "" };
        }
        value = next;
        render();
        writeSel(value.length);
      },
    },
    selectionStart: { get: () => (document.activeElement === ed ? readSel() : sel)[0] },
    selectionEnd: { get: () => (document.activeElement === ed ? readSel() : sel)[1] },
    setSelectionRange: { value: (a, b = a) => writeSel(Math.max(0, Math.min(a, value.length)), Math.max(0, Math.min(b, value.length))) },
    disabled: {
      get: () => disabled,
      set: (v) => {
        disabled = !!v;
        ed.contentEditable = disabled ? "false" : "true";
        ed.setAttribute("aria-disabled", String(disabled));
      },
    },
    placeholder: {
      get: () => ed.dataset.placeholder,
      set: (v) => (ed.dataset.placeholder = v),
    },
  });

  render();
  return ed;
}
