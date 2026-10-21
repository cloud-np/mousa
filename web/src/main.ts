/**
 * Client bootstrap: wiring, keyboard shortcuts, live sync.
 *
 * Every command goes to the server (PUT /api/player/*) rather than mutating local
 * state, so the browser, other tabs and the car all observe the same truth.
 */
import {
  api,
  ApiError,
  initToken,
  onServerTokenRejected,
  onSignInRequired,
  setToken,
  token,
  type PlayerState,
  type Track,
} from "./api.ts";
import {
  accountConfig,
  consumeAuthError,
  currentAccount,
  ensureAnonymousSession,
  isSignedIn,
  onAccountChange,
  refreshAccount,
  signInWithEmail,
  signInWithGoogle,
  signOut,
  signUpWithEmail,
} from "./account.ts";
import { audio } from "./audio.ts";
import {
  closeExtend,
  closeReview,
  connectSpotify,
  consumeSpotifyReturn,
  disconnectSpotify,
  extendJob,
  focusJob,
  importViewHidden,
  importViewShown,
  itemKey,
  jobAction,
  loadReview,
  loadSpotifyPlaylists,
  manualIds,
  openCandidates,
  openExtend,
  openReview,
  pickManual,
  pickTrack,
  pollJobs,
  readImportFile,
  refreshSpotify,
  resetImports,
  startImport,
  startImportPolling,
} from "./imports.ts";
import { tickCountdowns } from "./import-view.ts";
import { reconnectLive, startLive } from "./live.ts";
import { installMediaSession, updateMediaSession } from "./media-session.ts";
import { registerServiceWorker } from "./pwa.ts";
import {
  bootstrap,
  compareAlbumOrder,
  getState,
  guard,
  openPlaylist,
  refreshDownloads,
  refreshHome,
  refreshLibrary,
  refreshPlaylistData,
  refreshPlaylists,
  refreshRecent,
  setState,
  subscribe,
  toast,
} from "./store.ts";
import {
  closeModal,
  noteSliderInput,
  paintVolume,
  previewSeek,
  queueInPlayOrder,
  render,
  renderDeviceTokens,
  renderNewPlaylistModal,
  renderPlaylistPicker,
  renderSignInModal,
  renderSignInPage,
  renderTokenModal,
  setSliderHeld,
  updateProgress,
} from "./ui.ts";
import type { SearchResult } from "../../server/src/types.ts";

initToken();
// a 401 for want of the server token: ask for it (an installed app cannot get ?token=)
onServerTokenRejected(() => renderTokenModal("rejected"));

// ---------------------------------------------------------------- rendering

subscribe(render);

/** Entering the Import view reads the jobs at once; leaving it lets the poll slow down. */
let shownView = getState().view;
subscribe((state, changed) => {
  if (!changed.has("view") || state.view === shownView) return;
  const was = shownView;
  shownView = state.view;
  if (document.body.dataset.auth !== "app") return;
  if (state.view === "import") importViewShown();
  else if (was === "import") importViewHidden();
});
audio.setApply((state) => applyPlayer(state));
audio.setBlockedListener((blocked) => setState({ autoplayBlocked: blocked }));
audio.setPlaybackListener(() => updateMediaSession(getState().player, audio.position()));

/**
 * The one way a server player state gets into the client — SSE frames, PUT responses and
 * the engine's own calls alike.
 *
 * Frames can arrive out of order (a heartbeat emitted just before a pause can land after
 * the pause's response), and applying the older one briefly resumed or reloaded the old
 * track. The server's `updatedAt` only ever grows for an account, so anything strictly
 * older than what we hold is dropped; an equal one is a heartbeat and is fine.
 */
function applyPlayer(state: PlayerState): void {
  const held = getState().player;
  if (held && typeof state.updatedAt === "number" && typeof held.updatedAt === "number" && state.updatedAt < held.updatedAt) {
    return;
  }
  const previousTrackId = held?.track?.id ?? null;
  setState({ player: state });
  audio.sync(state);
  updateMediaSession(state, audio.position(state));
  // The server records the play when the track changes; the "Recently played" row on
  // Home is a view of that history, so it has to follow — including when the play was
  // started somewhere else (the car, another tab) and arrived over SSE.
  const trackId = state.track?.id ?? null;
  if (trackId !== null && trackId !== previousTrackId) void guard("recent", refreshRecent);
}

/** Run a player command and apply the state it answers with. */
function command(label: string, fn: () => Promise<PlayerState>): void {
  void guard(label, async () => applyPlayer(await fn()));
}

// ---------------------------------------------------------------- live sync

let lastActiveDownloads = -1;
/** Ids of the jobs already seen finished; null until the first poll has looked. */
let finishedJobs: Set<number> | null = null;

