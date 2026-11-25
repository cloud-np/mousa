/**
 * Song gifts ("send with love"): one person sends a friend a song as a sealed card.
 *
 * The recipient sees who it is from straight away, but the song stays a surprise until they
 * open it (clients blur the cover while `openedAt` is null); the sender then learns that it was
 * opened and how they reacted. Only friends can send each other gifts, but the history stays
 * when a friendship ends: it is a record of what happened, like a chat.
 *
 * A gift names a track by id and streaming is by id, so the recipient can play it without the
 * song being in their library. Deleting the track takes its gifts with it (ON DELETE CASCADE).
 *
 * This module only reads and writes; api.ts tells the other side (player.notifyGifts), the
 * same split as social.ts and the friends events.
 */
import { db, toTrack, type TrackRow } from "./db.ts";
import { personRef } from "./playlists.ts";
import { areFriends } from "./social.ts";
import { asInt, asString, fail } from "./util.ts";
import type { Gift, GiftsOverview, GiftTheme, PersonRef } from "./types.ts";

export const GIFT_THEMES: readonly GiftTheme[] = ["love", "friends", "family"];
/** The web client (web/src/gift-themes.ts) shows the same limits before it sends. */
export const MAX_GIFT_EMOJIS = 3;
export const MAX_GIFT_NOTE = 280;
export const MIN_CLIP_MS = 5000;
/** GET /api/gifts answers at most this many, newest first. */
export const GIFTS_LIST_LIMIT = 300;
/** Long enough for a flag or a family emoji (ZWJ sequences), short enough to stay one emoji. */
const MAX_EMOJI_UNITS = 16;

export function isGiftTheme(v: unknown): v is GiftTheme {
  return typeof v === "string" && (GIFT_THEMES as readonly string[]).includes(v);
}

// ---------------------------------------------------------------- validation

/** One emoji as stored: trimmed, short, and with a pictographic character in it. Null if not. */
function cleanEmoji(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (s.length < 1 || s.length > MAX_EMOJI_UNITS || !/\p{Extended_Pictographic}/u.test(s)) return null;
  return s;
}

function readEmojis(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) fail(400, "invalid_field", "emojis must be an array");
  if (v.length > MAX_GIFT_EMOJIS) fail(400, "invalid_field", `at most ${MAX_GIFT_EMOJIS} emojis`);
  const out: string[] = [];
  for (const raw of v) {
    const emoji = cleanEmoji(raw);
    if (!emoji) fail(400, "invalid_field", "each of emojis must be one emoji");
    if (out.includes(emoji)) fail(400, "invalid_field", "emojis must be distinct");
    out.push(emoji);
  }
  return out;
}

/** The note as stored: control characters out (a line break may stay), trimmed, ≤ 280. */
function readNote(v: unknown): string {
  if (v === undefined || v === null) return "";
  const note = asString(v, "note")
    .replace(/[^\P{Cc}\n]/gu, "")
    .trim();
  if (note.length > MAX_GIFT_NOTE) fail(400, "invalid_field", `note must be at most ${MAX_GIFT_NOTE} characters`);
  return note;
}

function readMs(v: unknown, field: string): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) fail(400, "invalid_field", `${field} must be a whole number of ms ≥ 0, or null`);
  return v;
}

/**
 * The part of the song to play, checked against its length. The end is clamped to the
 * duration (a client's slider may overshoot by a frame) before the 5 s minimum is checked, so
 * what is stored is what will actually play. A duration of 0 means "unknown": no bound then.
 */
function checkRange(startMs: number | null, endMs: number | null, durationMs: number): { startMs: number | null; endMs: number | null } {
  if (durationMs > 0) {
    if (startMs !== null && startMs >= durationMs) fail(400, "invalid_field", "startMs must be inside the song");
    if (endMs !== null) endMs = Math.min(endMs, durationMs);
  }
  if (endMs !== null && endMs - (startMs ?? 0) < MIN_CLIP_MS) {
    fail(400, "invalid_field", `the clip must be at least ${MIN_CLIP_MS / 1000} seconds long`);
  }
  return { startMs, endMs };
}

// ---------------------------------------------------------------- rows

