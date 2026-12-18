// Voice mode: a live, two-way conversation. GPT-Live hears the person over WebRTC, takes turns,
// lets them interrupt and speaks; the daemon (talk.ts) gives every real request to Claude Code in
// the open session. The conversation itself shows in the page as usual. See DESIGN.md, "Voice".
const $ = (id) => document.getElementById(id);

const LABELS = { connecting: "Connecting…", listening: "Listening", speaking: "Speaking", muted: "Muted", standby: "Standby. Talk to wake it." };

let v = null; // the conversation that is on
let hooks = {};

export const voiceOn = () => !!v;

// The chosen voice, kept in this browser (a convenience: the daemon has its own default).
export function chosenVoice() {
  try {
    return localStorage.getItem("tether.voice");
  } catch {
    return null;
  }
}
export function chooseVoice(name) {
  try {
    localStorage.setItem("tether.voice", name);
  } catch {}
}
export const voiceSession = () => v?.session_id ?? null;

function post(path, body) {
  return fetch(path, { method: "POST", headers: { "x-tether": "1", "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
}

// hooks: onHeard(text) (the words that went to Claude Code), onSession(id) (a new session has its
// id), onChange() (on and off), onNotice(text, isError).
// native: the Mac's microphone and speaker through the daemon (the VS Code tab, where the page
// cannot use the microphone); otherwise WebRTC from this page.
export async function startVoice({ cwd, session_id, title, native, agent, model }, h) {
  if (v) return;
  hooks = h;
  clearTimeout(prepTimer);
  const me = (v = { session_id: session_id ?? null, native: !!native, meters: [], speaking: false, muted: false, level: 0, caption: { who: null, text: "" } });
  show("connecting");
  hooks.onChange?.();
  if (native) return startNative(me, { cwd, session_id, title, agent, model });
  const target = { cwd, session_id: session_id ?? undefined, title, agent, model, voice: chosenVoice() ?? undefined };
  const ready = takePrep(target);
  const micAsked = navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  micAsked.catch(() => {});
  try {
    if (ready && (await startPrepared(me, ready, micAsked, target))) return;
  } catch (e) {
    return finish(e.message || String(e), true);
  }
  if (v !== me) return;
  try {
    me.mic = await micAsked;
  } catch {
    return finish(MIC_DENIED, true);
  }
  try {
    const pc = (me.pc = new RTCPeerConnection());
    me.audio = new Audio();
    me.audio.autoplay = true;
    pc.ontrack = (e) => {
      me.audio.srcObject = e.streams[0];
      meter(me, e.streams[0], "remote");
    };
    pc.addTrack(me.mic.getAudioTracks()[0], me.mic);
    meter(me, me.mic, "mic");
    pc.onconnectionstatechange = () => {
      if (v === me && ["failed", "closed"].includes(pc.connectionState)) finish("The voice connection ended.", true);
    };
    me.dc = pc.createDataChannel("oai-events");
    me.dc.onmessage = (m) => onLive(me, JSON.parse(m.data));
    await pc.setLocalDescription(await pc.createOffer());
    await iceDone(pc);
    const r = await post("/talk", { sdp: pc.localDescription.sdp, ...target });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.message || `The daemon returned ${r.status}.`);
    if (v !== me) return post(`/talk/${j.talk_id}/close`);
    me.talkId = j.talk_id;
    await pc.setRemoteDescription({ type: "answer", sdp: j.sdp });
    listen(me);
  } catch (e) {
    finish(e.message || String(e), true);
  }
}

const MIC_DENIED = "The browser did not give access to the microphone. Allow it for this page, then try again.";

// Instant Connect: the connection that prepareVoice made. The page applies its answer at once (no
// request to OpenAI waits), and the microphone joins the connection when the browser gives it.
// false: the daemon refused the ticket (another conversation); the press then connects as before.
async function startPrepared(me, p, micAsked, target) {
  const { pc, dc, sender } = p;
  me.pc = pc;
  me.dc = dc;
  me.prepared = true;
  me.audio = new Audio();
  me.audio.autoplay = true;
  pc.ontrack = (e) => {
    me.audio.srcObject = e.streams[0];
    meter(me, e.streams[0], "remote");
  };
  pc.onconnectionstatechange = () => {
    if (v === me && ["failed", "closed"].includes(pc.connectionState)) finish("The voice connection ended.", true);
  };
  dc.onmessage = (m) => onLive(me, JSON.parse(m.data));
  const r = await post("/talk", { prepared: p.prep_id, ...target });
  const j = await r.json().catch(() => ({}));
  if (r.status === 409 && j.error === "stale_ticket") {
    pc.close();
    me.pc = me.dc = null;
    me.prepared = false;
    return false;
  }
  if (!r.ok) throw new Error(j.message || `The daemon returned ${r.status}.`);
  if (v !== me) {
    post(`/talk/${j.talk_id}/close`);
    return true;
  }
  me.talkId = j.talk_id;
  listen(me);
  await pc.setRemoteDescription({ type: "answer", sdp: p.answer });
  let mic;
  try {
    mic = await micAsked;
  } catch {
    finish(MIC_DENIED, true);
    return true;
  }
  if (v !== me) {
    mic.getTracks().forEach((t) => t.stop());
    return true;
  }
  me.mic = mic;
  const track = mic.getAudioTracks()[0];
  track.enabled = !me.muted;
  await sender.replaceTrack(track);
  meter(me, mic, "mic");
  return true;
}

// The daemon attaches to the session when the page knows its id (session.started).
function attachPrepared(me, live_id) {
  if (!me.prepared || me.attached || !me.talkId) return;
  me.attached = true;
  post(`/talk/${me.talkId}/attach`, { live_id })
    .then(async (r) => {
      if (!r.ok && v === me) finish((await r.json().catch(() => ({}))).message || "The voice could not reach Claude Code.", true);
    })
    .catch(() => v === me && finish("The voice could not reach Claude Code.", true));
}

// --- Instant Connect -----------------------------------------------------------------------------
// Before the person presses the mic, the page makes its WebRTC offer, and the daemon gets a
// connection ticket for it (POST /talk/prepare). A ticket costs nothing until it is used and lasts
// 5 hours. In the VS Code tab (native), the daemon opens GPT-Live's WebSocket instead.

const PREP_MS = 30 * 60_000;
let prep = null; // { key, at, pc, dc, sender, pending, prep_id, answer, expires_at }
let prepTimer = null;
let lastTarget = null;
let warmedAt = 0;
let failedAt = 0;

// The parts of a target that change the GPT-Live session (talk.ts, targetKey).
const keyOf = (t) => JSON.stringify([t.cwd, t.session_id ?? null, t.title ?? null, t.agent ?? null, chosenVoice() ?? null]);

// target: what the mic would start now ({ cwd, session_id, title, agent, model, native }).
export function prepareVoice(target) {
  lastTarget = target?.cwd ? target : null;
  clearTimeout(prepTimer);
  if (!v && lastTarget) prepTimer = setTimeout(() => prepareNow(lastTarget), 800);
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") prepareVoice(lastTarget);
});

async function prepareNow(t) {
  if (v || document.visibilityState !== "visible" || Date.now() - failedAt < 60_000) return;
  if (t.native) {
    if (Date.now() - warmedAt < 60_000) return;
    warmedAt = Date.now();
    return void post("/talk/prepare", { native: true }).catch(() => {});
  }
  if (typeof RTCPeerConnection === "undefined") return;
  const key = keyOf(t);
  // A fresh one after PREP_MS: the offer's network addresses can change (another Wi-Fi).
  if (prep?.key === key && (prep.pending || (prep.expires_at * 1000 > Date.now() + 10 * 60_000 && Date.now() - prep.at < PREP_MS))) return;
  dropPrep();
  const mine = (prep = { key, pending: true, at: Date.now() });
  try {
    const pc = (mine.pc = new RTCPeerConnection());
    // Audio in the offer, without the microphone: the browser asks for it only on the press.
    mine.sender = pc.addTransceiver("audio").sender;
    mine.dc = pc.createDataChannel("oai-events");
    await pc.setLocalDescription(await pc.createOffer());
    await iceDone(pc);
    if (prep !== mine) return;
    const r = await post("/talk/prepare", { sdp: pc.localDescription.sdp, cwd: t.cwd, session_id: t.session_id ?? undefined, title: t.title, agent: t.agent, model: t.model, voice: chosenVoice() ?? undefined });
    const j = await r.json().catch(() => ({}));
    if (prep !== mine) return;
    if (!r.ok) throw new Error(j.message);
    Object.assign(mine, { pending: false, prep_id: j.prep_id, answer: j.sdp, expires_at: j.expires_at });
  } catch {
    // The press then connects as before.
    failedAt = Date.now();
    if (prep === mine) dropPrep();
  }
}

function dropPrep() {
  try {
    prep?.pc?.close();
  } catch {}
  prep = null;
}

// The prepared connection, when it fits this target; otherwise none (and it is closed).
function takePrep(t) {
  const p = prep;
  prep = null;
  if (p && !p.pending && p.key === keyOf(t) && p.expires_at * 1000 > Date.now() + 60_000 && Date.now() - p.at < PREP_MS && p.pc.signalingState === "have-local-offer") return p;
  try {
    p?.pc?.close();
  } catch {}
  return null;
}

async function startNative(me, { cwd, session_id, title, agent, model }) {
  try {
    const r = await post("/talk", { native: true, cwd, session_id: session_id ?? undefined, title, agent, model, voice: chosenVoice() ?? undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.message || `The daemon returned ${r.status}.`);
    if (v !== me) return post(`/talk/${j.talk_id}/close`);
    me.talkId = j.talk_id;
    listen(me);
  } catch (e) {
    finish(e.message || String(e), true);
  }
}

function listen(me) {
  me.es = new EventSource(`/talk/${me.talkId}/events`);
  me.es.onmessage = (m) => onTalk(me, JSON.parse(m.data));
  // The daemon restarted or stopped: the voice cannot reach Claude Code any more, so it ends
  // (GPT-Live itself would go on talking).
  me.es.onerror = () => {
    if (me.es.readyState === EventSource.CLOSED && v === me) finish("The voice ended: Tether restarted. Start it again.", true);
  };
}

export function stopVoice() {
  if (v) finish();
}

export function toggleMute() {
  if (!v?.mic && !v?.native) return;
  if (v.native && !v.talkId) return;
  v.muted = !v.muted;
  if (v.native) post(`/talk/${v.talkId}/mute`, { muted: v.muted });
  else v.mic.getAudioTracks().forEach((t) => (t.enabled = !v.muted));
  $("mute").setAttribute("aria-pressed", String(v.muted));
  show(v.muted ? "muted" : v.speaking ? "speaking" : "listening");
}

function finish(message, isError) {
  const me = v;
  if (!me) return;
  v = null;
  if (me.talkId) post(`/talk/${me.talkId}/close`).catch(() => {});
  try { me.dc?.close(); } catch {}
  try { me.pc?.close(); } catch {}
  me.mic?.getTracks().forEach((t) => t.stop());
  if (me.audio) me.audio.srcObject = null;
  me.ctx?.close().catch(() => {});
  me.es?.close();
  $("voice").hidden = true;
  $("mute").setAttribute("aria-pressed", "false");
  hooks.onChange?.();
  if (message) hooks.onNotice?.(message, isError);
}

function iceDone(pc) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((r) => {
    const t = setTimeout(r, 2000);
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState === "complete") {
        clearTimeout(t);
        r();
      }
    });
  });
}

