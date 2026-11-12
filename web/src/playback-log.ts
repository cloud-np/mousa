/**
 * The playback log: what the audio engine did on this device, and why. A song ended and the
 * next one started (from a download, from memory, or streamed), a stop, a stall, an error, the
 * server going out of reach and why, the app going to the background and coming back.
 *
 * It exists for the problem nobody sees happen: the music stopping on a phone in a pocket. The
 * entries are kept in localStorage (the last MAX_ENTRIES, so they outlive a page the system
 * closed) and sent to the server whenever it can be reached: a moment after they happen, and
 * when the app comes back to the foreground. The server prints them in its own log under the
 * device's name (POST /api/client-log), so
 *
 *   docker logs mousa 2>&1 | grep '\[playback\]'
 *
 * shows what each device did. docs/PLAYBACK.md says how to read it.
 *
 * Each line is `event key=value …`, followed by `[hidden]` when the app was in the background
 * (screen off, another app in front) and `[offline: why]` when the server was taken for out of
 * reach at the time.
 */
import { api } from "./api.ts";
import { isReachable, onReachabilityChange, reachabilityReason } from "./connectivity.ts";

export type LogValue = string | number | boolean | null | undefined;

interface Entry {
  seq: number;
  /** Date.now() on the device */
  at: number;
  msg: string;
}

const STORAGE_KEY = "mousa.playbackLog";
/** Kept on the device: enough for an evening of songs, and their stops. */
const MAX_ENTRIES = 300;
/** Sent this long after an entry, so one change of song (several entries) goes as one request. */
const SEND_DELAY_MS = 5000;
/** One request carries at most this many (the server takes 100); more go in turns. */
const SEND_BATCH = 100;

let entries: Entry[] = [];
/** The last seq the server has taken. */
let sentSeq = 0;
let nextSeq = 1;
let loaded = false;
let sendTimer: ReturnType<typeof setTimeout> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let sending = false;
let started = false;

function load(): void {
  if (loaded) return;
  loaded = true;
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_KEY);
    const saved = raw ? (JSON.parse(raw) as { entries?: Entry[]; sentSeq?: number }) : null;
    if (saved && Array.isArray(saved.entries)) {
      entries = saved.entries.filter((e) => typeof e?.seq === "number" && typeof e.msg === "string").slice(-MAX_ENTRIES);
      sentSeq = typeof saved.sentSeq === "number" ? saved.sentSeq : 0;
      nextSeq = Math.max(sentSeq, ...entries.map((e) => e.seq)) + 1;
    }
  } catch {
    // no storage (private mode, blocked): the log lives as long as the page
  }
}

function save(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ entries, sentSeq }));
  } catch {
    // full or blocked: the log lives as long as the page
  }
}

/**
 * Saved a moment later, not in the task that logged: the end of a song logs three entries in
 * the very task that has to start the next one, and nothing slow belongs there. The page going
 * away saves at once (startPlaybackLog).
 */
function saveSoon(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(save, 1000);
}

/** `key=value` for a detail; text with spaces is quoted, so a line splits back into its fields. */
function field(key: string, value: LogValue): string {
  const text = value === null || value === undefined ? "-" : typeof value === "number" ? String(Math.round(value * 100) / 100) : String(value);
  return /[\s"=]/.test(text) ? `${key}=${JSON.stringify(text)}` : `${key}=${text}`;
}

/** One line of the log as it is stored and sent (pure, for the tests). */
export function formatEntry(event: string, detail: Record<string, LogValue>, context: { hidden: boolean; offlineWhy: string | null }): string {
  const parts = [event, ...Object.entries(detail).map(([key, value]) => field(key, value))];
  if (context.hidden) parts.push("[hidden]");
  if (context.offlineWhy !== null) parts.push(`[offline: ${context.offlineWhy}]`);
  return parts.join(" ");
}

/** Note something the engine did (or saw), with what explains it. Never throws. */
export function logPlayback(event: string, detail: Record<string, LogValue> = {}): void {
  try {
    load();
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    const msg = formatEntry(event, detail, { hidden, offlineWhy: isReachable() ? null : reachabilityReason() });
    entries.push({ seq: nextSeq++, at: Date.now(), msg });
    if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
    saveSoon();
    scheduleSend();
  } catch {
    // the log must never be why something else failed
  }
}

/** The log as text, oldest first (for a look from the console: `copy(mousaPlaybackLog())`). */
export function playbackLogText(): string {
  load();
  return entries.map((e) => `${new Date(e.at).toISOString()} ${e.msg}`).join("\n");
}

function scheduleSend(delay = SEND_DELAY_MS): void {
  if (!started || sendTimer) return;
  sendTimer = setTimeout(() => {
    sendTimer = null;
    void send();
  }, delay);
}

/** Send what the server has not taken yet — only inside the app (the sign-in page has no account to send it as). */
async function send(): Promise<void> {
  if (sending || !isReachable() || typeof document === "undefined" || document.body?.dataset.auth !== "app") return;
  const unsent = entries.filter((e) => e.seq > sentSeq).slice(0, SEND_BATCH);
  if (unsent.length === 0) return;
  sending = true;
  try {
    await api.clientLog(unsent.map((e) => ({ at: e.at, msg: e.msg })));
    sentSeq = unsent[unsent.length - 1]!.seq;
    save();
    if (entries.some((e) => e.seq > sentSeq)) scheduleSend(0);
  } catch {
    // kept: sent with the next entry, or when the app is in front again
  } finally {
    sending = false;
  }
}

/**
 * Start sending (main.ts, once the app runs), and note what the engine cannot see itself: the
 * app going to the background and back, and the server going out of reach and back.
 */
export function startPlaybackLog(): void {
  if (started) return;
  started = true;
  load();
  document.addEventListener("visibilitychange", () => {
    const visible = document.visibilityState === "visible";
    logPlayback(visible ? "app-visible" : "app-hidden");
    // back in front — the moment after a stop nobody saw: send now
    if (visible) void send();
    // to the background, where the system may close the page without another word: keep it now
    else save();
  });
  window.addEventListener("pagehide", save);
  onReachabilityChange((reachable) => {
    // going out of reach, the line's [offline: why] says why
    logPlayback(reachable ? "server-reachable" : "server-unreachable", reachable ? { why: reachabilityReason() } : {});
    if (reachable) void send();
  });
  // a look from the console (or Safari's Web Inspector on a phone)
  (window as unknown as { mousaPlaybackLog?: () => string }).mousaPlaybackLog = playbackLogText;
  if (entries.some((e) => e.seq > sentSeq)) scheduleSend(SEND_DELAY_MS);
}
