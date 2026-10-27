/**
 * Each account's look — the Theme page (web/src/theme.ts draws it): the colour scheme, and
 * the background images it uploaded with how one of them shows.
 *
 * The theme is one JSON document per account, checked field by field before it is stored:
 * every colour #rrggbb, the numbers in range, the background one of the account's own. The
 * images are files in BACKGROUNDS_DIR named by a random id, at most MAX_BACKGROUNDS per
 * account. The client scales a picture down and re-encodes it before uploading (a few hundred
 * KB); the server only checks that what arrives is a JPEG, PNG or WebP image — never served
 * as anything else — and keeps it as it is.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUNDS_DIR } from "./config.ts";
import { db, tx } from "./db.ts";
import { fail, isPlainObject } from "./util.ts";
import type { BackgroundFade, ThemeBackground, ThemeColors, ThemeSettings } from "./types.ts";

export const MAX_BACKGROUNDS = 12;
export const MAX_BACKGROUND_BYTES = 8 * 1024 * 1024;

const COLOR_KEYS: readonly (keyof ThemeColors)[] = ["bg", "bgSoft", "bgRaised", "bgHover", "line", "text", "textDim", "accent", "danger", "warn"];
const FADES: readonly BackgroundFade[] = ["even", "bottom", "vignette"];
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
/** Background ids are 32 hex characters (a random UUID without its dashes). */
const BACKGROUND_ID = /^[0-9a-f]{32}$/;

interface BackgroundRow {
  id: string;
  user_id: string;
  mime: string;
  bytes: number;
  created_at: number;
}

function toBackground(row: BackgroundRow): ThemeBackground {
  return { id: row.id, type: row.mime, bytes: row.bytes, createdAt: row.created_at };
}

function ownedBackground(userId: string, id: string): BackgroundRow | null {
  if (!BACKGROUND_ID.test(id)) return null;
  return db.query("SELECT * FROM theme_backgrounds WHERE id = ? AND user_id = ?").get(id, userId) as BackgroundRow | null;
}

function numberField(value: unknown, field: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) fail(400, "invalid_field", `${field} must be a number`);
  return Math.min(max, Math.max(min, value));
}

/** A theme as a client sent it (PUT /api/theme), checked; anything wrong is a 400. */
export function parseTheme(userId: string, body: Record<string, unknown>): ThemeSettings {
  const colors = body.colors;
  if (!isPlainObject(colors)) fail(400, "invalid_field", "colors must be an object");
  const parsed = {} as ThemeColors;
  for (const key of COLOR_KEYS) {
    const value = colors[key];
    if (typeof value !== "string" || !HEX_COLOR.test(value)) fail(400, "invalid_field", `colors.${key} must be a #rrggbb colour`);
    parsed[key] = value.toLowerCase();
  }
  let preset: string | null = null;
  if (body.preset !== undefined && body.preset !== null) {
    if (typeof body.preset !== "string" || body.preset.length > 40) fail(400, "invalid_field", "preset must be a short name");
    preset = body.preset;
  }
  const background = body.background ?? {};
  if (!isPlainObject(background)) fail(400, "invalid_field", "background must be an object");
  const id = background.id ?? null;
  if (id !== null && (typeof id !== "string" || !ownedBackground(userId, id))) {
    fail(400, "invalid_field", "background.id is not one of this account's backgrounds");
  }
  const fade = background.fade ?? "bottom";
  if (typeof fade !== "string" || !FADES.includes(fade as BackgroundFade)) fail(400, "invalid_field", `background.fade must be one of ${FADES.join(", ")}`);
  return {
    preset,
    colors: parsed,
    background: {
      id: id as string | null,
      strength: Math.round(numberField(background.strength, "background.strength", 0.05, 1, 0.35) * 100) / 100,
      blur: Math.round(numberField(background.blur, "background.blur", 0, 30, 0)),
      fade: fade as BackgroundFade,
    },
  };
}

