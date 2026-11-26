/**
 * Listening to a search result before downloading it. The server fetches its audio with yt-dlp
 * into a short-lived cache (GET /api/youtube/:videoId/audio, server/src/preview.ts), which takes
 * a few seconds the first time: the row says "Loading…" meanwhile. Nothing goes into the library
 * or the queue.
 *
 * A preview has its own <audio> element, apart from the player's (audio.ts): it is not in the
 * queue, the server's player knows nothing of it, and the other devices see nothing. Starting
 * one pauses the player if it is making sound on this device, as pressing pause would. The
 * player starting again stops the preview. There is one preview at a time, and it stops at its
 * end, or when the search page is left (that is where its controls are).
 *
 * What shows: AppState.preview names the song and whether it is loading, playing or paused (a
 * change redraws the search page). The position goes straight to the row's progress line
 * (--preview-progress) without a redraw.
 */
import { previewUrl } from "./api.ts";
import { getState, setState, subscribe, toast } from "./store.ts";

type Status = "loading" | "playing" | "paused";

let el: HTMLAudioElement | null = null;
let current: string | null = null;
let pausePlayer: () => void = () => undefined;
let playerElement: HTMLMediaElement | null = null;

function show(status: Status | null): void {
  const preview = status && current ? { videoId: current, status } : null;
  const held = getState().preview;
  if (held?.videoId === preview?.videoId && held?.status === preview?.status) return;
  setState({ preview });
}

/** The row's progress line, without redrawing the page. */
function paintProgress(): void {
  if (!el || !current) return;
  const row = document.querySelector<HTMLElement>(`.result-row[data-video="${CSS.escape(current)}"]`);
  const ratio = Number.isFinite(el.duration) && el.duration > 0 ? el.currentTime / el.duration : 0;
  row?.style.setProperty("--preview-progress", ratio.toFixed(4));
}

function element(): HTMLAudioElement {
  if (el) return el;
  const audio = new Audio();
  audio.preload = "auto";
  audio.setAttribute("playsinline", "");
  // in the page, as the player's is: inspectable from devtools (after the player's, which stays the first)
  audio.className = "preview-audio";
  audio.style.display = "none";
  document.body.appendChild(audio);
  audio.addEventListener("playing", () => show("playing"));
  audio.addEventListener("waiting", () => {
    if (!audio.paused) show("loading");
  });
  audio.addEventListener("pause", () => {
    // the end, or a stop, says so itself
    if (current && !audio.ended && audio.getAttribute("src")) show("paused");
  });
  audio.addEventListener("ended", () => stopPreview());
  audio.addEventListener("timeupdate", paintProgress);
  audio.addEventListener("error", () => {
    if (!current || !audio.getAttribute("src")) return;
    toast("Can't play this one before downloading it — try Download", "error");
    stopPreview();
  });
  el = audio;
  return audio;
}

/**
 * Play or pause the preview of `videoId`; another one playing stops. Call it inside the tap:
 * a phone lets a page start audio only from one.
 */
export function togglePreview(videoId: string): void {
  const audio = element();
  if (current === videoId) {
    if (audio.paused) {
      void audio.play().catch(() => undefined);
      show("loading");
    } else {
      audio.pause();
    }
    return;
  }
  stopPreview();
  // the player, if it makes sound here, pauses as it would for the pause button
  if (playerElement && !playerElement.paused) pausePlayer();
  current = videoId;
  // Discover's Spotify rows preview Spotify's own 30-second clip: the "id" is then its URL
  audio.src = /^https:\/\//.test(videoId) ? videoId : previewUrl(videoId);
  show("loading");
  void audio.play().catch((err: Error) => {
    if (err.name === "AbortError") return; // stopped (or another one started) before it began
    if (err.name === "NotAllowedError") toast("Tap play again to listen", "error");
  });
}

/** Stop listening (the end of the song, the page left, the player playing again). */
export function stopPreview(): void {
  if (!current && !getState().preview) return;
  current = null;
  if (el) {
    el.pause();
    el.removeAttribute("src");
    el.load();
  }
  show(null);
}

/** Whether a preview of `videoId` is under way (playing, or loading to play). */
export function isPreviewing(videoId: string): boolean {
  const preview = getState().preview;
  return preview?.videoId === videoId && preview.status !== "paused";
}

/**
 * Wire it to the player (main.ts): how to pause it, and its element — the player making a
 * sound again stops the preview.
 */
export function installPreview(options: { playerElement: HTMLMediaElement; pausePlayer: () => void }): void {
  playerElement = options.playerElement;
  pausePlayer = options.pausePlayer;
  playerElement.addEventListener("playing", () => stopPreview());
  subscribe((state, changed) => {
    // its controls are on the search results (Discover): leaving it stops the preview
    if (changed.has("view") && state.view !== "discover") stopPreview();
  });
}