// --- events --------------------------------------------------------------------------------------

// From GPT-Live, on the data channel: the state of the conversation and what each side says.
function onLive(me, e) {
  if (v !== me) return;
  switch (e.type) {
    case "session.started":
      attachPrepared(me, e.session?.id);
      show("listening");
      break;
    case "session.input_transcript.delta":
      caption(me, "you", e.delta);
      break;
    case "session.output_transcript.delta":
      caption(me, "voice", e.delta);
      me.speaking = true;
      if (!me.muted) show("speaking");
      clearTimeout(me.speakTimer);
      me.speakTimer = setTimeout(() => {
        me.speaking = false;
        if (v === me && !me.muted) show("listening");
      }, 1200);
      break;
    case "session.paused":
      show("standby");
      break;
    case "session.resumed":
      show("listening");
      break;
    case "error": {
      const msg = e.error?.message || "error";
      // Without "Responses: Write" on the key, GPT-Live cannot compact a long conversation.
      if (/compaction is disabled/i.test(msg)) hooks.onNotice?.("The voice keeps only the recent part of a long conversation (the OpenAI key has no Responses: Write permission).");
      else hooks.onNotice?.("Voice: " + msg, true);
      break;
    }
  }
}

// From the daemon (talk.ts).
function onTalk(me, w) {
  if (v !== me) return;
  switch (w.type) {
    // Mac audio: the daemon sends what WebRTC's data channel and meters give the page.
    case "audio":
      if (!me.muted) show("listening");
      break;
    case "caption":
      onLive(me, { type: w.who === "you" ? "session.input_transcript.delta" : "session.output_transcript.delta", delta: w.delta });
      break;
    case "level": {
      const level = Math.min(1, (me.speaking ? w.out : me.muted ? 0 : w.mic) * 6);
      me.level = me.level * 0.5 + level * 0.5;
      $("orb").style.setProperty("--level", me.level.toFixed(3));
      break;
    }
    case "heard":
      hooks.onHeard?.(w.text);
      break;
    case "session":
      me.session_id = w.session_id;
      hooks.onSession?.(w.session_id);
      break;
    case "error":
      hooks.onNotice?.(w.message, true);
      break;
    case "notice":
      hooks.onNotice?.(w.message, false);
      break;
    case "ended":
      finish(/person ended/.test(w.reason) ? null : w.reason, false);
      break;
  }
}

