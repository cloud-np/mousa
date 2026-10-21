/**
 * Client bootstrap: wiring, keyboard shortcuts, live sync.
 *
 * Every command goes to the server (PUT /api/player/*) rather than mutating local
 * state, so the browser, other tabs and the car all observe the same truth.
 */
import { api, initToken, type Track } from "./api.ts";
import {
  accountConfig,
  consumeAuthError,
  ensureAnonymousSession,
  onAccountChange,
  refreshAccount,
  signInWithEmail,
  signInWithGoogle,
  signOut,
  signUpWithEmail,
} from "./account.ts";
import { audio } from "./audio.ts";
import {
  bootstrap,
  getState,
  guard,
  openPlaylist,
  refreshDownloads,
  refreshLibrary,
  refreshPlaylists,
  refreshRecent,
  setState,
  subscribe,
  toast,
} from "./store.ts";
import {
  closeModal,
  render,
  renderDeviceTokens,
  renderGoogleSetupModal,
  renderNewPlaylistModal,
  renderPlaylistPicker,
  renderSignInModal,
  updateProgress,
} from "./ui.ts";
import type { PlayerState, SearchResult } from "../../server/src/types.ts";

initToken();

// ---------------------------------------------------------------- rendering

subscribe(render);
audio.setStateListener(() => {
  void guard("player", async () => {
    const state = await api.player();
    setState({ player: state });
    audio.sync(state);
  });
});

function applyPlayer(state: PlayerState): void {
  const previousTrackId = getState().player?.track?.id ?? null;
  setState({ player: state });
  audio.sync(state);
  // The server records the play when the track changes; the "Recently played" row on
  // Home is a view of that history, so it has to follow — including when the play was
  // started somewhere else (the car, another tab) and arrived over SSE.
  const trackId = state.track?.id ?? null;
  if (trackId !== null && trackId !== previousTrackId) void guard("recent", refreshRecent);
}

// ---------------------------------------------------------------- live sync

function connectEvents(): void {
  let source: EventSource | null = null;
  let retry = 1000;

  const connect = () => {
    source = new EventSource(
      `/api/player/events${localStorage.getItem("mousa.token") ? `?token=${encodeURIComponent(localStorage.getItem("mousa.token") as string)}` : ""}`,
    );
    source.addEventListener("state", (event) => {
      try {
        applyPlayer(JSON.parse((event as MessageEvent).data) as PlayerState);
      } catch {
        /* ignore malformed frame */
      }
    });
    source.addEventListener("open", () => {
      retry = 1000;
    });
    source.addEventListener("error", () => {
      source?.close();
      // EventSource would reconnect on its own, but a token change or restart
      // needs a fresh connection with backoff
      setTimeout(connect, retry);
      retry = Math.min(retry * 2, 15_000);
    });
  };

  connect();
  // resume the stream promptly when the tab wakes up
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && source?.readyState === EventSource.CLOSED) connect();
  });
}

let lastActiveDownloads = -1;
function pollDownloads(): void {
  void guard("downloads", async () => {
    await refreshDownloads();
    const state = getState();
    if (state.downloadsActive === 0 && lastActiveDownloads > 0) {
      // a batch finished: pull in the new tracks and refresh the affected playlist
      toast("Downloads finished", "ok");
      await refreshLibrary();
      if (state.view === "playlist" && state.currentPlaylist) await openPlaylist(state.currentPlaylist.playlist.id);
      await refreshPlaylists();
    }
    lastActiveDownloads = state.downloadsActive;
  });
  setTimeout(pollDownloads, getState().downloadsActive > 0 ? 1200 : 5000);
}

