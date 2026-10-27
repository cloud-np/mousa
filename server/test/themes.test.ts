/**
 * The Theme page's storage (server/src/themes.ts, /api/theme): one look per account, checked
 * before it is stored, and the account's background images — only real images, only its own.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

const { BACKGROUNDS_DIR } = await import("../src/config.ts");
const themes = await import("../src/themes.ts");
const { handleApi } = await import("../src/api.ts");
const { transferOwnership } = await import("../src/auth.ts");
await (await import("../src/auth.ts")).ensureAuthTables();

const newUser = () => `theme-test-${crypto.randomUUID()}`;

const COLORS = {
  bg: "#0B0B0D",
  bgSoft: "#121215",
  bgRaised: "#17171b",
  bgHover: "#1e1e23",
  line: "#26262c",
  text: "#f2f2f4",
  textDim: "#a5a5ad",
  accent: "#1db954",
  danger: "#e5484d",
  warn: "#f5a524",
};

/** The first bytes of each kind of file, padded out. */
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(60).fill(7)]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(60).fill(1)]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, ...new Array(60).fill(2)]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

async function api(method: string, path: string, body?: BodyInit, type = "application/json"): Promise<{ status: number; res: Response }> {
  const url = new URL(`http://localhost${path}`);
  const res = await handleApi(new Request(url, { method, headers: body === undefined ? {} : { "Content-Type": type }, body }), url);
  return { status: res.status, res };
}

describe("the theme", () => {
  test("an account without one gets null (the default look)", () => {
    expect(themes.getTheme(newUser())).toBeNull();
  });

  test("colours are checked and stored lower case; the numbers are kept in range", () => {
    const user = newUser();
    const theme = themes.parseTheme(user, { preset: "mousa", colors: COLORS, background: { strength: 7, blur: -3, fade: "vignette" } });
    expect(theme.colors.bg).toBe("#0b0b0d");
    expect(theme.background).toEqual({ id: null, strength: 1, blur: 0, fade: "vignette" });
    themes.saveTheme(user, theme);
    expect(themes.getTheme(user)).toEqual(theme);
    themes.resetTheme(user);
    expect(themes.getTheme(user)).toBeNull();
  });

  test("anything that is not a #rrggbb colour, a known fade or a number is refused", () => {
    const user = newUser();
    expect(() => themes.parseTheme(user, { colors: { ...COLORS, accent: "red" } })).toThrow();
    expect(() => themes.parseTheme(user, { colors: { ...COLORS, text: "#fff" } })).toThrow();
    expect(() => themes.parseTheme(user, { colors: { ...COLORS, bg: "#0b0b0d; background: url(x)" } })).toThrow();
    const { line: _, ...missing } = COLORS;
    expect(() => themes.parseTheme(user, { colors: missing })).toThrow();
    expect(() => themes.parseTheme(user, { colors: COLORS, background: { fade: "sideways" } })).toThrow();
    expect(() => themes.parseTheme(user, { colors: COLORS, background: { blur: "lots" } })).toThrow();
  });

  test("a background has to be the account's own", async () => {
    const owner = newUser();
    const other = newUser();
    const mine = await themes.addBackground(owner, JPEG);
    expect(themes.parseTheme(owner, { colors: COLORS, background: { id: mine.id } }).background.id).toBe(mine.id);
    expect(() => themes.parseTheme(other, { colors: COLORS, background: { id: mine.id } })).toThrow();
    expect(() => themes.parseTheme(owner, { colors: COLORS, background: { id: "../../etc/passwd" } })).toThrow();
  });
});