/** The account's theme; null when it never set one (the default look). */
export function getTheme(userId: string): ThemeSettings | null {
  const row = db.query("SELECT theme_json FROM user_themes WHERE user_id = ?").get(userId) as { theme_json: string } | null;
  if (!row) return null;
  try {
    const theme = JSON.parse(row.theme_json) as ThemeSettings;
    // its image was deleted since (on another device): the theme goes on without one
    if (theme.background?.id && !ownedBackground(userId, theme.background.id)) theme.background.id = null;
    return theme;
  } catch {
    return null;
  }
}

export function saveTheme(userId: string, theme: ThemeSettings): void {
  db.query(
    `INSERT INTO user_themes (user_id, theme_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET theme_json = excluded.theme_json, updated_at = excluded.updated_at`,
  ).run(userId, JSON.stringify(theme), Date.now());
}

/** Back to the default look; the uploaded images stay for another time. */
export function resetTheme(userId: string): void {
  db.query("DELETE FROM user_themes WHERE user_id = ?").run(userId);
}

/** Newest first. */
export function listBackgrounds(userId: string): ThemeBackground[] {
  const rows = db.query("SELECT * FROM theme_backgrounds WHERE user_id = ? ORDER BY created_at DESC, rowid DESC").all(userId) as BackgroundRow[];
  return rows.map(toBackground);
}

/** What the bytes are, by their first bytes: the only types a background may be. */
export function sniffImage(bytes: Uint8Array): string | null {
  const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b);
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  // "RIFF" <size> "WEBP"
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return null;
}

export async function addBackground(userId: string, bytes: Uint8Array): Promise<ThemeBackground> {
  if (bytes.byteLength === 0) fail(400, "invalid_body", "no image in the request");
  if (bytes.byteLength > MAX_BACKGROUND_BYTES) fail(413, "too_large", `a background can be at most ${MAX_BACKGROUND_BYTES / 1024 / 1024} MB`);
  const mime = sniffImage(bytes);
  if (!mime) fail(415, "unsupported_image", "a background has to be a JPEG, PNG or WebP image");
  const { n } = db.query("SELECT COUNT(*) AS n FROM theme_backgrounds WHERE user_id = ?").get(userId) as { n: number };
  if (n >= MAX_BACKGROUNDS) fail(400, "too_many_backgrounds", `an account keeps at most ${MAX_BACKGROUNDS} backgrounds — delete one first`);
  const id = crypto.randomUUID().replace(/-/g, "");
  await Bun.write(join(BACKGROUNDS_DIR, id), bytes);
  const row: BackgroundRow = { id, user_id: userId, mime, bytes: bytes.byteLength, created_at: Date.now() };
  db.query("INSERT INTO theme_backgrounds (id, user_id, mime, bytes, created_at) VALUES (?, ?, ?, ?, ?)").run(
    row.id,
    row.user_id,
    row.mime,
    row.bytes,
    row.created_at,
  );
  return toBackground(row);
}

/** The file of one of the account's backgrounds; null for anyone else's, or a file gone. */
export function backgroundFile(userId: string, id: string): { path: string; mime: string } | null {
  const row = ownedBackground(userId, id);
  if (!row) return null;
  const path = join(BACKGROUNDS_DIR, row.id);
  return existsSync(path) ? { path, mime: row.mime } : null;
}

/** Delete one; a theme that showed it goes on without a background. */
export function deleteBackground(userId: string, id: string): void {
  const row = ownedBackground(userId, id);
  if (!row) fail(404, "not_found", "no such background");
  tx(() => {
    db.query("DELETE FROM theme_backgrounds WHERE id = ?").run(row.id);
    const theme = getTheme(userId);
    if (theme) saveTheme(userId, theme);
  });
  rmSync(join(BACKGROUNDS_DIR, row.id), { force: true });
}

/** Everything of an account's look, files included (an account being removed). */
export function removeThemeData(userId: string): void {
  const rows = db.query("SELECT id FROM theme_backgrounds WHERE user_id = ?").all(userId) as { id: string }[];
  tx(() => {
    db.query("DELETE FROM theme_backgrounds WHERE user_id = ?").run(userId);
    db.query("DELETE FROM user_themes WHERE user_id = ?").run(userId);
  });
  for (const { id } of rows) rmSync(join(BACKGROUNDS_DIR, id), { force: true });
}
