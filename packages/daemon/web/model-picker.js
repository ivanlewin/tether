import { readApiResponse } from "/web/api.js";

const names = { claude: "Claude Code", codex: "Codex", agy: "Antigravity" };
const AGENTS = ["claude", "codex", "agy"];
const TAB = { claude: "agentTabClaude", codex: "agentTabCodex", agy: "agentTabAgy" };
const $ = (id) => document.getElementById(id);
const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

export function createModelPicker(onSelect, cwd) {
  const control = $("modelControl"), trigger = $("modelTrigger"), menu = $("modelMenu");
  const list = $("modelList"), note = $("modelNote"), custom = $("customModel");
  let selected = { agent: "claude", model: "" };
  let browsing = "claude", request = 0;
  const catalogs = new Map();
  const key = () => `${browsing}\0${cwd() || ""}`;
  const label = () => {
    const catalog = catalogs.get(`${selected.agent}\0${cwd() || ""}`) || [];
    return catalog.find((m) => m.id === selected.model)?.name || selected.model;
  };
  function renderTrigger() {
    $("modelLabel").textContent = [names[selected.agent], label()].filter(Boolean).join(" · ");
    trigger.title = "Choose agent and model";
  }
  function close(focus = false) {
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (focus) trigger.focus();
  }
  function choose(model) {
    selected = { agent: browsing, model };
    renderTrigger(); close(true); onSelect({ ...selected });
  }
  function option(id, name, detail) {
    const button = make("button", "model-option");
    button.type = "button";
    button.setAttribute("aria-pressed", String(selected.agent === browsing && selected.model === id));
    const text = make("span", "model-option-text");
    text.append(make("span", "model-option-name", name));
    if (detail) text.append(make("span", "model-option-detail", detail));
    button.append(text, make("span", "model-check", "✓"));
    button.onclick = () => choose(id);
    return button;
  }
  function renderModels(models) {
    list.replaceChildren(option("", "Default", `Use ${names[browsing]} settings`));
    for (const model of models) list.append(option(model.id, model.name));
    if (selected.agent === browsing && selected.model && !models.some((m) => m.id === selected.model)) list.append(option(selected.model, selected.model, "Custom model"));
  }
  async function load(force = false) {
    const seq = ++request;
    custom.hidden = true;
    $("customModelToggle").hidden = false;
    $("customModelToggle").setAttribute("aria-expanded", "false");
    note.replaceChildren();
    list.setAttribute("aria-labelledby", TAB[browsing]);
    for (const tab of menu.querySelectorAll("[data-agent]")) {
      tab.setAttribute("aria-selected", String(tab.dataset.agent === browsing));
      tab.tabIndex = tab.dataset.agent === browsing ? 0 : -1;
    }
    const cached = catalogs.get(key());
    renderModels(cached || []);
    if (cached && !force) return;
    note.textContent = "Loading models…";
    try {
      const query = new URLSearchParams({ agent: browsing });
      if (cwd()) query.set("cwd", cwd());
      const data = await readApiResponse(await fetch(`/models?${query}`), "Could not load models");
      if (seq !== request) return;
      if (!Array.isArray(data.models)) throw new Error("Tether returned an invalid model list.");
      catalogs.set(key(), data.models);
      note.replaceChildren(); renderModels(data.models); renderTrigger();
    } catch (e) {
      if (seq !== request) return;
      if (e.code === "outdated_daemon") { list.replaceChildren(); $("customModelToggle").hidden = true; }
      note.replaceChildren(make("span", "model-error", e.message));
      const retry = make("button", "model-retry", "Try again");
      retry.type = "button"; retry.onclick = () => load(true);
      note.append(retry);
    }
  }
  function open() {
    browsing = selected.agent;
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    load();
    menu.querySelector(`[data-agent="${browsing}"]`).focus();
  }
  trigger.onclick = () => menu.hidden ? open() : close();
  trigger.onkeydown = (e) => { if (e.key === "ArrowDown") { e.preventDefault(); open(); } };
  for (const tab of menu.querySelectorAll("[data-agent]")) tab.onclick = () => { browsing = tab.dataset.agent; load(); };
  menu.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(true); }
    if (["ArrowLeft", "ArrowRight"].includes(e.key) && e.target.matches("[data-agent]")) {
      e.preventDefault(); browsing = AGENTS[(AGENTS.indexOf(browsing) + (e.key === "ArrowRight" ? 1 : AGENTS.length - 1)) % AGENTS.length];
      menu.querySelector(`[data-agent="${browsing}"]`).focus(); load();
    }
    if (["ArrowDown", "ArrowUp"].includes(e.key) && !e.target.matches("input")) {
      const options = [...list.querySelectorAll("button")];
      const index = options.indexOf(document.activeElement);
      if (options.length) { e.preventDefault(); options[(index + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length].focus(); }
    }
  });
  $("customModelToggle").onclick = () => {
    custom.hidden = !custom.hidden;
    $("customModelToggle").setAttribute("aria-expanded", String(!custom.hidden));
    if (!custom.hidden) { $("customModelId").value = selected.agent === browsing ? selected.model : ""; $("customModelId").focus(); }
  };
  const applyCustom = () => { const id = $("customModelId").value.trim(); if (id) choose(id); };
  $("customModelApply").onclick = applyCustom;
  $("customModelId").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); applyCustom(); } };
  document.addEventListener("click", (e) => { if (!control.contains(e.target)) close(); });
  control.addEventListener("focusout", () => setTimeout(() => { if (!control.contains(document.activeElement)) close(); }, 0));
  renderTrigger();
  return {
    setSelection(agent, model = "") { ++request; browsing = agent; selected = { agent, model }; renderTrigger(); close(); },
    setDisabled(disabled) { trigger.disabled = disabled; if (disabled) close(); },
    close,
  };
}