async function pollDownloads(): Promise<void> {
  await guard("downloads", async () => {
    await refreshDownloads();
    const state = getState();
    // The server links a finished track into its playlists before it marks the job done,
    // so a job seen finishing means the library and the playlist counts have changed —
    // mid-batch, and even for a batch that began and ended between two polls.
    const finished = new Set(state.downloads.filter((job) => job.status === "done").map((job) => job.id));
    const arrived = finishedJobs !== null && [...finished].some((id) => !finishedJobs?.has(id));
    finishedJobs = finished;
    const batchEnded = state.downloadsActive === 0 && lastActiveDownloads > 0;
    lastActiveDownloads = state.downloadsActive;
    if (batchEnded) toast("Downloads finished", "ok");
    if (arrived || batchEnded) await Promise.all([refreshLibrary(), refreshHome(), refreshPlaylistData()]);
  });
  // scheduled after the poll, from what it found: a batch is followed at the fast pace at once
  setTimeout(() => void pollDownloads(), getState().downloadsActive > 0 ? 1200 : 5000);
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

/**
 * The player bar's height changes with the layout (a second row on phones, the iOS home
 * indicator inset), and the page, the queue drawer and the toasts sit above it.
 */
function trackPlayerBarHeight(): void {
  const bar = document.getElementById("playerbar");
  if (!bar) return;
  const apply = () => document.documentElement.style.setProperty("--pb-h", `${bar.offsetHeight}px`);
  apply();
  if (typeof ResizeObserver === "function") new ResizeObserver(apply).observe(bar);
  window.addEventListener("resize", apply);
}

// ---------------------------------------------------------------- account changes

/**
 * Signing in or out changes whose player, playlists and history this tab shows. The SSE
 * stream is bound on the server to the account it was opened with, so it is reopened;
 * the audio is stopped until the new account's state says what to play.
 */
let accountId: string | null | undefined;

async function switchAccount(): Promise<void> {
  audio.reset();
  const state = getState();
  const playlistId = state.view === "playlist" ? (state.currentPlaylist?.playlist.id ?? null) : null;
  setState({ player: null, recent: [], downloads: [], downloadsActive: 0, autoplayBlocked: false });
  // imports and the Spotify link are per account too
  resetImports();
  updateMediaSession(null, 0);
  reconnectLive();
  await guard("account", async () => {
    const [player] = await Promise.all([api.player(), refreshPlaylists(), refreshRecent(), refreshDownloads()]);
    applyPlayer(player);
  });
  void pollJobs();
  if (getState().view === "import") void refreshSpotify();
  // a playlist that moved with a signed-in guest is still there; one that belonged to
  // the account we just left is not
  if (playlistId !== null) {
    await openPlaylist(playlistId).catch(() => setState({ view: "home", currentPlaylist: null }));
  }
}

// ---------------------------------------------------------------- commands

/** Find a track the UI is showing, wherever it is listed. */
function findTrack(id: number): Track | undefined {
  const state = getState();
  return (
    state.library.find((t) => t.id === id) ??
    state.home.tracks.find((t) => t.id === id) ??
    state.currentPlaylist?.tracks.find((t) => t.id === id) ??
    state.recent.find((t) => t.id === id) ??
    state.player?.queue.find((q) => q.track.id === id)?.track
  );
}

const MISSING_MESSAGE = "That file is missing right now — it stays listed and plays again once it is back";
const READ_ONLY_MESSAGE = "That track belongs to the external library — it can be played here, not deleted";

/** Missing files cannot play, so they never go into a queue. */
function playableIds(tracks: Track[]): number[] {
  return tracks.filter((t) => !t.missing).map((t) => t.id);
}

/** The list the current view shows, as the queue a row click should start. */
function viewQueue(): { tracks: Track[]; context: string } {
  const state = getState();
  if (state.view === "playlist" && state.currentPlaylist) {
    return { tracks: state.currentPlaylist.tracks, context: `playlist:${state.currentPlaylist.playlist.id}` };
  }
  // Home has its own unfiltered list; the Library view plays what it shows
  if (state.view === "home") return { tracks: state.home.tracks, context: "library" };
  return { tracks: state.library, context: "library" };
}

async function playFromRow(trackId: number): Promise<void> {
  if (findTrack(trackId)?.missing) {
    toast(MISSING_MESSAGE, "error");
    return;
  }
  const { tracks, context } = viewQueue();
  const ids = playableIds(tracks);
  const index = ids.indexOf(trackId);
  if (index === -1) {
    applyPlayer(await api.play({ trackId }));
    return;
  }
  applyPlayer(await api.play({ trackIds: ids, context, startIndex: index }));
}

function searchResultFor(videoId: string): SearchResult | undefined {
  return getState().searchResults.find((r) => r.videoId === videoId);
}

async function pickPlaylistForTrack(trackIds: number[]): Promise<void> {
  renderPlaylistPicker(trackIds);
}

/** Lock screen, headphones, Bluetooth head units and CarPlay all land here. */
const mediaCommands = {
  play: () => {
    audio.prime();
    command("play", () => api.play());
  },
  pause: () => {
    // stop the sound at once — that is what the button promised — then tell the server
    audio.el.pause();
    void guard("pause", async () => applyPlayer(await api.pause())).then((done) => {
      if (done === null) audio.sync(getState().player);
    });
  },
  stop: () => mediaCommands.pause(),
  next: () => command("next", () => api.next()),
  previous: () => command("previous", () => api.previous()),
  seekTo: (positionMs: number) => {
    const player = getState().player;
    if (!player?.track) return;
    const target = Math.round(Math.max(0, Math.min(positionMs, player.durationMs || positionMs)));
    audio.seekLocal(target);
    command("seek", () => api.seek(target));
  },
  seekBy: (deltaMs: number) => {
    const player = getState().player;
    if (!player?.track) return;
    mediaCommands.seekTo(audio.position(player) + deltaMs);
  },
};
installMediaSession(mediaCommands);

// ---------------------------------------------------------------- events

/** Toast prefixes: the wire action name reads badly in an error message. */
const ACTION_LABELS: Record<string, string> = {
  "queue-next": "Play next",
  "queue-add": "Add to queue",
  "delete-track": "Delete",
};

/** Actions that mean "make sound": they bless the audio element inside the user's gesture. */
const PLAYBACK_ACTIONS = new Set([
  "play-track",
  "play-from-row",
  "play-artist",
  "play-all",
  "shuffle-play",
  "toggle",
  "next",
  "previous",
  "jump-queue",
]);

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
  // iOS needs play() inside the gesture once; the server's answer arrives after it
  if (PLAYBACK_ACTIONS.has(action)) audio.prime();

  switch (action) {
    case "set-view":
      setState({ view: (target.dataset.view ?? "home") as never });
      void guard("library", async () => {
        if (target.dataset.view === "library") await refreshLibrary();
        if (target.dataset.view === "home") await refreshHome();
        // another tab or the car may have changed a playlist since the last look
        if (target.dataset.view === "playlists") await refreshPlaylists();
        if (target.dataset.view === "downloads") await refreshDownloads();
      });
      break;

    case "open-playlist":
      stopAnd(() => openPlaylist(id as number));
      break;

    case "play-track":
      stopAnd(async () => {
        if (findTrack(id as number)?.missing) {
          toast(MISSING_MESSAGE, "error");
          return;
        }
        applyPlayer(await api.play({ trackId: id as number }));
      });
      break;

    case "play-from-row":
      stopAnd(() => playFromRow(id as number));
      break;

    case "play-artist": {
      const artist = target.dataset.artist ?? "";
      stopAnd(async () => {
        // from Home's unfiltered list, or the server when the artist is beyond it
        let tracks = getState().home.tracks.filter((t) => t.artist === artist);
        if (tracks.length === 0) tracks = (await api.tracks({ q: artist, limit: 1000 })).tracks.filter((t) => t.artist === artist);
        const ids = playableIds(tracks);
        if (ids.length === 0) return;
        applyPlayer(await api.play({ trackIds: ids, context: `artist:${artist}` }));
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
          ids = playableIds(data.tracks);
          context = `playlist:${id}`;
        } else {
          // Home's "Play all" is the whole library; the Library view's is what it shows
          const state = getState();
          ids = playableIds(state.view === "home" ? state.home.tracks : state.library);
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
        if (findTrack(id as number)?.readOnly) {
          toast(READ_ONLY_MESSAGE, "error");
          return;
        }
        if (!window.confirm("Delete this track from the library and remove the audio file?")) return;
        try {
          await api.deleteTrack(id as number, true);
        } catch (err) {
          if (err instanceof ApiError && (err.code === "read_only" || err.status === 409)) {
            toast(READ_ONLY_MESSAGE, "error");
            await refreshLibrary();
            return;
          }
          throw err;
        }
        await refreshLibrary();
        await refreshHome();
        // the server also drops the track from every playlist and from the play history
        await Promise.all([refreshPlaylistData(), refreshRecent()]);
        toast("Track deleted", "ok");
      });
      break;

    case "remove-from-playlist":
      stopAnd(async () => {
        await api.removeFromPlaylist(Number(target.dataset.playlist), id as number);
        await refreshPlaylistData();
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
        await refreshHome();
      });
      break;

    case "toggle":
      stopAnd(async () => applyPlayer(await api.toggle()));
      break;
    case "listen-here":
      // the server is already playing; this only lets THIS device join in (no toggle)
      event.preventDefault();
      audio.listenHere();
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
        if (!player) return;
        // data-index is QueueItem.index (not the array position, which can differ), and
        // "from here on" means in PLAY order — the shuffle order when shuffle is on
        const { current, upcoming, played } = queueInPlayOrder(player);
        const ordered = [...played, ...(current ? [current] : []), ...upcoming];
        const from = ordered.findIndex((item) => item.index === index);
        if (from === -1) return;
        if (ordered[from]?.track.missing) {
          toast(MISSING_MESSAGE, "error");
          return;
        }
        // rebuild the queue from this point so the skipped tracks are not replayed
        const rest = ordered.slice(from).filter((item) => !item.track.missing).map((item) => item.track.id);
        applyPlayer(await api.play({ trackIds: rest, context: player.context ?? null }));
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
        await refreshPlaylistData();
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

    // ------------------------------------------------------------ imports (imports.ts)
    case "import-start-url":
      stopAnd(async () => {
        const field = document.getElementById("import-url") as HTMLInputElement | null;
        if (field) setState({ importUrl: field.value });
        await startImport({ kind: "url" });
      });
      break;

    case "import-start-text":
      stopAnd(async () => {
        const text = document.getElementById("import-text") as HTMLTextAreaElement | null;
        const name = document.getElementById("import-name") as HTMLInputElement | null;
        setState({ ...(text ? { importText: text.value } : {}), ...(name ? { importName: name.value } : {}) });
        await startImport({ kind: "text" });
      });
      break;

    case "import-clear-file":
      stopAnd(() => setState({ importFile: null }));
      break;

    case "import-liked":
      stopAnd(() => startImport({ kind: "liked" }));
      break;

    case "import-spotify-playlist":
      stopAnd(() => startImport({ kind: "playlist", url: target.dataset.url ?? "", key: target.dataset.key ?? "pl" }));
      break;

    case "import-job": {
      const op = target.dataset.op as "pause" | "resume" | "cancel" | "remove";
      stopAnd(() => jobAction(id as number, op));
      break;
    }

    case "import-focus":
      stopAnd(() => focusJob(id as number));
      break;

    case "import-review":
    case "import-review-tab": {
      const tab = target.dataset.tab === "failed" ? "failed" : "review";
      stopAnd(() => openReview(id as number, tab, action === "import-review"));
      break;
    }

    case "import-review-close":
      stopAnd(() => closeReview());
      break;

    case "import-review-page":
      stopAnd(() => loadReview(Number(target.dataset.offset) || 0));
      break;

    case "import-pick":
      stopAnd(() => pickTrack(id as number, Number(target.dataset.position), { videoId: target.dataset.video ?? "" }));
      break;

    case "import-pick-manual": {
      const position = Number(target.dataset.position);
      const field = document.getElementById(`ij-manual-${id}-${position}`) as HTMLInputElement | null;
      stopAnd(() => pickManual(id as number, position, field?.value));
      break;
    }

    case "import-skip":
      stopAnd(() => pickTrack(id as number, Number(target.dataset.position), { skip: true }));
      break;

    case "import-extend-open":
      stopAnd(() => openExtend(id as number));
      break;

    case "import-extend-close":
      stopAnd(() => closeExtend());
      break;

    case "import-extend-clear-file": {
      const form = getState().importExtend;
      stopAnd(() => {
        if (form) setState({ importExtend: { ...form, file: null } });
      });
      break;
    }

    case "import-extend":
      stopAnd(async () => {
        const field = document.getElementById(`ij-extend-text-${id}`) as HTMLTextAreaElement | null;
        if (field) setState({ importExtendText: field.value });
        await extendJob(id as number);
      });
      break;

    case "spotify-connect":
      event.preventDefault();
      connectSpotify();
      break;

    case "spotify-disconnect":
      stopAnd(() => disconnectSpotify());
      break;

    case "spotify-refresh":
      stopAnd(() => refreshSpotify(true));
      break;

    case "spotify-more":
      stopAnd(() => loadSpotifyPlaylists(getState().spotifyPlaylists?.items.length ?? 0));
      break;

    case "pick-playlist":
      stopAnd(async () => {
        const tracks = (target.dataset.tracks ?? "").split(",").map(Number).filter(Number.isFinite);
        const playlistId = Number(target.dataset.id);
        const { added, skipped } = await api.addToPlaylist(playlistId, tracks);
        closeModal();
        // the playlist may be the one on screen (the player bar's "+" works from there)
        await refreshPlaylistData();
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

    case "save-token": {
      event.preventDefault();
      const value = (document.getElementById("token-input") as HTMLInputElement | null)?.value ?? "";
      if (!value.trim()) {
        toast("Paste the server token first", "error");
        break;
      }
      // stored where ?token= stores it; the reload retries everything with it
      setToken(value);
      window.location.reload();
      break;
    }

    case "clear-token":
      setToken("");
      window.location.reload();
      break;

    case "token-prompt":
      renderTokenModal("settings");
      break;

    // ------------------------------------------------------------ account
    // On the sign-in page these switch the page between its two forms; in the app they open
    // the account dialog.
    case "sign-in-prompt":
      if (onSignInPage()) renderSignInPage("signin", gateNeedsToken);
      else renderSignInModal("signin");
      break;

    case "sign-up-prompt": {
      // only offered when the server takes sign-ups; otherwise this is just sign-in
      const mode = accountConfig().signUpEnabled ? "signup" : "signin";
      if (onSignInPage()) renderSignInPage(mode, gateNeedsToken);
      else renderSignInModal(mode);
      break;
    }

    case "sign-in-google":
      // the button only exists once Google is configured; nothing to do otherwise
      if (!accountConfig().googleEnabled) break;
      void guard("Google sign-in", async () => {
        await signInWithGoogle();
      });
      break;

    case "sign-in-email": {
      if (authBusy) break; // Enter and a click, or an impatient second tap
      const email = (document.getElementById("account-email") as HTMLInputElement | null)?.value.trim() ?? "";
      const password = (document.getElementById("account-password") as HTMLInputElement | null)?.value ?? "";
      if (!email || !password) {
        toast("Enter your email and password", "error");
        break;
      }
      const fromPage = onSignInPage();
      authBusy = true;
      void guard("sign-in", async () => {
        await signInWithEmail(email, password);
        closeModal();
        toast(fromPage ? "Signed in" : "Signed in — your playlists and history moved with the account", "ok");
      }).finally(() => (authBusy = false));
      break;
    }

    case "sign-up-email": {
      if (authBusy) break;
      if (!accountConfig().signUpEnabled) {
        toast("This server does not take sign-ups. Ask the owner for an account.", "error");
        break;
      }
      const name = (document.getElementById("account-name") as HTMLInputElement | null)?.value.trim() || "Listener";
      const email = (document.getElementById("account-email") as HTMLInputElement | null)?.value.trim() ?? "";
      const password = (document.getElementById("account-password") as HTMLInputElement | null)?.value ?? "";
      if (!email || password.length < 8) {
        toast("Enter an email and a password of at least 8 characters", "error");
        break;
      }
      const fromPage = onSignInPage();
      authBusy = true;
      void guard("sign-up", async () => {
        await signUpWithEmail(name, email, password);
        closeModal();
        toast(fromPage ? "Account created — welcome" : "Account created — your playlists came with it", "ok");
      }).finally(() => (authBusy = false));
      break;
    }

    case "sign-out":
      closeModal();
      void guard("sign-out", async () => {
        if (accountConfig().requireLogin) {
          // back to the sign-in page: the music stops now, not after the round trip
          audio.reset();
          signOutNotice = "Signed out";
          await signOut();
          await returnToSignIn();
          return;
        }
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
    const librarySort = (target as HTMLSelectElement).value as ReturnType<typeof getState>["librarySort"];
    // the album view draws a heading wherever the album changes, so re-order the rows
    // already on screen now — otherwise it flashes headings over the previous sort's
    // order until refreshLibrary() answers
    const library = librarySort === "album" ? [...getState().library].sort(compareAlbumOrder) : getState().library;
    setState({ librarySort, library });
    void guard("sort", refreshLibrary);
    return;
  }

  // a chosen CSV / JSON export is read at once: a redraw cannot refill a file input
  if (target.id === "import-file") {
    const input = target as HTMLInputElement;
    void readImportFile(input).then((file) => {
      if (file) setState({ importFile: file });
      input.value = "";
    });
    return;
  }
  if (target.classList.contains("ij-extend-file")) {
    const input = target as HTMLInputElement;
    void readImportFile(input).then((file) => {
      const form = getState().importExtend;
      if (file && form) setState({ importExtend: { ...form, file } });
      input.value = "";
    });
  }
});

// a review item's extra candidates stay open across redraws ("toggle" does not bubble)
document.addEventListener(
  "toggle",
  (event) => {
    const details = event.target as HTMLElement;
    if (!(details instanceof HTMLDetailsElement) || !details.classList.contains("ij-more")) return;
    const key = details.dataset.key ?? "";
    if (details.open) openCandidates.add(key);
    else openCandidates.delete(key);
  },
  true,
);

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
  if (target.id === "import-text") {
    // kept in state (no re-render depends on it), so nothing that redraws the view wipes it
    setState({ importText: (target as HTMLTextAreaElement).value });
  }
  if (target.id === "import-name") setState({ importName: (target as HTMLInputElement).value });
  if (target.id.startsWith("ij-extend-text-")) setState({ importExtendText: (target as HTMLTextAreaElement).value });
  if (target.classList.contains("ij-manual-input")) {
    manualIds.set(itemKey(Number(target.dataset.job), Number(target.dataset.position)), (target as HTMLInputElement).value);
  }
  if (target.id === "seek") {
    const player = getState().player;
    if (!player) return;
    noteSliderInput("seek");
    const ratio = Number((target as HTMLInputElement).value) / 1000;
    previewSeek(ratio * player.durationMs, player.durationMs);
  }
  if (target.id === "volume") {
    noteSliderInput("volume");
    const percent = Number((target as HTMLInputElement).value);
    paintVolume(percent);
    audio.setVolume(percent / 100);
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

// ---------------------------------------------------------------- sliders

/**
 * A held thumb is the user's: the progress loop and incoming state leave it alone until
 * it is released. Released by pointer, the slider gives focus back so space and the arrow
 * keys go to the player shortcuts again instead of nudging the slider.
 */
const pointerSliders = new Set<string>();
document.addEventListener("pointerdown", (event) => {
  const target = event.target as HTMLElement;
  if (target.id !== "seek" && target.id !== "volume") return;
  pointerSliders.add(target.id);
  setSliderHeld(target.id, true);
});
const releaseSliders = () => {
  for (const id of pointerSliders) setSliderHeld(id as "seek" | "volume", false);
};
document.addEventListener("pointerup", releaseSliders);
document.addEventListener("pointercancel", releaseSliders);

function seekTo(positionMs: number): void {
  const player = getState().player;
  if (!player?.track) return;
  const target = Math.round(Math.max(0, Math.min(positionMs, player.durationMs || positionMs)));
  // move the local element at once; the server's answer then confirms it
  audio.seekLocal(target);
  updateProgress(target, player.durationMs);
  command("seek", () => api.seek(target));
}

// seek release (change fires on mouseup / keyboard commit)
document.addEventListener("change", (event) => {
  const target = event.target as HTMLElement;
  if (target.id !== "seek" && target.id !== "volume") return;
  const byPointer = pointerSliders.delete(target.id);
  setSliderHeld(target.id as "seek" | "volume", false);
  if (byPointer) (target as HTMLInputElement).blur();
  if (target.id !== "seek") return;
  const player = getState().player;
  if (!player) return;
  const ratio = Number((target as HTMLInputElement).value) / 1000;
  seekTo(ratio * player.durationMs);
});

// ---------------------------------------------------------------- keyboard

document.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement;

  // Escape first: it has to close a dialog even while one of its fields has focus
  if (event.key === "Escape") {
    closeModal();
    if (getState().queueOpen) setState({ queueOpen: false });
    if (getState().searchSuggestions.length > 0) setState({ searchSuggestions: [] });
    return;
  }
  // the player's shortcuts exist only once the app is up — never on the sign-in page
  if (document.body.dataset.auth !== "app") return;
  // Ctrl+S, Ctrl+R, Alt+← … belong to the browser and the OS, not to the player
  if (event.ctrlKey || event.metaKey || event.altKey) return;

  const isRange = target instanceof HTMLInputElement && target.type === "range";
  const typing = (!isRange && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) || target.isContentEditable;
  if (typing) {
    if (event.key === "Enter" && target.id === "search-input") {
      event.preventDefault();
      setState({ searchSuggestions: [] });
      void runSearch((target as HTMLInputElement).value);
    }
    // Enter in a one-line import field does what its button does
    if (event.key === "Enter" && !event.isComposing) {
      const button =
        target.id === "import-url"
          ? document.querySelector('[data-action="import-start-url"]')
          : target.id === "import-name"
            ? document.querySelector('[data-action="import-start-text"]')
            : target.classList.contains("ij-manual-input")
              ? target.parentElement?.querySelector('[data-action="import-pick-manual"]')
              : null;
      if (button instanceof HTMLButtonElement) {
        event.preventDefault();
        if (!button.disabled) button.click();
      }
    }
    return;
  }

  if (isRange && event.key.startsWith("Arrow")) {
    // a focused slider keeps its arrows: the volume moves natively, the seek bar jumps
    // 5 s from where playback really is (its native step was 0.1 % from a stale value)
    if (target.id === "seek") {
      event.preventDefault();
      const player = getState().player;
      if (!player?.track) return;
      const forward = event.key === "ArrowRight" || event.key === "ArrowUp";
      seekTo(audio.position(player) + (forward ? 5000 : -5000));
    }
    return;
  }

  switch (event.key) {
    case " ":
      event.preventDefault();
      audio.prime();
      command("toggle", () => api.toggle());
      break;
    case "ArrowRight":
      event.preventDefault();
      audio.prime();
      command("next", () => api.next());
      break;
    case "ArrowLeft":
      event.preventDefault();
      audio.prime();
      command("previous", () => api.previous());
      break;
    case "ArrowUp":
      event.preventDefault();
      command("volume", () => api.volume(Math.min(1, (getState().player?.volume ?? 0.8) + 0.05)));
      break;
    case "ArrowDown":
      event.preventDefault();
      command("volume", () => api.volume(Math.max(0, (getState().player?.volume ?? 0.8) - 0.05)));
      break;
    case "m":
      command("mute", () => api.setMuted(!(getState().player?.muted ?? false)));
      break;
    case "s":
      command("shuffle", () => api.shuffle(!(getState().player?.shuffle ?? false)));
      break;
    case "r": {
      const current = getState().player?.repeat ?? "off";
      command("repeat", () => api.repeat(current === "off" ? "all" : current === "all" ? "one" : "off"));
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
  }
});

// ---------------------------------------------------------------- drag reorder

let dragTrackId: number | null = null;

/**
 * Where a drop at this pointer position lands, as "insert before this index" of the
 * current order. On a row it is that row's upper or lower half; in the gaps between and
 * after the rows it is the first row whose middle is below the pointer.
 */
function dropIndex(list: HTMLElement, row: HTMLElement | null, clientY: number, ids: number[]): number {
  if (row) {
    const rect = row.getBoundingClientRect();
    const after = clientY > rect.top + rect.height / 2;
    return ids.indexOf(Number(row.dataset.trackId)) + (after ? 1 : 0);
  }
  const rows = [...list.querySelectorAll<HTMLElement>("[data-track-id]")];
  const below = rows.find((r) => {
    const rect = r.getBoundingClientRect();
    return clientY < rect.top + rect.height / 2;
  });
  return below ? ids.indexOf(Number(below.dataset.trackId)) : ids.length;
}

function clearDropMarks(): void {
  document.querySelectorAll(".drop-target, .drop-after").forEach((el) => el.classList.remove("drop-target", "drop-after"));
}

document.addEventListener("dragstart", (event) => {
  const row = (event.target as HTMLElement).closest("[data-track-id]") as HTMLElement | null;
  if (!row) return;
  dragTrackId = Number(row.dataset.trackId);
  row.classList.add("dragging");
  event.dataTransfer?.setData("text/plain", String(dragTrackId));
});

document.addEventListener("dragend", (event) => {
  (event.target as HTMLElement).closest("[data-track-id]")?.classList.remove("dragging");
  clearDropMarks();
  dragTrackId = null;
});

document.addEventListener("dragover", (event) => {
  const list = (event.target as HTMLElement).closest("[data-playlist-id]");
  if (!list || dragTrackId === null) return;
  event.preventDefault();
  const row = (event.target as HTMLElement).closest("[data-track-id]") as HTMLElement | null;
  clearDropMarks();
  if (!row || Number(row.dataset.trackId) === dragTrackId) return;
  const rect = row.getBoundingClientRect();
  row.classList.add(event.clientY > rect.top + rect.height / 2 ? "drop-after" : "drop-target");
});

document.addEventListener("drop", (event) => {
  const list = (event.target as HTMLElement).closest("[data-playlist-id]") as HTMLElement | null;
  if (!list || dragTrackId === null) return;
  event.preventDefault();
  const dragged = dragTrackId;
  dragTrackId = null;
  clearDropMarks();
  const playlistId = Number(list.dataset.playlistId);
  const row = (event.target as HTMLElement).closest("[data-track-id]") as HTMLElement | null;
  // dropped back onto itself: nothing moves (this used to send the row to the top)
  if (row && Number(row.dataset.trackId) === dragged) return;

  const ids = (getState().currentPlaylist?.tracks ?? []).map((t) => t.id);
  const from = ids.indexOf(dragged);
  if (from === -1) return;
  const to = dropIndex(list, row, event.clientY, ids);
  if (to < 0) return;
  const reordered = ids.filter((trackId) => trackId !== dragged);
  reordered.splice(to > from ? to - 1 : to, 0, dragged);
  if (reordered.every((trackId, i) => trackId === ids[i])) return;

  void guard("reorder", async () => {
    await api.reorderPlaylist(playlistId, reordered);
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
  } else if (state.health?.authRequired && !token()) {
    // An app opened from the home screen starts at "/" with no ?token= to read, so the
    // token can also be pasted here.
    host.className = "banner error";
    host.innerHTML = `
      <span>This server requires a token. Open it once as <code>${window.location.origin}/?token=…</code>, or</span>
      <button class="btn small primary" data-action="token-prompt">Enter the token</button>`;
  } else {
    host.className = "banner hidden";
    host.textContent = "";
  }
}

// ---------------------------------------------------------------- sign-in page

/** Whether the server wants its MOUSA_TOKEN: the sign-in page then offers "Server token…". */
let gateNeedsToken = false;
/** A sign-in or sign-up is in flight (so Enter plus a click does not send two). */
let authBusy = false;
/** Said on the sign-in page after the reload that follows signing out. */
let signOutNotice: string | null = null;
let leavingForSignIn = false;
const NOTICE_KEY = "mousa.signInNotice";

function onSignInPage(): boolean {
  return document.body.dataset.auth === "gate";
}

/**
 * Sign-in is required and nobody is signed in: show the sign-in page in place of the app and
 * wait for a real account. Until then nothing else is drawn, requested or played — no
 * library, no player, no live stream, no guest session.
 *
 * Behind MOUSA_TOKEN the token comes first: the page asks for it (an installed app has no
 * ?token= to learn it from), saving it reloads, and then the sign-in follows.
 */
async function signInGate(): Promise<void> {
  document.body.dataset.auth = "gate";
  const health = await api.health().catch(() => null); // public, like /api/me
  gateNeedsToken = !!health?.authRequired;
  renderSignInPage("signin", gateNeedsToken);
  if (gateNeedsToken && !accountConfig().tokenAccepted) renderTokenModal("rejected");
  await new Promise<void>((resolve) => {
    const stop = onAccountChange(() => {
      if (!isSignedIn()) return;
      stop();
      resolve();
    });
  });
  closeModal();
  const page = document.getElementById("gate");
  if (page) page.innerHTML = "";
}

/**
 * Leave the app for the sign-in page — after signing out, or when the server says the session
 * is gone (signed out in another tab, expired). The music stops and the page reloads, so
 * nothing of the account that was signed in (its queue, playlists, the live stream, the
 * download poll) survives in this tab; the reload boots straight into the sign-in page.
 */
async function returnToSignIn(): Promise<void> {
  if (leavingForSignIn) return;
  leavingForSignIn = true;
  // a 401 can race a sign-in made in another tab: only leave if we really are signed out
  const still = await refreshAccount().catch(() => null);
  if (still && !still.isAnonymous) {
    leavingForSignIn = false;
    return;
  }
  audio.reset();
  updateMediaSession(null, 0);
  try {
    sessionStorage.setItem(NOTICE_KEY, signOutNotice ?? "You were signed out — sign in again");
  } catch {
    /* storage blocked: the page just says nothing */
  }
  window.location.reload();
}

function takeSignInNotice(): string | null {
  try {
    const notice = sessionStorage.getItem(NOTICE_KEY);
    sessionStorage.removeItem(NOTICE_KEY);
    return notice;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- start

void (async () => {
  registerServiceWorker();

  // A failed OAuth round trip comes back as ?error=… — surface it and clean the URL.
  const authError = consumeAuthError();
  if (authError) toast(authError, "error");
  // back from Spotify's consent page (?spotify=connected / ?spotify_error=…): read and strip now
  const spotifyReturn = consumeSpotifyReturn();
  if (spotifyReturn) toast(spotifyReturn.text, spotifyReturn.kind);
  const notice = takeSignInNotice();
  if (notice) toast(notice, "info");

  // Who are we, and does the server let anyone in without an account? (/api/me is public.)
  // If it cannot even say, the sign-in page is the safe answer: nothing works signed out.
  const known = await refreshAccount().then(
    () => true,
    () => false,
  );
  if (!known || accountConfig().requireLogin) {
    if (!isSignedIn()) await signInGate();
  } else {
    // MOUSA_REQUIRE_LOGIN=0: take an account before loading anything. Playlists, queue and
    // history are per-account, so the guest session has to exist first or the first fetch
    // lands in the shared bucket.
    await ensureAnonymousSession();
  }

  // ---- signed in (or a guest server): the app itself
  document.body.dataset.auth = "app";
  trackPlayerBarHeight();
  // the session ended elsewhere (signed out in another tab, expired): back to sign-in
  if (accountConfig().requireLogin) onSignInRequired(() => void returnToSignIn());

  // When an account appears or changes, the server-side data changes with it.
  onAccountChange(() => {
    // signed out with sign-in required: the sign-in page, never a guest
    if (accountConfig().requireLogin && !isSignedIn()) {
      void returnToSignIn();
      return;
    }
    render(getState());
    const id = currentAccount()?.id ?? null;
    if (accountId === undefined || id === accountId) return;
    accountId = id;
    void switchAccount();
  });

  const player = await bootstrap();
  accountId = currentAccount()?.id ?? null;
  if (player) applyPlayer(player);
  showConfigHint();
  startLive(applyPlayer);
  startProgressLoop();
  void pollDownloads();
  startImportPolling();
  // a few times a second, so a whole-second countdown never shows a second late
  window.setInterval(tickCountdowns, 250);
  if (spotifyReturn) {
    // the Import view is where the connection shows (and where it failed)
    setState({ view: "import" });
    void refreshSpotify();
  }
  render(getState());
})();
