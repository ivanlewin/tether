// Attachments from the composer: pictures and files that the person pastes, drops or picks. The page
// uploads each one first (POST /attachments); a message then names them by id. Pictures go to Claude
// Code as image blocks, as when the person pastes one in Claude Code. Other files stay on disk, and
// the message gives their paths, so Claude Code reads them with its own tools. See DESIGN.md,
// "Web app".
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_DB_PATH } from "./db.ts";

export const ATTACH_DIR = join(dirname(process.env.TETHER_DB ?? DEFAULT_DB_PATH), "attachments");
export const MAX_UPLOAD = 50 * 1024 * 1024;
// The API takes pictures of at most 5 MB; a larger one goes as a file.
const MAX_IMAGE = 5 * 1024 * 1024;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
// Paths of the other files follow this line in the message; transcript.ts shows them as files.
export const FILES_MARK = "Attached files (from Tether):";

export type Attachment = { id: string; name: string; mime: string; size: number };

export class AttachError extends Error {}

function safeName(name: string): string {
  const n = name.replace(/[/\\\0]/g, "_").replace(/^\.+/, "").trim().slice(0, 120);
  return n || "file";
}

export function saveAttachment(name: string, mime: string, data: Buffer): Attachment {
  if (!data.length) throw new AttachError("The file is empty.");
  if (data.length > MAX_UPLOAD) throw new AttachError("The file is larger than 50 MB.");
  const id = randomUUID();
  const dir = join(ATTACH_DIR, id);
  mkdirSync(dir, { recursive: true });
  let file = safeName(name);
  // A pasted picture can come without an extension; the extension tells its type later.
  const ext = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }[mime];
  if (ext && mimeOf(file) !== mime) file += "." + ext;
  writeFileSync(join(dir, file), data);
  return { id, name: file, mime: mime || "application/octet-stream", size: data.length };
}

function find(id: string): { a: Attachment; path: string } {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new AttachError("An attachment id is not valid.");
  const dir = join(ATTACH_DIR, id);
  const file = existsSync(dir) ? readdirSync(dir)[0] : undefined;
  if (!file) throw new AttachError("An attachment is not on this Mac any more. Attach it again.");
  const path = join(dir, file);
  return { a: { id, name: file, mime: mimeOf(file), size: statSync(path).size }, path };
}

// The page's list of ids, checked: each one must be on disk.
export function attachments(ids: unknown): Attachment[] {
  if (ids == null) return [];
  if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string")) throw new AttachError("attachments must be a list of ids.");
  return ids.map((id) => find(id).a);
}

// An attached picture, for the page's preview of a draft (GET /attachments/:id). Only pictures:
// other files are not served.
export function attachedPicture(id: string): { mime: string; data: Buffer } | null {
  try {
    const { path } = find(id);
    const mime = mimeOf(path);
    return IMAGE_TYPES.has(mime) ? { mime, data: readFileSync(path) } : null;
  } catch {
    return null;
  }
}

function mimeOf(file: string): string {
  const ext = file.toLowerCase().split(".").pop();
  return { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf" }[ext ?? ""] ?? "application/octet-stream";
}

// What Claude Code gets: the text alone, or content blocks with the pictures first (as Claude Code
// itself sends a pasted picture).
export function content(text: string, list: Attachment[]): string | any[] {
  const images: any[] = [];
  const files: string[] = [];
  for (const x of list) {
    const { path } = find(x.id);
    const mime = mimeOf(path);
    if (IMAGE_TYPES.has(mime) && x.size <= MAX_IMAGE) images.push({ type: "image", source: { type: "base64", media_type: mime, data: readFileSync(path).toString("base64") } });
    else files.push(path);
  }
  let t = text.trim();
  if (files.length) t += (t ? "\n\n" : "") + FILES_MARK + "\n" + files.map((p) => `- ${p}`).join("\n");
  if (!images.length) return t;
  return t ? [...images, { type: "text", text: t }] : images;
}