describe("background images", () => {
  test("JPEG, PNG and WebP are taken, and kept as what they are", async () => {
    const user = newUser();
    expect((await themes.addBackground(user, JPEG)).type).toBe("image/jpeg");
    expect((await themes.addBackground(user, PNG)).type).toBe("image/png");
    const webp = await themes.addBackground(user, WEBP);
    expect(webp.type).toBe("image/webp");
    expect(themes.listBackgrounds(user).map((b) => b.id)[0]).toBe(webp.id); // newest first
    expect(themes.backgroundFile(user, webp.id)?.mime).toBe("image/webp");
  });

  test("anything else is refused: SVG (it could run script), text, nothing at all", async () => {
    const user = newUser();
    await expect(themes.addBackground(user, SVG)).rejects.toThrow();
    await expect(themes.addBackground(user, new TextEncoder().encode("hello"))).rejects.toThrow();
    await expect(themes.addBackground(user, new Uint8Array())).rejects.toThrow();
    expect(themes.listBackgrounds(user)).toHaveLength(0);
  });

  test("an account keeps at most MAX_BACKGROUNDS", async () => {
    const user = newUser();
    for (let i = 0; i < themes.MAX_BACKGROUNDS; i++) await themes.addBackground(user, JPEG);
    await expect(themes.addBackground(user, JPEG)).rejects.toThrow();
  });

  test("one account cannot see or delete another's", async () => {
    const owner = newUser();
    const other = newUser();
    const image = await themes.addBackground(owner, PNG);
    expect(themes.backgroundFile(other, image.id)).toBeNull();
    expect(() => themes.deleteBackground(other, image.id)).toThrow();
    expect(themes.backgroundFile(owner, image.id)).not.toBeNull();
  });

  test("deleting the one in use: the file goes, and the theme goes on without a background", async () => {
    const user = newUser();
    const image = await themes.addBackground(user, JPEG);
    themes.saveTheme(user, themes.parseTheme(user, { colors: COLORS, background: { id: image.id, strength: 0.5 } }));
    themes.deleteBackground(user, image.id);
    expect(existsSync(join(BACKGROUNDS_DIR, image.id))).toBe(false);
    expect(themes.getTheme(user)?.background).toEqual({ id: null, strength: 0.5, blur: 0, fade: "bottom" });
  });

  test("a guest's look moves to the account it signs in to — the theme only if that has none", async () => {
    const guest = newUser();
    const account = newUser();
    const image = await themes.addBackground(guest, JPEG);
    themes.saveTheme(guest, themes.parseTheme(guest, { preset: "guest", colors: COLORS, background: { id: image.id } }));
    themes.saveTheme(account, themes.parseTheme(account, { preset: "mine", colors: COLORS }));
    transferOwnership(guest, account);
    expect(themes.getTheme(account)?.preset).toBe("mine");
    expect(themes.listBackgrounds(account).map((b) => b.id)).toEqual([image.id]);
    expect(themes.getTheme(guest)).toBeNull();
  });

  test("removing an account's look takes its files with it", async () => {
    const user = newUser();
    const image = await themes.addBackground(user, JPEG);
    themes.removeThemeData(user);
    expect(themes.listBackgrounds(user)).toHaveLength(0);
    expect(existsSync(join(BACKGROUNDS_DIR, image.id))).toBe(false);
  });
});

describe("over HTTP", () => {
  test("upload, serve (immutable, never sniffed), use, delete", async () => {
    const upload = await api("POST", "/api/theme/backgrounds", PNG, "image/png");
    expect(upload.status).toBe(201);
    const { background } = (await upload.res.json()) as { background: { id: string } };
    const served = await api("GET", `/api/theme/backgrounds/${background.id}`);
    expect(served.status).toBe(200);
    expect(served.res.headers.get("content-type")).toBe("image/png");
    expect(served.res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.res.headers.get("cache-control")).toContain("immutable");
    expect(new Uint8Array(await served.res.arrayBuffer())).toEqual(PNG);

    const put = await api("PUT", "/api/theme", JSON.stringify({ preset: null, colors: COLORS, background: { id: background.id, strength: 0.4, blur: 8, fade: "even" } }));
    expect(put.status).toBe(200);
    expect(((await put.res.json()) as any).theme.background.id).toBe(background.id);

    expect((await api("DELETE", `/api/theme/backgrounds/${background.id}`)).status).toBe(200);
    expect((await api("GET", `/api/theme/backgrounds/${background.id}`)).status).toBe(404);
    const after = (await (await api("GET", "/api/theme")).res.json()) as any;
    expect(after.theme.background.id).toBeNull();
    expect((await api("DELETE", "/api/theme")).status).toBe(200);
    expect(((await (await api("GET", "/api/theme")).res.json()) as any).theme).toBeNull();
  });

  test("a bad theme is a 400, an SVG a 415", async () => {
    expect((await api("PUT", "/api/theme", JSON.stringify({ colors: { ...COLORS, accent: "javascript:1" } }))).status).toBe(400);
    expect((await api("POST", "/api/theme/backgrounds", SVG, "image/svg+xml")).status).toBe(415);
    expect((await api("GET", "/api/theme/backgrounds/not-an-id")).status).toBe(404);
  });
});
