// The Tether id of a session: "tether_" + the agent's own session id (a Claude Code, Codex or
// Antigravity UUID). People and other agents see and copy this form, so the id says where it is
// from. Inside, Tether keeps the agent's own id: Claude Code resume, its panel link and the
// file names need it. Every input takes both forms.
export const TETHER_PREFIX = "tether_";

export function tetherId(id: string): string {
  return id.startsWith(TETHER_PREFIX) ? id : TETHER_PREFIX + id;
}

export function nativeId(id: string): string {
  return id.startsWith(TETHER_PREFIX) ? id.slice(TETHER_PREFIX.length) : id;
}

// Removes the prefix from the ids in a request: path segments, ?session= and body.session_id.
export function nativeUrl(url: URL): void {
  url.pathname = url.pathname.replace(/\/tether_(?=[0-9a-f-]{36}(?:\/|$))/g, "/");
  const s = url.searchParams.get("session");
  if (s?.startsWith(TETHER_PREFIX)) url.searchParams.set("session", nativeId(s));
}

export function nativeBody<T>(body: T): T {
  const b = body as { session_id?: unknown } | null;
  if (b && typeof b === "object" && typeof b.session_id === "string") b.session_id = nativeId(b.session_id);
  return body;
}