interface GiftRow {
  g_id: number;
  g_sender_id: string;
  g_recipient_id: string;
  g_theme: string;
  g_emojis: string;
  g_note: string;
  g_start_ms: number | null;
  g_end_ms: number | null;
  g_created_at: number;
  g_opened_at: number | null;
  g_reaction: string | null;
  g_reacted_at: number | null;
}

/** A gift joined with its track; the gift's columns are prefixed so they cannot clash with the track's. */
const SELECT_GIFTS = `SELECT t.*, g.id AS g_id, g.sender_id AS g_sender_id, g.recipient_id AS g_recipient_id,
    g.theme AS g_theme, g.emojis AS g_emojis, g.note AS g_note, g.start_ms AS g_start_ms, g.end_ms AS g_end_ms,
    g.created_at AS g_created_at, g.opened_at AS g_opened_at, g.reaction AS g_reaction, g.reacted_at AS g_reacted_at
  FROM gifts g JOIN tracks t ON t.id = g.track_id`;

function storedEmojis(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((e): e is string => typeof e === "string") : [];
  } catch {
    return [];
  }
}

/** Rows as `me` sees them. `people` caches personRef across a list (the same two names repeat). */
function toGifts(me: string, rows: (GiftRow & TrackRow)[]): Gift[] {
  const people = new Map<string, PersonRef>();
  const person = (id: string) => {
    let p = people.get(id);
    if (!p) people.set(id, (p = personRef(id)));
    return p;
  };
  return rows.map((row) => ({
    id: row.g_id,
    direction: row.g_sender_id === me ? "out" : "in",
    from: person(row.g_sender_id),
    to: person(row.g_recipient_id),
    track: toTrack(row),
    theme: isGiftTheme(row.g_theme) ? row.g_theme : "love",
    emojis: storedEmojis(row.g_emojis),
    note: row.g_note,
    startMs: row.g_start_ms,
    endMs: row.g_end_ms,
    createdAt: row.g_created_at,
    openedAt: row.g_opened_at,
    reaction: row.g_reaction,
    reactedAt: row.g_reacted_at,
  }));
}

/** One gift that `me` sent or received, or null. */
export function getGift(me: string, id: number): Gift | null {
  const row = db.query(`${SELECT_GIFTS} WHERE g.id = ? AND (g.sender_id = ? OR g.recipient_id = ?)`).get(id, me, me) as
    | (GiftRow & TrackRow)
    | null;
  return row ? (toGifts(me, [row])[0] ?? null) : null;
}

// ---------------------------------------------------------------- reading

/**
 * My sent and received gifts, newest first; `withUser` narrows them to the ones between me and
 * that person (a Messages thread). `unopened` is always the total still sealed for me, whatever
 * the filter, so a client can badge from any answer.
 */
export function listGifts(me: string, withUser?: string | null): GiftsOverview {
  const rows = (
    withUser
      ? db
          .query(
            `${SELECT_GIFTS} WHERE (g.sender_id = ? AND g.recipient_id = ?) OR (g.sender_id = ? AND g.recipient_id = ?)
              ORDER BY g.created_at DESC, g.id DESC LIMIT ${GIFTS_LIST_LIMIT}`,
          )
          .all(me, withUser, withUser, me)
      : db
          .query(`${SELECT_GIFTS} WHERE g.sender_id = ? OR g.recipient_id = ? ORDER BY g.created_at DESC, g.id DESC LIMIT ${GIFTS_LIST_LIMIT}`)
          .all(me, me)
  ) as (GiftRow & TrackRow)[];
  return { gifts: toGifts(me, rows), unopened: unopenedCount(me) };
}

export function unopenedCount(me: string): number {
  return (db.query("SELECT COUNT(*) AS n FROM gifts WHERE recipient_id = ? AND opened_at IS NULL").get(me) as { n: number }).n;
}

// ---------------------------------------------------------------- writing

/**
 * Send a gift (the body of POST /api/gifts, unchecked). Throws an HttpError: 400 for a bad
 * field or a gift to myself, 403 `not_friends` unless we are friends, 404 for an unknown track.
 */
