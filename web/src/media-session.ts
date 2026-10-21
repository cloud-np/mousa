/**
 * Media Session: what the lock screen, AirPods, a Bluetooth head unit and CarPlay's
 * "Now Playing" screen show — and the buttons they send back.
 *
 * Every action goes through the same commands as the player bar: normally a SERVER call
 * (the queue lives on the server, so "next" from the car must not be handled by this
 * element alone), and with the server out of reach the local transport (local-player.ts),
 * so the lock screen and the car keep working offline.
 */
import { absoluteUrl, coverUrl, type PlayerState, type Track } from "./api.ts";

export interface MediaCommands {
  play(): void;
  pause(): void;
  stop(): void;
  next(): void;
  previous(): void;
  seekTo(positionMs: number): void;
  seekBy(deltaMs: number): void;
}

const supported = typeof navigator !== "undefined" && "mediaSession" in navigator;

/**
 * iOS shows ±10 s skip buttons INSTEAD of previous/next as soon as seekbackward/
 * seekforward handlers exist — on the lock screen and in CarPlay. For a music player
 * track skipping is what the car's buttons should do, so iOS gets only the track actions.
 */
const isIOS =
  typeof navigator !== "undefined" &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

let metadataKey = "";
let positionKey = "";
/** Bumped whenever the metadata changes, so an artwork fetch for a track already left behind is dropped. */
let metadataSeq = 0;
/** The page-fetched cover the session shows now, as a blob: URL (revoked once it is replaced). */
let artworkBlob: { src: string; objectUrl: string; type: string } | null = null;
/** How long a track change waits for its cover before showing the title with the plain URL. */
const ARTWORK_GRACE_MS = 400;
/** After that the fetch may still land (a slow link in the car) — until this gives up. */
const ARTWORK_TIMEOUT_MS = 8000;

export function installMediaSession(commands: MediaCommands): void {
  if (!supported) return;
  const set = (action: MediaSessionAction, handler: MediaSessionActionHandler) => {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      /* this browser does not know the action */
    }
  };
  set("play", () => commands.play());
  set("pause", () => commands.pause());
  set("stop", () => commands.stop());
  set("nexttrack", () => commands.next());
  set("previoustrack", () => commands.previous());
  set("seekto", (details) => {
    if (typeof details.seekTime === "number" && Number.isFinite(details.seekTime)) commands.seekTo(details.seekTime * 1000);
  });
  if (!isIOS) {
    set("seekbackward", (details) => commands.seekBy(-(details.seekOffset ?? 10) * 1000));
    set("seekforward", (details) => commands.seekBy((details.seekOffset ?? 10) * 1000));
  }
}

/** Declared pixel sizes, so the OS picks the sharpest image instead of guessing. */
function sizesOf(url: string, ours: boolean): string {
  const youtube = /\/(maxresdefault|sddefault|hqdefault|mqdefault|default)\.(?:jpg|webp)/.exec(url);
  if (youtube) {
    const known: Record<string, string> = {
      maxresdefault: "1280x720",
      sddefault: "640x480",
      hqdefault: "480x360",
      mqdefault: "320x180",
      default: "120x90",
    };
    return known[youtube[1] as string] ?? "";
  }
  const sized = /=w(\d+)-h(\d+)/.exec(url);
  if (sized) return `${sized[1]}x${sized[2]}`;
  return ours ? "512x512" : "";
}

/**
 * Absolute URLs: the lock screen and the car fetch artwork themselves, with no headers —
 * and without this page's cookies, which is why our own covers are handed over as blob:
 * URLs (see coverFromPage). YouTube thumbnails and the app icons are public as they are.
 */
function artworkFor(track: Track): MediaImage[] {
  const url = coverUrl(track);
  if (url) {
    const sizes = sizesOf(url, !!track.artUrl);
    return [{ src: absoluteUrl(url), ...(sizes ? { sizes } : {}) }];
  }
  // no cover at all: the app icon beats an empty grey square
  return [
    { src: absoluteUrl("/icons/icon-512.png"), sizes: "512x512", type: "image/png" },
    { src: absoluteUrl("/icons/icon-192.png"), sizes: "192x192", type: "image/png" },
  ];
}

/**
 * Our own cover endpoint is behind sign-in: the OS (lock screen, CarPlay) fetches artwork
 * with no session cookie, so a plain /api/tracks/{id}/cover URL comes back 401 and shows
 * nothing. Same-origin artwork is therefore fetched here, by the page, with its
 * credentials, and handed over as a blob: URL. The public app icons need none of that.
 */