function startProgressLoop(): void {
  const tick = () => {
    const state = getState();
    const player = state.player;
    if (player) updateProgress(audio.position(player), player.durationMs);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

// ---------------------------------------------------------------- commands

function libraryQueue(): number[] {
  return getState().library.map((t) => t.id);
}

async function playFromRow(trackId: number): Promise<void> {
  const state = getState();
  if (state.view === "playlist" && state.currentPlaylist) {
    const ids = state.currentPlaylist.tracks.map((t) => t.id);
    const index = ids.indexOf(trackId);
    applyPlayer(
      await api.play({ trackIds: ids, context: `playlist:${state.currentPlaylist.playlist.id}`, startIndex: index < 0 ? 0 : index }),
    );
    return;
  }
  const ids = state.library.map((t) => t.id);
  const index = ids.indexOf(trackId);
  if (index === -1) {
    applyPlayer(await api.play({ trackId }));
    return;
  }
  applyPlayer(await api.play({ trackIds: ids, context: "library", startIndex: index }));
}

function searchResultFor(videoId: string): SearchResult | undefined {
  return getState().searchResults.find((r) => r.videoId === videoId);
}

async function pickPlaylistForTrack(trackIds: number[]): Promise<void> {
  renderPlaylistPicker(trackIds);
}

// ---------------------------------------------------------------- events

/** Toast prefixes: the wire action name reads badly in an error message. */
const ACTION_LABELS: Record<string, string> = {
  "import-preview": "Import",
  "import-run": "Import",
  "import-text": "Import",
};

document.addEventListener("click", (event) => {
  const target = (event.target as HTMLElement).closest("[data-action]") as HTMLElement | null;
  if (!target) return;
  const action = target.dataset.action as string;
  const id = target.dataset.id ? Number(target.dataset.id) : undefined;
  const stopAnd = (fn: () => void | Promise<void>) => {
    event.stopPropagation();
    event.preventDefault();
    void guard(ACTION_LABELS[action] ?? action, fn);
  };

  switch (action) {
    case "set-view":
      setState({ view: (target.dataset.view ?? "home") as never });
      void guard("library", async () => {
        if (target.dataset.view === "library") await refreshLibrary();
        if (target.dataset.view === "downloads") await refreshDownloads();
      });
      break;

    case "open-playlist":
      stopAnd(() => openPlaylist(id as number));
      break;

    case "play-track":
      stopAnd(async () => applyPlayer(await api.play({ trackId: id as number })));
      break;

    case "play-from-row":
      stopAnd(() => playFromRow(id as number));
      break;

    case "play-artist": {
      const artist = target.dataset.artist ?? "";
      stopAnd(async () => {
        const tracks = getState().library.filter((t) => t.artist === artist);
        if (tracks.length === 0) return;
        applyPlayer(await api.play({ trackIds: tracks.map((t) => t.id), context: `artist:${artist}` }));
      });
      break;
    }

    case "play-all":
    case "shuffle-play": {
      const source = target.dataset.source;
      const shouldShuffle = action === "shuffle-play";
      stopAnd(async () => {
        let ids: number[] = [];
        let context = "library";
        if (source === "playlist" && id !== undefined) {
          const data = await api.playlist(id);
          ids = data.tracks.map((t) => t.id);
          context = `playlist:${id}`;
        } else {
          ids = libraryQueue();
        }
        if (ids.length === 0) {
          toast("Nothing to play", "error");
          return;
        }
        if (shouldShuffle && getState().player?.shuffle !== true) await api.shuffle(true);
        applyPlayer(await api.play({ trackIds: ids, context }));
      });
      break;
    }

    case "queue-next":
      stopAnd(async () => applyPlayer(await api.queueAdd(id as number, true)));
      break;

    case "queue-add":
      stopAnd(async () => {
        applyPlayer(await api.queueAdd(id as number, false));
        toast("Added to the end of the queue", "ok");
      });
      break;

    case "pick-suggestion": {
      const value = target.dataset.value ?? "";
      stopAnd(async () => {
        setState({ searchQuery: value, searchSuggestions: [] });
        await runSearch(value);
      });
      break;
    }

    case "add-to-playlist":
      if (id !== undefined) void pickPlaylistForTrack([id]);
      break;

    case "delete-track":
      stopAnd(async () => {
        if (!window.confirm("Delete this track from the library and remove the audio file?")) return;
        await api.deleteTrack(id as number, true);
        await refreshLibrary();
        toast("Track deleted", "ok");
      });
      break;

    case "remove-from-playlist":
      stopAnd(async () => {
        await api.removeFromPlaylist(Number(target.dataset.playlist), id as number);
        await openPlaylist(Number(target.dataset.playlist));
        await refreshPlaylists();
      });
      break;

    case "download-video": {
      const videoId = target.dataset.video ?? "";
      const result = searchResultFor(videoId);
      stopAnd(async () => {
        await api.download({
          videoIds: [
            {
              videoId,
              title: result?.title,
              artist: result?.artist,
              thumbnailUrl: result?.thumbnailUrl ?? undefined,
            },
          ],
        });
        toast("Queued for download", "ok");
        await refreshDownloads();
        setState({ view: "downloads" });
      });
      break;
    }

    case "cancel-download":
    case "dismiss-download":
      stopAnd(async () => {
        await api.cancelDownload(id as number);
        await refreshDownloads();
      });
      break;

    case "clear-downloads":
      stopAnd(async () => {
        const { cleared } = await api.clearDownloads("all");
        toast(`Cleared ${cleared} finished downloads`, "ok");
        await refreshDownloads();
      });
      break;

    case "scan":
      stopAnd(async () => {
        const report = await api.scan();
        toast(`Scanned ${report.files} files (+${report.added} new)`, "ok");
        await refreshLibrary();
      });
      break;

    case "toggle":
      stopAnd(async () => applyPlayer(await api.toggle()));
      break;
    case "next":
      stopAnd(async () => applyPlayer(await api.next()));
      break;
    case "previous":
      stopAnd(async () => applyPlayer(await api.previous()));
      break;
    case "toggle-shuffle":
      stopAnd(async () => applyPlayer(await api.shuffle(!(getState().player?.shuffle ?? false))));
      break;
    case "cycle-repeat": {
      const current = getState().player?.repeat ?? "off";
      const next = current === "off" ? "all" : current === "all" ? "one" : "off";
      stopAnd(async () => applyPlayer(await api.repeat(next)));
      break;
    }
    case "toggle-mute": {
      const player = getState().player;
      // the muted flag travels on its own, so the level survives a mute/unmute round trip
      stopAnd(async () => applyPlayer(await api.setMuted(!(player?.muted ?? false))));
      break;
    }
    case "toggle-queue":
      setState({ queueOpen: !getState().queueOpen });
      break;
    case "clear-queue":
      stopAnd(async () => applyPlayer(await api.queueClear()));
      break;
    case "jump-queue": {
      const index = Number(target.dataset.index);
      stopAnd(async () => {
        const player = getState().player;
        const item = player?.queue[index];
        if (!item) return;
        // rebuild the queue from this point so the skipped tracks are not replayed
        const rest = (player?.queue ?? []).slice(index).map((q) => q.track.id);
        applyPlayer(await api.play({ trackIds: rest, context: player?.context ?? null }));
      });
      break;
    }
    case "remove-queue":
      stopAnd(async () => applyPlayer(await api.queueRemove(Number(target.dataset.index))));
      break;

    case "rename-playlist":
      stopAnd(async () => {
        const current = getState().currentPlaylist?.playlist;
        if (!current) return;
        const name = window.prompt("Playlist name", current.name);
        if (!name) return;
        await api.renamePlaylist(current.id, name);
        await openPlaylist(current.id);
        await refreshPlaylists();
      });
      break;

    case "delete-playlist":
      stopAnd(async () => {
        if (!window.confirm("Delete this playlist? The downloaded files stay in your library.")) return;
        await api.deletePlaylist(id as number);
        await refreshPlaylists();
        setState({ view: "home", currentPlaylist: null });
      });
      break;

    case "import-preview":
      stopAnd(async () => {
        const url = (document.getElementById("import-url") as HTMLInputElement | null)?.value ?? getState().importUrl;
        if (!url.trim()) {
          toast("Paste a Spotify playlist link first", "error");
          return;
        }
        setState({ importing: true, importUrl: url, importPreview: null });
        try {
          const preview = await api.importPreview(url);
          setState({ importPreview: preview, importing: false });
        } finally {
          setState({ importing: false });
        }
      });
      break;

    case "import-run":
      stopAnd(async () => {
        const url = getState().importUrl;
        const preview = getState().importPreview;
        // Hand the server every match the reviewer settled on — auto-matched rows and
        // picked alternatives alike — so the playlist is built from what they just saw
        // instead of being re-decided (and re-searched) all over again.
        const selections = (preview?.tracks ?? [])
          .filter((track) => track.match !== null)
          .map((track) => ({ position: track.position, match: track.match as NonNullable<typeof track.match> }));
        setState({ importing: true });
        const result = await api.importSpotify({ url, selections });
        setState({ importing: false, importPreview: null, importUrl: "" });
        toast(`${result.enqueued} tracks queued, ${result.alreadyInLibrary} already in library`, "ok");
        await refreshPlaylists();
        await openPlaylist(result.playlist.id);
      });
      break;

    case "import-clear":
      setState({ importPreview: null });
      break;

    case "import-text":
      stopAnd(async () => {
        const text = (document.getElementById("import-text") as HTMLTextAreaElement | null)?.value ?? "";
        if (!text.trim()) {
          toast("Paste the CSV first", "error");
          return;
        }
        setState({ importing: true });
        const result = await api.importSpotify({ text, name: "Imported playlist" });
        setState({ importing: false });
        toast(`${result.enqueued} queued, ${result.alreadyInLibrary} already here`, "ok");
        await refreshPlaylists();
        await openPlaylist(result.playlist.id);
      });
      break;

    case "pick-playlist":
      stopAnd(async () => {
        const tracks = (target.dataset.tracks ?? "").split(",").map(Number).filter(Number.isFinite);
        const playlistId = Number(target.dataset.id);
        const { added, skipped } = await api.addToPlaylist(playlistId, tracks);
        closeModal();
        await refreshPlaylists();
        toast(`Added ${added}${skipped ? `, skipped ${skipped}` : ""} to playlist`, "ok");
      });
      break;

    case "create-playlist-for":
      stopAnd(async () => {
        const name = (document.getElementById("new-playlist-name") as HTMLInputElement | null)?.value?.trim();
        if (!name) {
          toast("Give the playlist a name", "error");
          return;
        }
        const tracks = (target.dataset.tracks ?? "").split(",").map(Number).filter(Number.isFinite);
        const playlist = await api.createPlaylist(name, tracks);
        closeModal();
        await refreshPlaylists();
        await openPlaylist(playlist.id);
      });
      break;

    case "create-playlist-prompt":
      renderNewPlaylistModal();
      break;

    case "create-playlist":
      stopAnd(async () => {
        const name = (document.getElementById("new-playlist-name") as HTMLInputElement | null)?.value?.trim();
        if (!name) {
          toast("Give the playlist a name", "error");
          return;
        }
        const playlist = await api.createPlaylist(name);
        closeModal();
        await refreshPlaylists();
        await openPlaylist(playlist.id);
      });
      break;

    case "close-modal":
      closeModal();
      break;

    // ------------------------------------------------------------ account
    case "sign-in-prompt":
      renderSignInModal("signin");
      break;

    case "sign-up-prompt":
      renderSignInModal("signup");
      break;

    case "sign-in-google":
      // Until credentials exist there is nothing to redirect to, so explain what is missing
      // rather than appearing to do nothing.
      if (!accountConfig().googleEnabled) {
        renderGoogleSetupModal();
        break;
      }
      void guard("Google sign-in", async () => {
        await signInWithGoogle();
      });
      break;

    case "sign-in-email": {
      const email = (document.getElementById("account-email") as HTMLInputElement | null)?.value.trim() ?? "";
      const password = (document.getElementById("account-password") as HTMLInputElement | null)?.value ?? "";
      if (!email || !password) {
        toast("Enter your email and password", "error");
        break;
      }
      void guard("sign-in", async () => {
        await signInWithEmail(email, password);
        closeModal();
        toast("Signed in — your playlists and history moved with the account", "ok");
      });
      break;
    }

    case "sign-up-email": {
      const name = (document.getElementById("account-name") as HTMLInputElement | null)?.value.trim() || "Listener";
      const email = (document.getElementById("account-email") as HTMLInputElement | null)?.value.trim() ?? "";
      const password = (document.getElementById("account-password") as HTMLInputElement | null)?.value ?? "";
      if (!email || password.length < 8) {
        toast("Enter an email and a password of at least 8 characters", "error");
        break;
      }
      void guard("sign-up", async () => {
        await signUpWithEmail(name, email, password);
        closeModal();
        toast("Account created — your playlists came with it", "ok");
      });
      break;
    }

    case "sign-out":
      void guard("sign-out", async () => {
        await signOut();
        toast("Signed out — this browser is a guest account again", "info");
      });
      break;

    case "create-device-token": {
      const label = (document.getElementById("device-token-label") as HTMLInputElement | null)?.value.trim() || "Car";
      void guard("device token", async () => {
        const created = await api.createDeviceToken(label);
        await renderDeviceTokens(created.token);
        toast("Token created — copy it now, it is shown once", "ok");
      });
      break;
    }

    case "revoke-device-token": {
      const tokenId = target.dataset.id as string;
      void guard("revoke token", async () => {
        await api.revokeDeviceToken(tokenId);
        await renderDeviceTokens();
        toast("Token revoked", "info");
      });
      break;
    }
  }
});

// Clicking the dimmed area around a modal (but not the card itself) dismisses it.
document.getElementById("modal")?.addEventListener("click", (event) => {
  if (event.target === event.currentTarget) closeModal();
});

// select + input driven actions
document.addEventListener("change", (event) => {
  const target = event.target as HTMLElement;

  if (target.id === "library-sort") {
    setState({ librarySort: (target as HTMLSelectElement).value as never });
    void guard("sort", refreshLibrary);
    return;
  }

  if (target.dataset.action === "pick-alt") {
    const select = target as HTMLSelectElement;
    const videoId = select.value;
    if (!videoId) return;
    const option = select.selectedOptions[0];
    const position = Number(select.dataset.position);
    void guard("pick", async () => {
      const preview = getState().importPreview;
      if (!preview) return;
      const tracks = preview.tracks.map((track) => {
        if (track.position !== position) return track;
        return {
          ...track,
          status: "matched" as const,
          confidence: 1,
          match: {
            videoId,
            title: option?.dataset.title ?? track.title,
            rawTitle: option?.dataset.title ?? track.title,
            artist: option?.dataset.artist ?? track.artist,
            channel: null,
            durationMs: track.durationMs ?? 0,
            thumbnailUrl: null,
            downloaded: false,
            trackId: null,
            viewCount: null,
            kind: "song" as const,
            score: 1,
          },
        };
      });
      // chosen matches are queued directly at import time via a manual download
      await api.download({
        videoIds: [
          {
            videoId,
            title: tracks.find((t) => t.position === position)?.match?.title,
            artist: tracks.find((t) => t.position === position)?.match?.artist,
          },
        ],
      });
      setState({
        importPreview: {
          ...preview,
          tracks,
          matched: tracks.filter((t) => t.status === "matched" || t.status === "already-in-library").length,
        },
      });
      toast("Queued the track you picked", "ok");
      await refreshDownloads();
    });
  }
});

// text inputs
document.addEventListener("input", (event) => {
  const target = event.target as HTMLElement;
  if (target.id === "library-filter") {
    setState({ libraryFilter: (target as HTMLInputElement).value });
    window.clearTimeout(filterTimer);
    filterTimer = window.setTimeout(() => void guard("filter", refreshLibrary), 300);
  }
  if (target.id === "search-input") {
    const value = (target as HTMLInputElement).value;
    setState({ searchQuery: value });
    window.clearTimeout(searchTimer);
    window.clearTimeout(suggestTimer);
    if (!value.trim()) {
      setState({ searchResults: [], searchSuggestions: [] });
      return;
    }
    suggestTimer = window.setTimeout(() => void runSuggest(value), 150);
    searchTimer = window.setTimeout(() => void runSearch(value), 350);
  }
  if (target.id === "import-url") {
    setState({ importUrl: (target as HTMLInputElement).value });
  }
  if (target.id === "seek") {
    const player = getState().player;
    if (!player) return;
    const ratio = Number((target as HTMLInputElement).value) / 1000;
    updateProgress(ratio * player.durationMs, player.durationMs);
  }
  if (target.id === "volume") {
    audio.setVolume(Number((target as HTMLInputElement).value) / 100);
  }
});

let searchTimer = 0;
let filterTimer = 0;
let suggestTimer = 0;

async function runSearch(query: string): Promise<void> {
  setState({ searchLoading: true });
  try {
    const { results } = await api.search(query, 20);
    if (getState().searchQuery.trim() === query.trim()) setState({ searchResults: results });
  } catch (err) {
    toast(`Search failed: ${(err as Error).message}`, "error");
  } finally {
    setState({ searchLoading: false });
  }
}

/**
 * Completions for the search box. Best-effort and stale-guarded: only the query that is
 * still in the box may write suggestions, or a slow reply for an old term would overwrite
 * the list under the user's cursor.
 */
async function runSuggest(query: string): Promise<void> {
  const trimmed = query.trim();
  if (trimmed.length < 2) {
    setState({ searchSuggestions: [] });
    return;
  }
  try {
    const { suggestions } = await api.suggest(trimmed);
    if (getState().searchQuery.trim() !== trimmed) return;
    setState({ searchSuggestions: suggestions });
  } catch {
    /* suggestions are a convenience — never surface a failure for them */
  }
}

// seek release (change fires on mouseup / keyboard commit)
document.addEventListener("change", (event) => {
  const target = event.target as HTMLElement;
  if (target.id !== "seek") return;
  const player = getState().player;
  if (!player) return;
  const ratio = Number((target as HTMLInputElement).value) / 1000;
  void guard("seek", async () => {
    applyPlayer(await api.seek(Math.round(ratio * player.durationMs)));
  });
});

document.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement;
  const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable;
  if (typing) {
    if (event.key === "Enter" && target.id === "search-input") {
      event.preventDefault();
      setState({ searchSuggestions: [] });
      void runSearch((target as HTMLInputElement).value);
    }
    return;
  }

  switch (event.key) {
    case " ":
      event.preventDefault();
      void guard("toggle", async () => applyPlayer(await api.toggle()));
      break;
    case "ArrowRight":
      event.preventDefault();
      void guard("next", async () => applyPlayer(await api.next()));
      break;
    case "ArrowLeft":
      event.preventDefault();
      void guard("previous", async () => applyPlayer(await api.previous()));
      break;
    case "ArrowUp":
      event.preventDefault();
      void guard("volume", async () => applyPlayer(await api.volume(Math.min(1, (getState().player?.volume ?? 0.8) + 0.05))));
      break;
    case "ArrowDown":
      event.preventDefault();
      void guard("volume", async () => applyPlayer(await api.volume(Math.max(0, (getState().player?.volume ?? 0.8) - 0.05))));
      break;
    case "m":
      void guard("mute", async () => {
        applyPlayer(await api.setMuted(!(getState().player?.muted ?? false)));
      });
      break;
    case "s":
      void guard("shuffle", async () => applyPlayer(await api.shuffle(!(getState().player?.shuffle ?? false))));
      break;
    case "r": {
      const current = getState().player?.repeat ?? "off";
      void guard("repeat", async () => applyPlayer(await api.repeat(current === "off" ? "all" : current === "all" ? "one" : "off")));
      break;
    }
    case "q":
      setState({ queueOpen: !getState().queueOpen });
      break;
    case "/":
      event.preventDefault();
      setState({ view: "search" });
      setTimeout(() => document.getElementById("search-input")?.focus(), 0);
      break;
    case "Escape":
      closeModal();
      if (getState().queueOpen) setState({ queueOpen: false });
      if (getState().searchSuggestions.length > 0) setState({ searchSuggestions: [] });
      break;
  }
});