export function sendGift(me: string, body: Record<string, unknown>): Gift {
  const to = asString(body.to, "to").trim();
  if (!to) fail(400, "invalid_field", "to must be a user id");
  if (!isGiftTheme(body.theme)) fail(400, "invalid_field", "theme must be love, friends or family");
  const theme = body.theme;
  const emojis = readEmojis(body.emojis);
  const note = readNote(body.note);
  const start = readMs(body.startMs, "startMs");
  const end = readMs(body.endMs, "endMs");
  const trackId = asInt(body.trackId, "trackId");
  if (to === me) fail(400, "invalid_field", "you cannot send a song to yourself");
  if (!areFriends(me, to)) fail(403, "not_friends", "you can only send songs to friends");

  const track = db.query("SELECT duration_ms FROM tracks WHERE id = ?").get(trackId) as { duration_ms: number } | null;
  if (!track) fail(404, "not_found", "track not found");
  const { startMs, endMs } = checkRange(start, end, track.duration_ms);

  const id = (
    db
      .query(
        `INSERT INTO gifts (sender_id, recipient_id, track_id, theme, emojis, note, start_ms, end_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(me, to, trackId, theme, JSON.stringify(emojis), note, startMs, endMs, Date.now()) as { id: number }
  ).id;
  return getGift(me, id)!;
}

/**
 * The recipient opens a gift. Opening again changes nothing; `firstOpen` says whether this
 * call is the one that opened it (only that one tells the sender). Null when it is not mine
 * to open — the sender included, so a sender cannot "open" their own gift.
 */
export function openGift(me: string, id: number): { gift: Gift; firstOpen: boolean } | null {
  // the WHERE makes the first open win even if two clients race
  const firstOpen =
    db.query("UPDATE gifts SET opened_at = ? WHERE id = ? AND recipient_id = ? AND opened_at IS NULL").run(Date.now(), id, me).changes > 0;
  const gift = getGift(me, id);
  if (!gift || gift.direction !== "in") return null;
  return { gift, firstOpen };
}

/**
 * The recipient reacts with one emoji, or takes the reaction back (null). A sealed gift is
 * opened by it too. `firstOpen` as for openGift; `changed` is true when a (new) reaction was
 * set, which is what the sender hears about — taking it back is silent.
 */
export function reactToGift(me: string, id: number, raw: unknown): { gift: Gift; firstOpen: boolean; changed: boolean } | null {
  const emoji = raw === null ? null : cleanEmoji(raw);
  if (raw !== null && !emoji) fail(400, "invalid_field", "emoji must be one emoji, or null");
  const before = db.query("SELECT opened_at, reaction FROM gifts WHERE id = ? AND recipient_id = ?").get(id, me) as
    | { opened_at: number | null; reaction: string | null }
    | null;
  if (!before) return null;
  const now = Date.now();
  const changed = emoji !== null && emoji !== before.reaction;
  if (emoji !== before.reaction || before.opened_at === null) {
    db.query("UPDATE gifts SET opened_at = COALESCE(opened_at, ?), reaction = ?, reacted_at = ? WHERE id = ?").run(
      now,
      emoji,
      emoji === null ? null : now,
      id,
    );
  }
  return { gift: getGift(me, id)!, firstOpen: before.opened_at === null, changed };
}

/**
 * The sender takes a gift back before it was opened. "not_found" covers gifts that do not
 * exist and those I did not send; "opened" is too late (the recipient has seen it).
 */
export function unsendGift(me: string, id: number): { recipientId: string } | "not_found" | "opened" {
  const row = db.query("SELECT recipient_id, opened_at FROM gifts WHERE id = ? AND sender_id = ?").get(id, me) as
    | { recipient_id: string; opened_at: number | null }
    | null;
  if (!row) return "not_found";
  if (row.opened_at !== null) return "opened";
  // opened_at in the WHERE: an open that lands in between wins over the unsend
  const deleted = db.query("DELETE FROM gifts WHERE id = ? AND opened_at IS NULL").run(id).changes > 0;
  return deleted ? { recipientId: row.recipient_id } : "opened";
}

/** Every gift an account sent or received, for when the account goes away (like its friendships). */
export function purgeUserGifts(userId: string): void {
  db.query("DELETE FROM gifts WHERE sender_id = ? OR recipient_id = ?").run(userId, userId);
}
