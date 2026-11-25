/**
 * Playlist covers: which picture a playlist or a discovered playlist shows, and the "Change
 * cover" flow for the account's own.
 *
 * A playlist's picture is, in order: its own `coverUrl` (an uploaded picture, or the one an
 * import brought along from Spotify / YouTube), the mosaic of its first tracks' art where a
 * view has the tracks, and last a generated cover (cover-gen.ts) — never an empty box.
 */
import { api, token } from "./api.ts";
import { escapeHtml, generatedCoverHtml } from "./cover-gen.ts";
import { refreshPlaylistData, toast } from "./store.ts";

/** A cover URL as an `<img>` can load it: our own `/api/…` pictures carry the token in the query. */
export function coverSrc(url: string | null | undefined): string | null {
  if (!url) return null;
  if (!url.startsWith("/api/")) return url;
  const current = token();
  return current ? `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(current)}` : url;
}

/**
 * A picture, or the generated cover for `title` when there is none — or when the picture
 * fails to load (a CDN refusing, an offline device): the `<img>` swaps itself for it.
 */
export function coverArt(url: string | null | undefined, title: string, cls: string): string {
  const src = coverSrc(url);
  if (!src) return generatedCoverHtml(title, cls);
  return `<img class="${escapeHtml(cls)}" src="${escapeHtml(src)}" alt="" loading="lazy" decoding="async" data-title="${escapeHtml(title)}" onerror="window.__coverFallback&&window.__coverFallback(this)">`;
}

declare global {
  interface Window {
    __coverFallback?: (img: HTMLImageElement) => void;
  }
}

if (typeof window !== "undefined") {
  window.__coverFallback = (img) => {
    img.outerHTML = generatedCoverHtml(img.dataset.title ?? "", img.className);
  };
}

// ---------------------------------------------------------------- "Change cover"

/** At most this many pixels on a side: a cover is a small square, not a photo. */
const COVER_SIZE = 640;

/** The picture scaled down and cropped to a square, as a JPEG (a few tens of KB). Null: not an image the browser can read. */
export async function squareCover(file: Blob): Promise<Blob | null> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return null;
  }
  const side = Math.min(bitmap.width, bitmap.height);
  const size = Math.min(COVER_SIZE, side);
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
  bitmap.close();
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), "image/jpeg", 0.88));
}

/** Pick a picture and make it the playlist's cover. */
export function chooseCover(playlistId: number): void {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/jpeg,image/png,image/webp,image/*";
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    if (file) void uploadCover(playlistId, file);
  });
  input.click();
}

async function uploadCover(playlistId: number, file: File): Promise<void> {
  const image = await squareCover(file);
  if (!image) {
    toast("That file is not a picture this browser can read", "error");
    return;
  }
  try {
    await api.uploadPlaylistCover(playlistId, image);
    await refreshPlaylistData();
    toast("Cover changed", "ok");
  } catch (err) {
    toast(`Cover: ${(err as Error).message}`, "error");
  }
}

/** Back to the picture the playlist came with (an imported one's source cover) or none. */
export async function resetCover(playlistId: number): Promise<void> {
  try {
    await api.resetPlaylistCover(playlistId);
    await refreshPlaylistData();
    toast("Cover reset", "ok");
  } catch (err) {
    toast(`Cover: ${(err as Error).message}`, "error");
  }
}
