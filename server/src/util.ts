/** Shared helpers: text normalisation, duration parsing, filenames, HTTP plumbing. */

/** Non-spacing marks: Latin/Greek/Cyrillic accents, Greek tonos, kana voicing marks. */
const COMBINING = /\p{Mn}+/gu;

/** Lowercase and drop accents, keeping every script's letters ("Μίκης" -> "μικης"). */
export function plain(input: string): string {
  return input.normalize("NFKD").replace(COMBINING, "").normalize("NFC").toLowerCase();
}

/** Packaging words that say nothing about *which* recording a bracket holds. */
const BRACKET_NOISE = /(?<![\p{L}\p{N}])(?:official|music|video|audio|lyrics?|visuali[sz]er|hd|hq|4k|mv|m\/v)(?![\p{L}\p{N}])/gu;

/**
 * lowercase, strip accents/punctuation/feature credits — used for fuzzy matching.
 *
 * Bracket groups lose only their packaging words, never the whole group, so
 * "(HD Karaoke)" and "[Official Live Performance]" still say karaoke / live.
 * Letters of every script survive: Greek and Cyrillic titles are words too.
 */
export function normalize(input: string): string {
  return plain(input)
    .replace(/(?<![\p{L}\p{N}])(?:feat|ft|featuring)\.?\s+[^,()[\]]+/gu, " ")
    .replace(/[([]\s*with\s+[^)\]]+/gu, " ")
    .replace(/[([]([^)\]]*)[)\]]/g, (_m, inner: string) => ` ${inner.replace(BRACKET_NOISE, " ")} `)
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** Significant tokens of a normalized string, minus very common words. */
const STOP = new Set(["the", "a", "an", "and", "of", "to", "in", "on", "my", "me", "it", "is", "official", "audio", "video", "lyrics"]);

export function tokens(input: string): string[] {
  return normalize(input)
    .split(" ")
    // the folded check keeps both sides symmetric: Greek "με" is the Greeklish "me"
    .filter((t) => t.length > 1 && !STOP.has(t) && !STOP.has(foldToken(t)));
}

// Greek and Cyrillic are folded onto Latin so "Θεοδωράκης", "Theodorakis" and the
// Greeklish "Theodwrakhs" all land on one key. Digraphs go first.
const GREEK_DIGRAPHS: [RegExp, string][] = [
  [/ου/g, "u"],
  [/αυ/g, "av"],
  [/ευ/g, "ev"],
  [/μπ/g, "b"],
  [/ντ/g, "d"],
  [/γκ/g, "g"],
  [/γγ/g, "g"],
];
const TO_LATIN: Record<string, string> = {
  // Greek (accents are already gone)
  α: "a", β: "v", γ: "g", δ: "d", ε: "e", ζ: "z", η: "i", θ: "th", ι: "i", κ: "k", λ: "l", μ: "m",
  ν: "n", ξ: "x", ο: "o", π: "p", ρ: "r", σ: "s", ς: "s", τ: "t", υ: "i", φ: "f", χ: "h", ψ: "ps", ω: "o",
  // Cyrillic (й/ё have already lost their marks)
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ж: "zh", з: "z", и: "i", к: "k", л: "l", м: "m",
  н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh",
  щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya", і: "i", є: "e", ґ: "g", ў: "u", ј: "j",
};
const LATIN_FOLDS: [RegExp, string][] = [
  [/ph/g, "f"],
  [/[ck]h/g, "h"],
  [/ou/g, "u"],
  [/ai/g, "e"],
  [/y/g, "i"],
  [/[eo]i/g, "i"],
  [/eu/g, "ev"],
  [/au/g, "av"],
  [/m[pb]/g, "b"],
  [/n[td]/g, "d"],
  [/(?:gk|ng)/g, "g"],
  [/ks/g, "x"],
  [/(.)\1+/g, "$1"],
];

/**
 * Comparison key for one token: transliterated to Latin, then folded so the usual
 * Greeklish/romanisation spellings collide ("Sinnefiasmeni" = "Συννεφιασμένη").
 * Applied to both sides of a comparison, never shown to anyone.
 */
export function foldToken(token: string): string {
  let out = token;
  if (/[Ͱ-ϿЀ-ӿ]/.test(out)) {
    for (const [pattern, replacement] of GREEK_DIGRAPHS) out = out.replace(pattern, replacement);
    out = Array.from(out, (ch) => TO_LATIN[ch] ?? ch).join("");
  }
  for (const [pattern, replacement] of LATIN_FOLDS) out = out.replace(pattern, replacement);
  return out;
}

/** normalize() + foldToken() on every word: script-independent equality checks. */
export function foldText(input: string): string {
  return normalize(input).split(" ").filter(Boolean).map(foldToken).join(" ");
}

/**
 * True when `phrase` appears in `text` as whole words, case/accent-insensitively.
 * "live" matches "(Live at Wembley)" but not "Alive"; "sped up" also matches "sped-up".
 */