// ---------------------------------------------------------------- drag reorder

let dragTrackId: number | null = null;

document.addEventListener("dragstart", (event) => {
  const row = (event.target as HTMLElement).closest("[data-track-id]") as HTMLElement | null;
  if (!row) return;
  dragTrackId = Number(row.dataset.trackId);
  row.classList.add("dragging");
  event.dataTransfer?.setData("text/plain", String(dragTrackId));
});

document.addEventListener("dragend", (event) => {
  (event.target as HTMLElement).closest("[data-track-id]")?.classList.remove("dragging");
  document.querySelectorAll(".drop-target").forEach((el) => el.classList.remove("drop-target"));
  dragTrackId = null;
});

document.addEventListener("dragover", (event) => {
  const list = (event.target as HTMLElement).closest("[data-playlist-id]");
  if (!list || dragTrackId === null) return;
  event.preventDefault();
  const row = (event.target as HTMLElement).closest("[data-track-id]") as HTMLElement | null;
  document.querySelectorAll(".drop-target").forEach((el) => el.classList.remove("drop-target"));
  row?.classList.add("drop-target");
});

document.addEventListener("drop", (event) => {
  const list = (event.target as HTMLElement).closest("[data-playlist-id]") as HTMLElement | null;
  if (!list || dragTrackId === null) return;
  event.preventDefault();
  const playlistId = Number(list.dataset.playlistId);
  const row = (event.target as HTMLElement).closest("[data-track-id]") as HTMLElement | null;
  const targetId = row ? Number(row.dataset.trackId) : null;
  const state = getState();
  const tracks: Track[] = state.currentPlaylist?.tracks ?? [];
  const ids = tracks.map((t) => t.id);
  const from = ids.indexOf(dragTrackId);
  if (from === -1) return;
  ids.splice(from, 1);
  const to = targetId === null ? ids.length : Math.max(0, ids.indexOf(targetId));
  ids.splice(to, 0, dragTrackId);
  dragTrackId = null;

  void guard("reorder", async () => {
    await api.reorderPlaylist(playlistId, ids);
    await openPlaylist(playlistId);
  });
});

