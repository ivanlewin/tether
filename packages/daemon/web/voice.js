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
  const me = (v = { session_id: session_id ?? null, native: !!native, meters: [], speaking: false, muted: false, level: 0, caption: { who: null, text: "" } });
  show("connecting");
  hooks.onChange?.();
  if (native) return startNative(me, { cwd, session_id, title, agent, model });
  try {
    me.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch {
    return finish("The browser did not give access to the microphone. Allow it for this page, then try again.", true);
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
    const r = await post("/talk", { sdp: pc.localDescription.sdp, cwd, session_id: session_id ?? undefined, title, agent, model, voice: chosenVoice() ?? undefined });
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