export function hasPhrase(text: string, phrase: string): boolean {
  const parts = plain(phrase)
    .split(/[^\p{L}\p{N}#]+/u)
    .filter(Boolean)
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (parts.length === 0) return false;
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${parts.join("[^\\p{L}\\p{N}]*")}(?![\\p{L}\\p{N}])`, "u");
  return pattern.test(plain(text));
}

/** JUNK_WORDS found in `title` that the reference text does not itself contain. */
export function junkIn(title: string, reference: string): string[] {
  return JUNK_WORDS.filter((junk) => hasPhrase(title, junk) && !hasPhrase(reference, junk));
}

/**
 * Title words that almost always mean "not the track you asked for".
 * Shared by the Spotify matcher and the YouTube Music search ranking; matched as
 * whole words (see hasPhrase), so "lofi" also covers "lo-fi" and "live" not "Alive".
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
  "8d",
  "lofi",
  "reverb",
  "full album",
  "live",
  "concert",
  "interview",
  "behind the scenes",
  "tutorial",
  "lesson",
  "playback",
  "reacts",
  "choreography",
  // a different recording or edit of the same song
  "performance",
  "performs",
  "performed",
  "session",
  "sessions",
  "tiny desk",
  "edition",
  "drumless",
  "acoustic",
  "unplugged",
  "demo",
  "acapella",
  "a cappella",
  "bass boosted",
  "1 hour",
  "10 hours",
  // fan re-uploads and clips
  "color coded",
  "colour coded",
  "fan made",
  "shorts",
  // Greek: cover, live
  "διασκευη",
  "ζωντανα",
] as const;

/** Fraction of `want` tokens present in `have` (0..1), compared on foldToken() keys. */
export function tokenOverlap(want: string[], have: string[]): number {
  if (want.length === 0) return 0;
  const set = new Set(have.map(foldToken));
  let hit = 0;
  for (const t of want) if (set.has(foldToken(t))) hit++;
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

/**
 * Remove characters that are illegal on FAT/exFAT/Android SD cards.
 *
 * Cut by code point (never half a surrogate pair) and by UTF-8 bytes too: 120 Greek
 * letters are 240 bytes and 120 CJK ones 360, past the 255-byte name limit.
 */
export function sanitizeFilename(name: string, maxLength = 120, maxBytes = 200): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "");
  const chars = Array.from(cleaned || "untitled").slice(0, maxLength);
  while (chars.length > 1 && Buffer.byteLength(chars.join("")) > maxBytes) chars.pop();
  return chars.join("").trim() || "untitled";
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
    // a bracket holding nothing but packaging words: "(Official Lyric Video)", "[HD]", "(Lyrics)"
    .replace(/\s*[\(\[]\s*(?:(?:official|music|lyrics?|video|audio|visuali[sz]er|hd|hq|4k|mv|m\/v)\s*)+[\)\]]/gi, " ")
    .replace(/\s*[\(\[]\s*(remaster(ed)?|radio\s*edit|album\s*version|explicit)\s*[\)\]]/gi, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/\s*[-–—]\s*$/, "")
    .trim();

  // "Artist - Title" is the dominant YouTube convention; prefer the channel when
  // it is an "Artist - Topic" channel (that is the official YT Music upload).
  const topic = channel?.match(/^(.*?)\s*-\s*Topic$/);
  if (topic) {
    // Topic uploads are titled by song; only peel a prefix that really is the artist,
    // so "Draw You Out - From The Hunger Games" keeps its own dash.
    const artist = (topic[1] as string).trim();
    const prefixed = title.match(/^(.+?)\s[-–—]\s(.+)$/);
    const peeled = prefixed && foldText(prefixed[1] as string) === foldText(artist) ? (prefixed[2] as string).trim() : title;
    return { title: peeled || title, artist };
  }
  const dash = title.match(/^(.+?)\s[-–—]\s(.+)$/);
  if (dash && dash[2].trim().length > 1) {
    const left = dash[1].trim();
    const channelMatch = channel && foldText(channel) === foldText(left);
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

/** JSON answers at least this big are gzipped for a client that takes it (smaller ones gain nothing worth the work). */
const GZIP_MIN_BYTES = 8 * 1024;

/**
 * Gzip a JSON answer when the client accepts it. Every player answer carries the whole queue —
 * about 600 bytes a track, so a 2,000-song playlist is over a megabyte on every play, pause and
 * skip — and on a phone's link that transfer was most of the wait after a tap. JSON of tracks
 * shrinks about tenfold, at a millisecond or two per megabyte. Nothing in front of mousa does
 * it (nginx compresses text/html alone by default), and a proxy leaves an encoded answer as it is.
 *
 * Only whole JSON answers: audio is compressed already and takes Range requests, and the
 * event stream has to reach the client event by event.
 */
export async function gzipJson(req: Request, res: Response): Promise<Response> {
  if (req.method === "HEAD" || !res.body || res.headers.has("Content-Encoding")) return res;
  if (!(res.headers.get("Content-Type") ?? "").startsWith("application/json")) return res;
  if (!/\bgzip\b/i.test(req.headers.get("Accept-Encoding") ?? "")) return res;
  const body = new Uint8Array(await res.arrayBuffer());
  const headers = new Headers(res.headers);
  headers.append("Vary", "Accept-Encoding");
  const init = { status: res.status, statusText: res.statusText, headers };
  if (body.byteLength < GZIP_MIN_BYTES) return new Response(body, init);
  headers.set("Content-Encoding", "gzip");
  headers.delete("Content-Length");
  return new Response(Bun.gzipSync(body, { level: 4 }), init);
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