// ---------------------------------------------------------------- boot

function showConfigHint(): void {
  const host = document.getElementById("banner");
  if (!host) return;
  const state = getState();
  if (state.health && !state.health.ytdlpAvailable) {
    host.className = "banner error";
    host.textContent = "yt-dlp is missing — searching and downloading are disabled. Install it and restart the server.";
  } else if (state.health?.authRequired && !localStorage.getItem("mousa.token")) {
    host.className = "banner error";
    host.textContent = "This server requires a token. Open it as http://host:8787/?token=YOUR_TOKEN once.";
  } else {
    host.className = "banner hidden";
    host.textContent = "";
  }
}

void (async () => {
  // Take an account before loading anything: playlists, queue and history are per-account,
  // so the guest session has to exist first or the first fetch lands in the shared bucket.
  await ensureAnonymousSession();

  // A failed OAuth round trip comes back as ?error=… — surface it and clean the URL.
  const authError = consumeAuthError();
  if (authError) toast(authError, "error");

  // When an account appears or changes, the server-side data changes with it.
  onAccountChange(() => {
    render(getState());
    void guard("account", async () => {
      const [player] = await Promise.all([api.player(), refreshPlaylists()]);
      setState({ player });
    });
  });

  await bootstrap();
  showConfigHint();
  connectEvents();
  startProgressLoop();
  pollDownloads();
  render(getState());
})();
