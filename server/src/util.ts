/** Shared helpers: text normalisation, duration parsing, filenames, HTTP plumbing. */

const COMBINING = /[\u0300-\u036f]/g;

/** lowercase, strip accents/punctuation/brackets noise — used for fuzzy matching. */
export function normalize(input: string): string {
  return input
    .normalize("NFKD")
    .replace(COMBINING, "")
    .toLowerCase()
    .replace(/\((?:official|lyrics?|audio|video|hd|hq|4k|mv|m\/v)[^)]*\)/g, " ")
    .replace(/\[(?:official|lyrics?|audio|video|hd|hq|4k|mv)[^\]]*\]/g, " ")
    .replace(/\b(feat|ft|featuring|with)\.?\s+[^,)\]]+/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** Significant tokens of a normalized string, minus very common words. */
const STOP = new Set(["the", "a", "an", "and", "of", "to", "in", "on", "my", "me", "it", "is", "official", "audio", "video", "lyrics"]);

export function tokens(input: string): string[] {
  return normalize(input)
    .split(" ")
    .filter((t) => t.length > 1 && !STOP.has(t));
}

/**
 * Title words that almost always mean "not the track you asked for".
 * Shared by the Spotify matcher and the YouTube Music search ranking.
 */
export const JUNK_WORDS = [
  "cover",
  "karaoke",
  "instrumental",
  "reaction",
  "remix",
  "mashup",
  "sped up",
  "slowed",
  "nightcore",
  "8d audio",
  "lofi",
  "lo-fi",
  "reverb",
  "full album",
  "live",
  "concert",
  "interview",
  "behind the scenes",
  "tutorial",
  "playback",
] as const;

/** Fraction of `want` tokens present in `have` (0..1). */
export function tokenOverlap(want: string[], have: string[]): number {
  if (want.length === 0) return 0;
  const set = new Set(have);
  let hit = 0;
  for (const t of want) if (set.has(t)) hit++;
  return hit / want.length;
}

/** "3:22" | "1:02:03" -> ms. Returns null when unparseable. */
export function parseDurationText(text: string | null | undefined): number | null {
  if (!text) return null;
  const m = text.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = m[3] === undefined ? null : Number(m[3]);
  return c === null ? (a * 60 + b) * 1000 : (a * 3600 + b * 60 + c) * 1000;
}

/** "3:22" style label for a ms value. */
export function formatDuration(ms: number | null | undefined): string {
  if (!ms || ms < 0) return "0:00";
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Remove characters that are illegal on FAT/exFAT/Android SD cards. */
export function sanitizeFilename(name: string, maxLength = 120): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "");
  return (cleaned || "untitled").slice(0, maxLength).trim() || "untitled";
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/** Artwork URL for a YouTube video id (no network call needed). */
export function thumbFor(videoId: string): string {
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

/** Clean a YouTube title into "artist-ish" display parts. */
export function splitTitle(rawTitle: string, channel?: string | null): { title: string; artist: string } {
  let title = rawTitle
    .replace(/\s*[\(\[]\s*(official\s*(music\s*)?(video|audio|lyric[s]?|visuali[sz]er)|lyric[s]?\s*video|audio|video|hd|hq|4k|mv)\s*[\)\]]/gi, " ")
    .replace(/\s*[\(\[]\s*(remaster(ed)?|radio\s*edit|album\s*version|explicit)\s*[\)\]]/gi, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/\s*[-–—]\s*$/, "")
    .trim();

  // "Artist - Title" is the dominant YouTube convention; prefer the channel when
  // it is an "Artist - Topic" channel (that is the official YT Music upload).
  const topic = channel?.match(/^(.*?)\s*-\s*Topic$/);
  if (topic) {
    return { title: title.replace(/^.*?\s[-–—]\s/, "").trim() || title, artist: topic[1].trim() };
  }
  const dash = title.match(/^(.+?)\s[-–—]\s(.+)$/);
  if (dash && dash[2].trim().length > 1) {
    const left = dash[1].trim();
    const channelMatch = channel && normalize(channel) === normalize(left);
    if (channelMatch || left.length < 45) {
      return { title: dash[2].trim(), artist: left };
    }
  }
  return { title, artist: (channel ?? "").replace(/\s*-\s*Topic$/, "").trim() };
}

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { ...init, headers });
}

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export function fail(status: number, code: string, message: string): never {
  throw new HttpError(status, code, message);
}

export function nowMs(): number {
  return Date.now();
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Await a JSON body, tolerating empty bodies. */
export async function readJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) fail(400, "invalid_body", "expected a JSON object");
    return parsed;
  } catch {
    fail(400, "invalid_json", "request body is not valid JSON");
  }
}

export function asInt(v: unknown, field: string): number {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) fail(400, "invalid_field", `${field} must be a number`);
  return Math.trunc(n);
}

export function asString(v: unknown, field: string): string {
  if (typeof v !== "string") fail(400, "invalid_field", `${field} must be a string`);
  return v;
}

export function asBool(v: unknown, field: string): boolean {
  if (typeof v === "boolean") return v;
  if (v === 0 || v === 1) return v === 1;
  fail(400, "invalid_field", `${field} must be a boolean`);
}

export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/** YYYY-MM-DD HH:MM:SS in local time, for logs. */
export function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function log(scope: string, ...args: unknown[]): void {
  console.log(`[${stamp()}] [${scope}]`, ...args);
}

/**
 * Portable async iteration over a WHATWG ReadableStream.
 * (The DOM lib types don't declare Symbol.asyncIterator, though Bun implements it.)
 */
export async function* iterateStream(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}