// --- the strip -----------------------------------------------------------------------------------

function show(state) {
  $("voice").hidden = false;
  $("voice").dataset.state = state;
  $("vstate").textContent = LABELS[state] ?? state;
}

function caption(me, who, delta) {
  if (!delta) return;
  if (me.caption.who !== who) me.caption = { who, text: "" };
  me.caption.text += delta;
  const c = $("vcap");
  c.dataset.who = who;
  c.textContent = (who === "you" ? "You: " : "") + me.caption.text.trim().slice(-300);
}

// The orb follows the voice that is on: the person's while they talk, the assistant's while it speaks.
function meter(me, stream, kind) {
  me.ctx ??= new AudioContext();
  const an = me.ctx.createAnalyser();
  an.fftSize = 512;
  me.ctx.createMediaStreamSource(stream).connect(an);
  me.meters.push({ kind, an, buf: new Float32Array(an.fftSize) });
  if (me.meters.length === 1) requestAnimationFrame(() => tick(me, 0));
}

function tick(me, smooth) {
  if (v !== me) return $("orb").style.setProperty("--level", 0);
  const m = me.meters.find((x) => x.kind === (me.speaking ? "remote" : "mic"));
  let level = 0;
  if (m && !(m.kind === "mic" && me.muted)) {
    m.an.getFloatTimeDomainData(m.buf);
    let sum = 0;
    for (const x of m.buf) sum += x * x;
    level = Math.min(1, Math.sqrt(sum / m.buf.length) * 6);
  }
  smooth = smooth * 0.7 + level * 0.3;
  $("orb").style.setProperty("--level", smooth.toFixed(3));
  requestAnimationFrame(() => tick(me, smooth));
}