function fetchedByPage(src: string): boolean {
  try {
    const url = new URL(src, window.location.href);
    return url.origin === window.location.origin && !url.pathname.startsWith("/icons/");
  } catch {
    return false;
  }
}

async function coverFromPage(src: string): Promise<Blob | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ARTWORK_TIMEOUT_MS);
  try {
    const res = await fetch(src, { credentials: "include", signal: controller.signal });
    if (!res.ok) return null;
    const blob = await res.blob();
    return blob.size > 0 && (blob.type === "" || blob.type.startsWith("image/")) ? blob : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function assignMetadata(fields: { title: string; artist: string; album: string }, artwork: MediaImage[]): void {
  try {
    navigator.mediaSession.metadata = new MediaMetadata({ ...fields, artwork });
  } catch {
    /* MediaMetadata missing or the artwork was rejected */
  }
}

/** Swap the blob the session points at; the one it replaces is revoked (after the new metadata is set). */
function holdBlob(next: typeof artworkBlob): void {
  const previous = artworkBlob;
  artworkBlob = next;
  if (previous && previous.objectUrl !== next?.objectUrl) URL.revokeObjectURL(previous.objectUrl);
}

function setTrackMetadata(track: Track): void {
  const seq = ++metadataSeq;
  const fields = { title: track.title, artist: track.artist || "", album: track.album ?? "" };
  const artwork = artworkFor(track);
  const first = artwork[0];
  if (!first || !fetchedByPage(first.src)) {
    assignMetadata(fields, artwork);
    holdBlob(null);
    return;
  }
  const blobArtwork = (held: NonNullable<typeof artworkBlob>): MediaImage[] => [
    { src: held.objectUrl, ...(first.sizes ? { sizes: first.sizes } : {}), ...(held.type ? { type: held.type } : {}) },
  ];
  // the same cover as now (a retag of the playing track): no need to fetch it again
  if (artworkBlob?.src === first.src) {
    assignMetadata(fields, blobArtwork(artworkBlob));
    return;
  }
  // Usually the cover arrives within a moment and the metadata is set once, art and all.
  // If it is slow the title goes up with the plain URL first, and the art follows.
  let shown = false;
  const grace = setTimeout(() => {
    if (seq !== metadataSeq) return;
    shown = true;
    assignMetadata(fields, artwork);
  }, ARTWORK_GRACE_MS);
  void coverFromPage(first.src).then((blob) => {
    clearTimeout(grace);
    if (seq !== metadataSeq) return; // the track moved on meanwhile
    if (!blob) {
      // no luck from the page either: the plain URL is the best there is
      if (!shown) assignMetadata(fields, artwork);
      holdBlob(null);
      return;
    }
    const held = { src: first.src, objectUrl: URL.createObjectURL(blob), type: blob.type };
    assignMetadata(fields, blobArtwork(held));
    holdBlob(held);
  });
}

/**
 * Keep the session in step with the server state. Metadata is only rebuilt when the track
 * (or its art) changes — reassigning it makes some head units redraw and flicker.
 */
export function updateMediaSession(state: PlayerState | null, positionMs: number): void {
  if (!supported) return;
  const session = navigator.mediaSession;
  const track = state?.track ?? null;

  if (!state || !track) {
    if (metadataKey) {
      session.metadata = null;
      metadataKey = "";
      metadataSeq++;
      holdBlob(null);
    }
    positionKey = "";
    session.playbackState = "none";
    try {
      session.setPositionState?.();
    } catch {
      /* nothing to clear */
    }
    return;
  }

  const key = `${track.id}\n${track.title}\n${track.artist}\n${track.album ?? ""}\n${coverUrl(track) ?? ""}`;
  if (key !== metadataKey) {
    metadataKey = key;
    setTrackMetadata(track);
  }

  session.playbackState = state.isPlaying ? "playing" : "paused";

  // setPositionState throws on a bad value (NaN, negative, position past the end), and
  // one bad call must not stop the rest of the update
  const durationSec = (state.durationMs || track.durationMs || 0) / 1000;
  if (typeof session.setPositionState !== "function") return;
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    try {
      session.setPositionState();
    } catch {
      /* ignore */
    }
    return;
  }
  const positionSec = Math.min(durationSec, Math.max(0, Number.isFinite(positionMs) ? positionMs / 1000 : 0));
  const nextKey = `${track.id}:${Math.round(positionSec)}:${durationSec}:${state.isPlaying}`;
  if (nextKey === positionKey) return;
  positionKey = nextKey;
  try {
    session.setPositionState({ duration: durationSec, playbackRate: 1, position: positionSec });
  } catch {
    /* ignore */
  }
}
