/**
 * Client bootstrap: wiring, keyboard shortcuts, live sync.
 *
 * Every command goes to the server (PUT /api/player/*), so the browser, other tabs and the
 * car all observe the same truth. On the device that plays, the ones that make (or stop)
 * sound — a list started, next, previous, play, pause — also act at once, inside the press
 * (startPlayback, stepTrack, mediaCommands): the server's answer then confirms what is
 * already heard instead of being waited for. With the server out of reach the same commands
 * drive the local transport (local-player.ts), which hands playback back to the server when
 * it answers again.
 */
import {
  api,
  ApiError,
  initToken,
  isNetworkError,
  onServerTokenRejected,
  onSignInRequired,
  setToken,
  token,
  type ClockFrame,
  type PlayerState,
  type Track,
} from "./api.ts";
import {
  accountConfig,
  accountHandle,
  consumeAuthError,
  currentAccount,
  ensureAnonymousSession,
  forgetCachedAccount,
  isSignedIn,
  onAccountChange,
  refreshAccount,
  refreshAccountOrCached,
  rememberPassword,
  signInWithEmail,
  signInWithGoogle,
  signOut,
  signUpWithEmail,
  type Account,
} from "./account.ts";
import { audio, isPlayable, type StateOrigin } from "./audio.ts";
import { buildLocalQueue, isLocalSession, localStep, shuffleStart, withCurrentItem } from "./audio-policy.ts";
import { abandonLocalMode, localPlayer, localPlayerSettled, noteApplied, playsLocally, startLocalPlayer } from "./local-player.ts";
import { handheld, isThisDevice, renameDevice, thisDevice } from "./device.ts";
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
import { discoverTrack, enterDiscover, handleDiscoverAction, initDiscover, loadDiscover } from "./discover.ts";
import { handleRewindAction, initRewind, loadRewind } from "./rewind.ts";
import { isReachable, onReachabilityChange, probeNow, startConnectivity } from "./connectivity.ts";
import { reconnectLive, startLive, wakeLive } from "./live.ts";
import { localDb } from "./local-db.ts";
import { installMediaSession, updateMediaSession } from "./media-session.ts";
import {
  canStoreDownloads,
  cancelDownloads,
  downloadTracks,
  isCached,
  isQueued,
  listDownloadState,
  manifestPlaylist,
  prepareAround,
  removeDownload,
  removeDownloads,
  requestSync,
  startOffline,
  warmTracks,
} from "./offline.ts";
import { prefetchFor } from "./prefetch.ts";
import { startPlaybackLog } from "./playback-log.ts";
import { installPreview, togglePreview } from "./preview.ts";
import { registerServiceWorker } from "./pwa.ts";
import { installMobile, onTrackSwipe } from "./mobile.ts";
import { installMenus } from "./menu.ts";
import { chooseCover, resetCover } from "./covers.ts";
import { installRowDrag } from "./row-drag.ts";
import { applyStoredTheme, flushTheme, forgetTheme, loadTheme } from "./theme.ts";
import { handleThemeAction, handleThemeChange, handleThemeInput } from "./theme-view.ts";
import { friendsChanged, handleFriendsAction, handleFriendsInput, loadFriends, watchFriendsAccount } from "./friends.ts";
import { catchUpGifts, giftsEvent, handleGiftsAction, installGifts, loadGifts } from "./gifts.ts";
import { installGiftAudio } from "./gift-audio.ts";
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
  refreshTaste,
  rememberPlayer,
  searchLibrary,
  setPlaylistSort,
  setSnapshotAccount,
  setState,
  shownPlaylistTracks,
  subscribe,
  toast,
} from "./store.ts";
import { defaultDesc, isTrackSortKey } from "../../server/src/track-sort.ts";
import {
  closeModal,
  fmtBytes,
  holdQueue,
  icon,
  invalidateView,
  noteSliderInput,
  paintVolume,
  previewSeek,
  queueInPlayOrder,
  render,
  renderDeviceTokens,
  renderDevicesModal,
  renderNewPlaylistModal,
  renderPlaylistPicker,
  renderSignInModal,
  renderSleepModal,
  renderSignInPage,
  renderTokenModal,
  setSliderHeld,
  updateProgress,
} from "./ui.ts";
import { offerTips, showTips, tipsOpen } from "./tips.ts";
import { installDialogFocus, keyboardFocus } from "./a11y.ts";
import { removedFromQueue, restoreToPlaylist, restoreToQueue } from "./undo.ts";
import type { SearchResult } from "../../server/src/types.ts";

initToken();
// the look this device showed last, before anything draws (the account's own follows: loadTheme)
applyStoredTheme();
// a 401 for want of the server token: ask for it (an installed app cannot get ?token=)
onServerTokenRejected(() => renderTokenModal("rejected"));

// ---------------------------------------------------------------- rendering

subscribe(render);
// the phone layout: tab bar, top bar, Now Playing sheet, long presses
installMobile();
installDialogFocus();
// right-click (and "⋯") menus on songs, playlists and search results; action sheets on a phone
installMenus();
// a search result listened to before downloading it: the player pauses for it, and playing again stops it
installPreview({ playerElement: audio.el, pausePlayer: () => mediaCommands.pause() });
// a song gift's clip (the reveal, the composer's range picker) plays apart from the player in the same way
installGiftAudio({ playerElement: audio.el, pausePlayer: () => mediaCommands.pause() });
// a swipe across the playing song: the next / previous buttons' path, inside the touch (iOS);
// back is always the previous song, never a restart — that song is what slid into view
onTrackSwipe((step) => {
  audio.prime();
  stepTrack(step, { skip: true });
});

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
audio.setApply((state, origin) => applyPlayer(state, origin));
audio.setBlockedListener((blocked) => setState({ autoplayBlocked: blocked }));
audio.setWaitingListener((waiting) => setState({ waitingForServer: waiting }));
audio.setPlaybackListener(() => {
  updateMediaSession(getState().player, audio.position());
  // started in the background (the lock screen's play): it has to hear "pause" from elsewhere
  if (!audio.el.paused) wakeLive();
});
startLocalPlayer((state, origin) => applyPlayer(state, origin));

/** The track of the last server state applied; undefined until there was one. */
let serverTrackId: number | null | undefined;

/**
 * The one way a player state gets into the client — SSE frames, PUT responses, the engine's
 * own moves and the local (offline) transport alike. `origin` says whose it is: a "local"
 * state is built on this device (same updatedAt as the one held) and is never second-guessed.
 *
 * Frames can arrive out of order (a heartbeat emitted just before a pause can land after
 * the pause's response), and applying the older one briefly resumed or reloaded the old
 * track. The server's `updatedAt` only ever grows for an account, so anything strictly
 * older than what we hold is dropped; an equal one is a heartbeat and is fine. A server
 * frame that still shows the track the engine has just moved on from is dropped too
 * (audio.isStale), and in local mode the device drives until local-player.ts has handed
 * playback back, so server frames wait.
 */
function applyPlayer(state: PlayerState, origin: StateOrigin = "server"): void {
  if (origin === "server" && getState().localMode) return;
  const held = getState().player;
  if (held && typeof state.updatedAt === "number" && typeof held.updatedAt === "number" && state.updatedAt < held.updatedAt) {
    return;
  }
  if (origin === "server") {
    // the answer to a list started here, with next pressed since: its queue, on the song now on
    const moved = audio.rebase(state);
    if (moved) {
      applyPlayer(moved, "local");
      return;
    }
    if (audio.isStale(state)) return;
  }
  setState(state.devices ? { player: state, devices: state.devices } : { player: state });
  // the engine first: a new track's source is swapped before anything else here costs time
  // (the snapshot below copies the whole queue, which takes a phone a while for a long one)
  audio.sync(state);
  noteApplied(origin);
  // the engine moved on by itself meanwhile (this track is not on the device) and applied that
  if (getState().player !== state) return;
  rememberPlayer(state);
  prepareAround(state);
  // the next song, into memory while this one plays here: the change of song needs no network
  prefetchFor(state, audio.isActiveHere(state), audio.isStarting);
  updateMediaSession(state, audio.position(state));
  if (origin !== "server") return;
  // The server records the play when the track changes; the "Recently played" row on
  // Home is a view of that history, so it has to follow — including when the play was
  // started somewhere else (the car, another tab) and arrived over SSE. Compared with the
  // server's previous track: a track this device started by itself is recorded only once
  // the server hears of it.
  const trackId = state.track?.id ?? null;
  const previousTrackId = serverTrackId === undefined ? (held?.track?.id ?? null) : serverTrackId;
  serverTrackId = trackId;
  if (trackId !== null && trackId !== previousTrackId && isReachable()) void guard("recent", refreshRecent);
}

/** How a player call goes about it (playerCall). */
interface CallOptions {
  /** a command that means the same the second time (play, pause): sent again when its answer got lost */
  idempotent?: boolean;
  /**
   * The request, already on its way: sent inside the tap, before this device acted on it
   * (audio.playNow / resumeHere / pauseHere), so the command and the music start together.
   */
  sent?: Promise<PlayerState>;
  /**
   * This device acted on the command already, and it failed: refused by the server (`lost`
   * false), or lost on the way with the server reachable (`lost` true). Undo what is needed —
   * the server's state is then fetched and followed, unless this answers "handled".
   */
  onFailed?: (lost: boolean) => "handled" | void;
  /** Whether a later press has replaced this one: then its failure is nobody's concern. */
  replaced?: () => boolean;
}

/**
 * A player call: to the server, applying its answer — or, while this device plays on its own
 * (local-player.ts), the local version. A call the network fails on the way (the server just
 * went out of reach) still happens, locally. True when the server's answer was applied.
 *
 * "The network failed" is checked before anything happens here: the server may well have
 * carried the command out and only the answer got lost (a phone's link, iOS waking up). Done
 * locally as well, a remote control's play started the music on the phone too — next to the
 * device the server had just resumed. So the local version runs only once a probe says the
 * server really is out of reach; otherwise the server's state is fetched and followed.
 */
async function playerCall(
  server: () => Promise<PlayerState>,
  offline: () => void,
  { idempotent = false, sent, onFailed, replaced }: CallOptions = {},
): Promise<boolean> {
  if (!sent && playsLocally() && !(await backOnline())) {
    offline();
    return false;
  }
  try {
    applyPlayer(await (sent ?? server()));
    return true;
  } catch (err) {
    if (replaced?.()) return false;
    if (!isNetworkError(err)) {
      if (onFailed) {
        onFailed(false);
        void catchUpPlayer();
      }
      throw err;
    }
    const reachable = await probeNow();
    if (replaced?.()) return false;
    if (!reachable && playsLocally()) {
      offline();
      return false;
    }
    // reachable after all: a command that means the same the second time (play, pause) is
    // simply sent again; for the others, whether it got there, the server's state says
    if (idempotent) {
      try {
        applyPlayer(await server());
        return true;
      } catch (again) {
        if (!isNetworkError(again)) {
          if (onFailed) {
            onFailed(false);
            void catchUpPlayer();
          }
          throw again;
        }
      }
    }
    if (onFailed?.(true) === "handled") return false;
    await catchUpPlayer();
    return false;
  }
}

/**
 * In local mode, before a command plays here: is the server answering again? Only asked when
 * another device was the one playing as far as this one knows — a remote control playing by
 * itself next to it is exactly what must not happen on a stale "offline" — and then the
 * hand-back (local-player.ts) is waited for, so the command goes to the server after it.
 */
async function backOnline(): Promise<boolean> {
  const player = getState().player;
  if (!player?.activeDevice || isThisDevice(player.activeDevice)) return false;
  if (!(await probeNow())) return false;
  await localPlayerSettled();
  return !playsLocally();
}

/** Run a player command and apply the state it answers with (offline: its local version). */
function command(label: string, fn: () => Promise<PlayerState>, offline: () => void = localPlayer.needsServer): void {
  void guard(label, () => playerCall(fn, offline));
}

// ---------------------------------------------------------------- live sync

let lastActiveDownloads = -1;
/** Ids of the jobs already seen finished; null until the first poll has looked. */
let finishedJobs: Set<number> | null = null;

async function pollDownloads(): Promise<void> {
  // the server is out of reach: nothing to ask (the offline banner says so), but keep the pace
  if (isReachable()) {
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
  }
  // scheduled after the poll, from what it found: a batch is followed at the fast pace at once
  setTimeout(() => void pollDownloads(), getState().downloadsActive > 0 ? 1200 : 5000);
}

/** The one GET /api/player in flight, if any: every catch-up shares it. */
let catchingUp: Promise<void> | null = null;

/**
 * Fetch the whole player state and apply it — after frames may have been missed (a clock frame
 * that does not match, a stream reopened, the server reachable again). At most one at a time.
 */
function catchUpPlayer(): Promise<void> {
  if (catchingUp) return catchingUp;
  if (!isReachable()) return Promise.resolve();
  catchingUp = guard("player", async () => applyPlayer(await api.player())).then(() => {
    catchingUp = null;
  });
  return catchingUp;
}

/**
 * The SSE `clock` heartbeat moves the clock of the state already held — when it is that state
 * (same `updatedAt`, same track). A frame older than what is held is a straggler and ignored;
 * any other mismatch means a full frame was missed, so the whole state is fetched.
 */
function applyClock(frame: ClockFrame): void {
  const held = getState().player;
  // sent before a press here that the server has not answered yet (a song started at once, a
  // pause): the past, not a missed frame — the answer is on its way
  if (held && audio.isStale({ ...frame, track: frame.trackId === null ? null : { id: frame.trackId } })) return;
  if (held && held.updatedAt === frame.updatedAt && (held.track?.id ?? null) === frame.trackId) {
    applyPlayer({
      ...held,
      isPlaying: frame.isPlaying,
      positionMs: frame.positionMs,
      positionUpdatedAt: frame.positionUpdatedAt,
      durationMs: frame.durationMs,
    });
    return;
  }
  if (held && frame.updatedAt < held.updatedAt) return;
  void catchUpPlayer();
}

/** While the app is in front, playlists are looked at again this often. */
const ELSEWHERE_EVERY_MS = 10 * 60_000;
/** Foregrounding and the stream reopening usually come together: one look is enough. */
const ELSEWHERE_MIN_GAP_MS = 10_000;
let elsewhereCheckedAt = 0;

/**
 * Pick up playlist edits made on other devices. The SSE stream carries only the player, and
 * an installed iOS app can stay open for days, so: when it comes to the foreground, when the
 * stream reopens (frames were missed), and every ELSEWHERE_EVERY_MS while in front. A changed
 * list makes offline.ts re-read its manifest (store.ts → requestSync("playlists"));
 * "resume" re-reads it only if it is a minute old.
 */
function checkForChangesElsewhere(): void {
  if (!isReachable() || document.visibilityState !== "visible") return;
  if (Date.now() - elsewhereCheckedAt < ELSEWHERE_MIN_GAP_MS) return;
  elsewhereCheckedAt = Date.now();
  void guard("playlists", refreshPlaylistData);
  // a theme changed on another device (edits made here and not saved yet win)
  void guard("theme", loadTheme);
  requestSync("resume");
}

function followChangesElsewhere(): void {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") checkForChangesElsewhere();
  });
  window.setInterval(checkForChangesElsewhere, ELSEWHERE_EVERY_MS);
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
 *
 * Sizes come from ResizeObservers, which report them after layout — reading offsetHeight from
 * a MutationObserver instead forced a layout of the whole page on every change to the bar,
 * and the clock under the seek bar changes every frame: with a long playlist on screen that
 * was most of a phone's main thread, and a tap's audio waited behind it.
 */
function trackPlayerBarHeight(): void {
  const bar = document.getElementById("playerbar");
  if (!bar) return;
  // the "Playing on" bar sits on top of the player bar on wide screens (inside it on a phone):
  // the page ends above it too. It comes and goes by a class (display: none), which resizes it
  // — so it is observed itself, as the bar is.
  const apply = () => {
    const strip = bar.querySelector<HTMLElement>(".connect-bar");
    const above = strip && getComputedStyle(strip).position === "absolute" ? strip.offsetHeight : 0;
    document.documentElement.style.setProperty("--pb-h", `${bar.offsetHeight + above}px`);
  };
  apply();
  window.addEventListener("resize", apply);
  if (typeof ResizeObserver !== "function") return;
  // inside the observer's callback layout is fresh: these reads cost nothing
  const sizes = new ResizeObserver(apply);
  sizes.observe(bar);
  let strip: Element | null = null;
  const followStrip = () => {
    const current = bar.querySelector(".connect-bar");
    if (current === strip) return;
    if (strip) sizes.unobserve(strip);
    strip = current;
    if (strip) sizes.observe(strip);
  };
  followStrip();
  // the strip is part of the bar's markup: only a redrawn bar brings a new one (text changes,
  // like the clock's, add no elements and are passed over without a look)
  if (typeof MutationObserver === "function") {
    new MutationObserver((records) => {
      if (records.some((record) => [...record.addedNodes].some((node) => node.nodeType === Node.ELEMENT_NODE))) followStrip();
    }).observe(bar, { subtree: true, childList: true });
  }
}

// ---------------------------------------------------------------- new versions

declare const __MOUSA_BUILD__: string;
/** The web client this page runs (the server bakes it into the bundle). */
const OWN_BUILD = typeof __MOUSA_BUILD__ === "string" ? __MOUSA_BUILD__ : null;
let updateWaiting = false;

/**
 * The server hands out another web client than this page runs: a new version was deployed
 * while the app stayed open. An installed app on a phone can run the bundle it started with
 * for days (iOS resumes it from memory instead of loading it again), so this one would keep
 * the old app's ways — an app from before devices played whatever any device played. It
 * reloads at the next quiet moment: coming back to the foreground with nothing playing here.
 */
function noteServerBuild(build: string): void {
  if (!OWN_BUILD || build === OWN_BUILD || updateWaiting) return;
  updateWaiting = true;
  console.info("[mousa] a new version of the app is out: it loads the next time the app comes back while nothing plays here");
}

document.addEventListener("visibilitychange", () => {
  if (!updateWaiting || document.visibilityState !== "visible") return;
  if (!audio.el.paused || getState().localMode || document.querySelector("#modal.open")) return;
  window.location.reload();
});

/** Offered for this long after the system paused the music: later, it is not what anyone came back for. */
const RESUME_OFFER_MS = 2 * 60 * 60_000;
/** A pause this fresh may still be undone by the system itself (the call ending is what opened the app). */
const RESUME_OFFER_AFTER_MS = 1500;

/**
 * Back in the app after a call took the music away: one tap goes on. Android and computers start
 * it again themselves; an iPhone does not, and no browser says that the call is over.
 */
function offerResume(): void {
  const since = audio.pausedBySystemFor();
  if (since === null || since > RESUME_OFFER_MS || document.visibilityState !== "visible") return;
  toast("The music was interrupted", "info", { label: "Resume", run: () => mediaCommands.play() });
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") window.setTimeout(offerResume, RESUME_OFFER_AFTER_MS);
});

// ---------------------------------------------------------------- account changes

/**
 * Signing in or out changes whose player, playlists and history this tab shows. The SSE
 * stream is bound on the server to the account it was opened with, so it is reopened;
 * the audio is stopped until the new account's state says what to play.
 */
let accountId: string | null | undefined;

/** The account this device keeps snapshots for, and downloads while signed in to (null: none). */
let deviceAccount: string | null = null;

/** Point the snapshots (store.ts) and the downloads (offline.ts) at this account. */
function useDeviceAccount(id: string | null): void {
  deviceAccount = id;
  setSnapshotAccount(id);
  startOffline(id);
}

async function switchAccount(): Promise<void> {
  audio.reset();
  abandonLocalMode();
  // first, so nothing of the new account is written as the old one's (or the other way round)
  useDeviceAccount(accountId ?? null);
  const state = getState();
  const playlistId = state.view === "playlist" ? (state.currentPlaylist?.playlist.id ?? null) : null;
  // Home and the Library are per account too: nothing of the account being left may stay on
  // screen until the next visit re-reads them (it used to — the last account's songs on Home)
  setState({
    player: null,
    recent: [],
    downloads: [],
    downloadsActive: 0,
    autoplayBlocked: false,
    home: { tracks: [], total: 0, artists: [] },
    library: [],
    libraryTotal: 0,
    taste: null,
  });
  // imports, the Spotify link and the look are per account too
  resetImports();
  forgetTheme();
  void guard("theme", loadTheme);
  updateMediaSession(null, 0);
  reconnectLive();
  await guard("account", async () => {
    const [player] = await Promise.all([
      api.player(),
      refreshPlaylists(),
      refreshRecent(),
      refreshDownloads(),
      refreshHome(),
      refreshLibrary(),
      refreshTaste(),
    ]);
    applyPlayer(player);
  });
  void pollJobs();
  if (getState().view === "import") void refreshSpotify();
  // a playlist that moved with a signed-in guest is still there; one that belonged to
  // the account we just left is not
  if (playlistId !== null) {
    await openPlaylist(playlistId).catch(() => setState({ view: "discover", currentPlaylist: null }));
  }
}

// ---------------------------------------------------------------- commands

/** Find a track the UI is showing, wherever it is listed. */
function findTrack(id: number): Track | undefined {
  const state = getState();
  return (
    state.library.find((t) => t.id === id) ??
    state.searchLibrary.find((t) => t.id === id) ??
    state.home.tracks.find((t) => t.id === id) ??
    state.currentPlaylist?.tracks.find((t) => t.id === id) ??
    state.recent.find((t) => t.id === id) ??
    state.player?.queue.find((q) => q.track.id === id)?.track ??
    discoverTrack(id)
  );
}

const MISSING_MESSAGE = "That file is missing right now — it stays listed and plays again once it is back";
const READ_ONLY_MESSAGE = "That track belongs to the external library — it can be played here, not deleted";

/** The list the current view shows, as the queue a row click should start. */
function viewQueue(): { tracks: Track[]; context: string } {
  const state = getState();
  if (state.view === "playlist" && state.currentPlaylist) {
    // in the order the page shows it (its "Sort by"), as in Spotify
    return { tracks: shownPlaylistTracks(state), context: `playlist:${state.currentPlaylist.playlist.id}` };
  }
  return { tracks: state.library, context: "library" };
}

// ---------------------------------------------------------------- starting playback

/**
 * What a press starts: a list, where in it, how. Every way of starting music goes through
 * startPlayback with one — a row, a card, a playlist's Play and Shuffle, an artist, Discover,
 * a jump in the queue.
 */
interface StartRequest {
  /** the list, in list order, missing files left out (playableTracks) */
  tracks: Track[];
  /** where in `tracks` to start; null: the top — or, shuffling, a random song (takeShuffleStart) */
  startIndex: number | null;
  context: string | null;
  /** set the shuffle mode in the same call (the Shuffle button turns it on) */
  shuffle?: boolean;
  /** the tracks are already in play order (the queue drawer's jump): shuffle leaves them so */
  keepOrder?: boolean;
  /**
   * How many tracks right after the start are songs the user queued, which stay queued (the
   * drawer's jump). Left out, the server keeps the songs already queued next after the start.
   */
  queued?: number;
  /** with the server out of reach: what the local transport does instead */
  offline: () => void;
}

/** Missing files cannot play, so they never go into a queue. */
function playableTracks(tracks: readonly Track[]): Track[] {
  return tracks.filter((t) => !t.missing);
}

/**
 * The random song a shuffled start of this list begins with, picked ahead of the press (a
 * view shown, a finger down — see warmStarts) so its copy can be opened by then; picked now
 * if not. Used once: the next press shuffles again.
 */
let shufflePicks = new Map<string, number>();

function listKey(tracks: readonly Track[], context: string | null): string {
  return `${context ?? ""}|${tracks.length}|${tracks[0]?.id ?? ""}|${tracks.at(-1)?.id ?? ""}`;
}

function peekShuffleStart(tracks: readonly Track[], context: string | null): number {
  const key = listKey(tracks, context);
  const known = shufflePicks.get(key);
  if (known !== undefined && known < tracks.length) return known;
  // a song this device holds starts with no network at all: any song will do for a shuffle
  const pick = shuffleStart(tracks, (track) => isCached(track.id), Math.random);
  // one list's pick at a time is all a press can use (the open view's)
  shufflePicks = new Map([[key, pick]]);
  return pick;
}

function takeShuffleStart(tracks: readonly Track[], context: string | null): number {
  const pick = peekShuffleStart(tracks, context);
  shufflePicks.delete(listKey(tracks, context));
  return pick;
}

/** Lists started here so far: which press is the latest. */
let startPresses = 0;
/** The PUT /play of a list started here that has not been answered yet. */
let startOnItsWay: Promise<PlayerState> | null = null;

/**
 * Start a list — the one way every "play this" starts music. Inside the tap, before anything
 * waits on the network:
 *
 * 1. The command goes out (PUT /play: the ids, where to start, the shuffle mode — one call).
 *    The start is decided here, a shuffled one too, so the server starts the same song.
 * 2. If this device is the one that will play (audio.wouldPlayHere — claimFor's rule), the
 *    song starts here at once (audio.playNow): from the device's copy when it has one, else
 *    the stream. The state built here shows in the player bar and on the lock screen in the
 *    same frame, and the server's answer (naming the same song) changes nothing that is heard.
 *    If another device plays, this one is a remote control and stays silent until the answer,
 *    as before.
 *
 * What used to stand between the tap and the music: the playlist fetched again, a separate PUT
 * /shuffle, then PUT /play, and its answer — the whole queue, a megabyte for a long playlist —
 * before the audio element was even given a source.
 *
 * The song a list starts on is always one that can play: missing files are left out of the
 * list, and one whose file turns out to be gone is skipped once the server has answered (the
 * engine waits for that answer, then moves on — see audio.ts advanceLocally). With the server
 * out of reach the local transport plays what the device holds, and says so if that is nothing.
 */
async function startPlayback(request: StartRequest): Promise<boolean> {
  const { tracks, context, keepOrder = false, queued } = request;
  if (tracks.length === 0) {
    toast("Nothing to play", "error");
    return false;
  }
  const held = getState().player;
  const shuffle = request.shuffle ?? held?.shuffle ?? false;
  const startIndex = Math.max(
    0,
    Math.min(tracks.length - 1, request.startIndex ?? (shuffle && !keepOrder ? takeShuffleStart(tracks, context) : 0)),
  );
  const payload = {
    trackIds: tracks.map((track) => track.id),
    context,
    startIndex,
    ...(request.shuffle !== undefined ? { shuffle: request.shuffle } : {}),
    ...(keepOrder ? { keepOrder: true } : {}),
    ...(queued !== undefined ? { queued } : {}),
  };
  const send = () => api.play(payload);
  // offline (or a remote control): as before — the local transport, or the server's answer
  if (playsLocally() || !audio.wouldPlayHere(held)) return playerCall(send, request.offline);
  const press = ++startPresses;
  const replaced = () => press !== startPresses;
  // On the wire first, then the audio: both start in this task. With an earlier list still on its
  // way, this one goes after it, and only if it is still the one wanted then: sent side by side,
  // a slow link brought the answers in one by one, and each took the player back to its song.
  const earlier = startOnItsWay;
  const track = (request: Promise<PlayerState>): Promise<PlayerState> => {
    startOnItsWay = request;
    const over = () => {
      if (startOnItsWay === request) startOnItsWay = null;
    };
    request.then(over, over);
    return request;
  };
  const sent = earlier
    ? earlier.then(() => undefined, () => undefined).then(async () => {
        while (startOnItsWay && !replaced()) await startOnItsWay.then(() => undefined, () => undefined);
        if (replaced()) throw new Error("another list was chosen");
        return track(send());
      })
    : track(send());
  const next = buildLocalQueue({
    base: held,
    tracks,
    startTrackId: null,
    startIndex,
    context,
    shuffle,
    keepOrder,
    queued,
    sessionId: `local-${Math.random().toString(36).slice(2, 10)}`,
    now: Date.now(),
    random: Math.random,
  });
  if (!next) return playerCall(send, request.offline, { idempotent: true, sent, replaced });
  audio.playNow({ ...next, activeDevice: { id: thisDevice.id, name: thisDevice.name }, devices: held?.devices }, { start: true });
  // refused, or never got there: the music started here is the server's to decide again
  return playerCall(send, request.offline, { idempotent: true, sent, replaced, onFailed: () => audio.dropPending() });
}

/**
 * Next / previous — the player bar, the arrow keys, the lock screen and CarPlay, a swipe on the
 * phone's mini player. On the device that plays, the song it lands on is known here (the queue
 * and its play order are: localStep, pickAdjacent) and starts inside the press; the server is
 * told which one that is (audio.tellStep), and its answer changes nothing that is heard. A
 * press on top of one not answered yet chains (audio.playNow), in a list just started here too
 * (the server is told once it has the list: audio.rebase). On a remote control it is the
 * server's call — and offline the local transport's.
 *
 * `skip` (a swipe back): the previous song even well into this one. Without it, previous
 * restarts a song more than a few seconds in — decided here, by what is heard: the server's own
 * rule reads its clock, which runs a little ahead of the audio, and the two could choose differently.
 */
function stepTrack(direction: 1 | -1, { skip = false }: { skip?: boolean } = {}): void {
  const label = direction === 1 ? "next" : "previous";
  const offline = direction === 1 ? () => localPlayer.next() : () => localPlayer.previous(skip);
  const plain = direction === 1 ? () => api.next() : () => api.previous(skip);
  const held = getState().player;
  if (playsLocally() || !held?.track || !audio.isActiveHere(held) || (isLocalSession(held.sessionId) && !audio.hasPendingStart)) {
    void guard(label, () => playerCall(plain, offline));
    return;
  }
  const target = localStep(held, direction, audio.position(held), isPlayable, { skip });
  if (target.kind === "restart") {
    mediaCommands.seekTo(0);
    return;
  }
  if (target.kind === "none") {
    // the end of the queue (repeat off): what the server does there (hold at the end) is its call
    void guard(label, () => playerCall(plain, offline));
    return;
  }
  audio.playNow(withCurrentItem(held, target.item, target.orderIndex, Date.now(), true));
  audio.tellStep();
}

/**
 * Get ahead of the press: the songs the open list's buttons would start (its first, and the
 * random one Shuffle would — picked now), and with them their stored copies opened, so the tap
 * swaps the source in its own task. Runs when a list is shown; a finger coming down on a row or
 * a button adds that song (pointerdown, ~100 ms before the click).
 */
function warmStarts(): void {
  const { tracks, context } = viewQueue();
  const playable = playableTracks(tracks);
  if (playable.length === 0) return;
  const first = playable[0] as Track;
  const pick = playable[peekShuffleStart(playable, context)] as Track;
  warmTracks([first.id, pick.id]);
}

/** A row: the list its view shows, from that song (a song the list does not hold plays alone). */
async function playFromRow(trackId: number): Promise<void> {
  const track = findTrack(trackId);
  if (track?.missing) {
    toast(MISSING_MESSAGE, "error");
    return;
  }
  const { tracks, context } = viewQueue();
  const playable = playableTracks(tracks);
  const index = playable.findIndex((t) => t.id === trackId);
  // offline: a queue of what this device holds from the same list (local-player.ts)
  const offline = () => {
    if (index === -1) localPlayer.playTracks(track ? [track] : [], trackId, null);
    else localPlayer.playTracks(tracks, trackId, context);
  };
  if (index === -1) {
    await playOne(trackId);
    return;
  }
  await startPlayback({ tracks: playable, startIndex: index, context, offline });
}

/** One song on its own (a card, a Discover pick). */
async function playOne(trackId: number): Promise<void> {
  const track = findTrack(trackId);
  if (track?.missing) {
    toast(MISSING_MESSAGE, "error");
    return;
  }
  const offline = () => localPlayer.playTracks(track ? [track] : [], trackId, null);
  // a song this device has not seen listed anywhere: the server knows it
  if (!track) {
    await playerCall(() => api.play({ trackId }), offline);
    return;
  }
  await startPlayback({ tracks: [track], startIndex: 0, context: null, offline });
}

/** A playlist's tracks without the server: the open one (as its page orders them), else as the offline manifest last saw it. */
function storedPlaylistTracks(id: number): Track[] {
  const open = getState().currentPlaylist;
  if (open?.playlist.id === id) return shownPlaylistTracks();
  return manifestPlaylist(id)?.tracks ?? [];
}

/** A playlist's tracks: the open one as its page orders them, else the server's, else (offline) the stored copy. */
async function playlistTracksFor(id: number): Promise<Track[]> {
  const open = getState().currentPlaylist;
  if (open?.playlist.id === id) return shownPlaylistTracks();
  return isReachable() ? (await api.playlist(id)).tracks : storedPlaylistTracks(id);
}

function songCount(count: number): string {
  return `${count} song${count === 1 ? "" : "s"}`;
}

const NO_DOWNLOADS_MESSAGE = "This browser can't keep downloads (a private window, or storage blocked)";

function searchResultFor(videoId: string): SearchResult | undefined {
  return getState().searchResults.find((r) => r.videoId === videoId);
}

async function pickPlaylistForTrack(trackIds: number[]): Promise<void> {
  renderPlaylistPicker(trackIds);
}

/**
 * Download a search result — into a playlist too, when one is given (it goes in once it is in the
 * library). A song the server has already is in this library at once: `ready`, no job.
 */
async function downloadResult(videoId: string, playlistId?: number): Promise<{ ready: boolean }> {
  const result = searchResultFor(videoId);
  const { jobs, inLibrary = [] } = await api.download({
    videoIds: [{ videoId, title: result?.title, artist: result?.artist, thumbnailUrl: result?.thumbnailUrl ?? undefined }],
    ...(playlistId !== undefined ? { playlistId } : {}),
  });
  const ready = inLibrary.find((entry) => entry.videoId === videoId);
  if (jobs.length === 0 && ready) {
    setState({
      searchResults: getState().searchResults.map((r) => (r.videoId === videoId ? { ...r, downloaded: true, trackId: ready.trackId } : r)),
    });
    await Promise.all([refreshLibrary(), refreshHome()]);
    return { ready: true };
  }
  await refreshDownloads();
  return { ready: false };
}

/**
 * Lock screen, headphones, Bluetooth head units and CarPlay all land here. Offline the same
 * buttons drive the local transport — synchronously, inside the handler, which is what lets
 * a locked iPhone change track.
 */
const mediaCommands = {
  /**
   * Play — the play button, space, the lock screen. Always "play", never "toggle": a remote
   * control that has not heard the latest state yet (just woken up) must not pause the device
   * that plays instead. Which device plays is the server's call (it resumes on the active one)
   * — and when that will be this device, the music goes on at once, inside the press
   * (audio.resumeHere), and the server's answer confirms it.
   */
  play: () => {
    audio.prime();
    // the element may claim to play while a request hangs: load it again, inside the gesture
    audio.kick();
    // on the wire first; then, where this device plays, the music (its state is written to the
    // offline snapshot on the way, which takes a phone a moment with a long queue)
    const sent = playsLocally() ? undefined : api.play();
    const resumed = sent !== undefined && audio.resumeHere();
    void guard("play", () =>
      playerCall(() => api.play(), localPlayer.play, { idempotent: true, sent, onFailed: resumed ? () => audio.dropPending() : undefined }),
    );
  },
  pause: () => {
    // where this device's audio is, if it plays: the server pauses there, not on its clock
    const heard = audio.heardPositionIfPlayer();
    // stop the sound at once — that is what the button promised — then tell the server, and
    // show it paused (the play button then means play, however soon it is pressed again)
    audio.pauseElement();
    const sent = playsLocally() ? undefined : api.pause(heard);
    if (sent) audio.pauseHere();
    void guard("pause", () =>
      playerCall(() => api.pause(heard), localPlayer.pause, { idempotent: true, sent, onFailed: sent ? () => audio.dropPending() : undefined }),
    ).then((done) => {
      // refused by the server (offline it pauses locally instead): back to what it holds
      if (done === null) audio.sync(getState().player);
    });
  },
  stop: () => mediaCommands.pause(),
  next: () => stepTrack(1),
  previous: () => stepTrack(-1),
  seekTo: (positionMs: number) => {
    const player = getState().player;
    if (!player?.track) return;
    const target = Math.round(Math.max(0, Math.min(positionMs, player.durationMs || positionMs)));
    audio.seekLocal(target);
    command("seek", () => api.seek(target), () => localPlayer.seek(target));
  },
  seekBy: (deltaMs: number) => {
    const player = getState().player;
    if (!player?.track) return;
    mediaCommands.seekTo(audio.position(player) + deltaMs);
  },
};
installMediaSession(mediaCommands);

/** The sleep timer this device has acted on (its `sleepAt`): once, or pressing play again would not last. */
let sleptAt = 0;
// The server pauses when the timer is up; the device that plays does so by itself too, in case it
// is out of reach then. 'timeupdate' also comes with the screen off, where timers may not.
audio.el.addEventListener("timeupdate", () => {
  const player = getState().player;
  if (!player?.isPlaying || !player.sleepAt || player.sleepAt === sleptAt || Date.now() < player.sleepAt) return;
  sleptAt = player.sleepAt;
  if (audio.isActiveHere(player)) mediaCommands.pause();
});

/** Play a list of library tracks as the queue, from `startId` (null: the first). Offline-aware. */
async function playTrackList(tracks: Track[], startId: number | null, context: string): Promise<void> {
  const playable = playableTracks(tracks);
  const startIndex = startId === null ? null : Math.max(0, playable.findIndex((track) => track.id === startId));
  await startPlayback({ tracks: playable, startIndex, context, offline: () => localPlayer.playTracks(tracks, startId, context) });
}

/**
 * Discover is showing (the app opens on it) and its data may be stale: the shelves and the
 * Rewind card's last four weeks load side by side. Each is quiet when fresh.
 */
function refreshDiscoverPage(): void {
  void guard("discover", () => loadDiscover());
  void guard("rewind", () => loadRewind("4w"));
}

/** The Discover tab was chosen: its root page, then the same data as refreshDiscoverPage(). */
function enterDiscoverPage(): void {
  void guard("discover", () => enterDiscover());
  void guard("rewind", () => loadRewind("4w"));
}

/**
 * Search lives at the top of Discover: show it at its root (a page opened from a shelf is left)
 * and put the cursor in the box. The old "search" view, "/" and the empty states all come here.
 */
function openSearch(): void {
  setState({ view: "discover" });
  enterDiscoverPage();
  setTimeout(() => document.getElementById("search-input")?.focus(), 0);
}

initRewind({ playTracks: playTrackList });

// The Discover page plays and searches through the same paths as every other view.
initDiscover({
  playTracks: playTrackList,
  playIds: async (ids, context) => {
    // a YouTube list's songs that are in the library: as a list when this device knows them all
    const tracks = ids.map((id) => findTrack(id));
    if (tracks.length > 0 && tracks.every((track): track is Track => track !== undefined)) {
      await startPlayback({ tracks: playableTracks(tracks), startIndex: null, context, offline: localPlayer.needsServer });
      return;
    }
    await playerCall(() => api.play({ trackIds: ids, context }), localPlayer.needsServer);
  },
  playTrack: async (trackId) => {
    await playOne(trackId);
  },
  search: async (query) => {
    setState({ view: "discover", searchQuery: query, searchSuggestions: [], searchResults: [], searchLibrary: [] });
    void guard("discover", () => enterDiscover());
    await runSearch(query);
  },
});

// ---------------------------------------------------------------- events

/** Toast prefixes: the wire action name reads badly in an error message. */
const ACTION_LABELS: Record<string, string> = {
  "queue-next": "Play next",
  "queue-add": "Add to queue",
  "queue-next-playlist": "Play next",
  "queue-add-playlist": "Add to queue",
  "clear-queue": "Clear queue",
  "toggle-autoplay": "Autoplay",
  "sort-queue": "Sort",
  "save-playlist-sort": "Keep this order",
  "delete-track": "Delete",
  "remove-from-playlist": "Remove",
  "remove-queue": "Remove",
  "download-track": "Download",
  "remove-download": "Remove download",
  "download-playlist": "Download all",
  "cancel-playlist-downloads": "Stop downloading",
  "remove-playlist-downloads": "Remove downloads",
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
  // Discover: play a shelf, download-and-play, play a YouTube list's downloaded songs
  "dsc-play",
  "dsc-get",
  "dsc-play-list",
]);

document.addEventListener("click", (event) => {
  const target = (event.target as HTMLElement).closest("[data-action]") as HTMLElement | null;
  if (!target) return;
  const action = target.dataset.action as string;
  const id = target.dataset.id ? Number(target.dataset.id) : undefined;
  const stopAnd = (fn: () => unknown) => {
    event.stopPropagation();
    event.preventDefault();
    void guard(ACTION_LABELS[action] ?? action, fn);
  };
  // iOS needs play() inside the gesture once; the server's answer arrives after it
  if (PLAYBACK_ACTIONS.has(action)) audio.prime();

  // the Discover page's own actions (discover.ts)
  if (action.startsWith("dsc-")) {
    stopAnd(() => handleDiscoverAction(action, target));
    return;
  }
  // the Rewind page's (rewind.ts)
  if (action.startsWith("rw-")) {
    stopAnd(() => handleRewindAction(action, target));
    return;
  }
  // the Theme page's (theme-view.ts)
  if (action.startsWith("theme-")) {
    stopAnd(() => handleThemeAction(action, target));
    return;
  }
  // ---- friends & sharing ---- the Friends page, the Share dialog, Follow / Save a copy (friends.ts)
  if (action.startsWith("fr-")) {
    stopAnd(() => handleFriendsAction(action, target));
    return;
  }
  // ---- song gifts ---- the Messages view, the banner, "Send a song" (gifts.ts)
  if (action.startsWith("msg-")) {
    stopAnd(() => handleGiftsAction(action, target));
    return;
  }

  switch (action) {
    case "set-view": {
      // "search" and "home" no longer exist: search is Discover's box, Home's pieces are on Discover
      const wanted = target.dataset.view ?? "discover";
      if (wanted === "search") {
        openSearch();
        break;
      }
      const view = wanted === "home" ? "discover" : wanted;
      // Messages opens on the list of people (a phone shows one thread only once one is picked)
      setState({ view: view as never, ...(view === "messages" ? { messagesWith: null } : {}) });
      void guard("library", async () => {
        if (view === "discover") enterDiscoverPage();
        if (view === "library") await refreshLibrary();
        if (view === "rewind") await loadRewind();
        // another tab or the car may have changed a playlist since the last look
        if (view === "playlists") await refreshPlaylists();
        if (view === "downloads") await refreshDownloads();
        if (view === "theme") await loadTheme();
        if (view === "friends") await loadFriends();
        if (view === "messages") await Promise.all([loadGifts(), loadFriends()]);
      });
      break;
    }

    case "open-playlist":
      stopAnd(() => openPlaylist(id as number));
      break;

    case "play-track":
      stopAnd(() => playOne(id as number));
      break;

    case "play-from-row":
      stopAnd(() => playFromRow(id as number));
      break;

    case "play-artist": {
      const artist = target.dataset.artist ?? "";
      stopAnd(async () => {
        // from Home's unfiltered list, or the server when the artist is beyond it
        let tracks = getState().home.tracks.filter((t) => t.artist === artist);
        const offline = () => localPlayer.playTracks(tracks, null, `artist:${artist}`);
        if (playsLocally()) {
          offline();
          return;
        }
        if (tracks.length === 0) tracks = (await api.tracks({ q: artist, limit: 1000 })).tracks.filter((t) => t.artist === artist);
        await startPlayback({ tracks: playableTracks(tracks), startIndex: null, context: `artist:${artist}`, offline });
      });
      break;
    }

    case "play-all":
    case "shuffle-play": {
      const source = target.dataset.source;
      const shouldShuffle = action === "shuffle-play";
      stopAnd(async () => {
        const fromPlaylist = source === "playlist" && id !== undefined;
        // the Library view's "Play all" plays what it shows
        const state = getState();
        const listed = state.library;
        const context = fromPlaylist ? `playlist:${id}` : "library";
        // offline: the stored tracks of the same list, shuffled on the device if asked
        const offline = () =>
          localPlayer.playTracks(
            fromPlaylist ? storedPlaylistTracks(id as number) : listed,
            null,
            context,
            shouldShuffle || (getState().player?.shuffle ?? false),
          );
        // the open playlist's tracks are on screen already: no round trip to fetch them again
        // (the button is on its page); any other playlist is asked for
        const shown = state.currentPlaylist;
        const open = shown && shown.playlist.id === id ? shownPlaylistTracks(state) : null;
        let tracks = fromPlaylist ? open : listed;
        if (tracks === null) {
          if (playsLocally()) {
            offline();
            return;
          }
          tracks = (await api.playlist(id as number)).tracks;
        }
        // with shuffle on (or turned on here) the start is a random song, picked here — ahead
        // of the press (warmStarts) — so it can start at once; otherwise the first song
        await startPlayback({
          tracks: playableTracks(tracks),
          startIndex: null,
          context,
          ...(shouldShuffle ? { shuffle: true } : {}),
          offline,
        });
      });
      break;
    }

    case "queue-next":
      stopAnd(async () => {
        if (await playerCall(() => api.queueAdd(id as number, true), localPlayer.needsServer)) toast("Plays next", "ok");
      });
      break;

    case "queue-add":
      stopAnd(async () => {
        if (await playerCall(() => api.queueAdd(id as number, false), localPlayer.needsServer)) toast("Added to queue", "ok");
      });
      break;

    // a whole playlist into the queue (its context menu): the songs that can play, in its order
    case "queue-next-playlist":
    case "queue-add-playlist": {
      const next = action === "queue-next-playlist";
      stopAnd(async () => {
        const ids = playableTracks(await playlistTracksFor(id as number)).map((track) => track.id);
        if (ids.length === 0) {
          toast("Nothing in that playlist can play right now", "error");
          return;
        }
        if (await playerCall(() => api.queueAdd(ids, next), localPlayer.needsServer)) {
          const songs = `${ids.length} song${ids.length === 1 ? "" : "s"}`;
          toast(next ? `${songs} play next` : `Added ${songs} to the queue`, "ok");
        }
      });
      break;
    }

    case "pick-suggestion": {
      const value = target.dataset.value ?? "";
      stopAnd(async () => {
        setState({ searchQuery: value, searchSuggestions: [] });
        await runSearch(value);
      });
      break;
    }

    case "add-to-playlist":
      // a search result not in the library: downloaded into the playlist picked
      if (target.dataset.video) renderPlaylistPicker([], target.dataset.video);
      else if (id !== undefined) void pickPlaylistForTrack([id]);
      break;

    // a search result not in the library: listen before downloading it (inside the tap)
    case "preview-video":
      if (target.dataset.video) togglePreview(target.dataset.video);
      break;

    case "show-tips":
      stopAnd(() => showTips());
      break;

    case "sleep-timer":
      stopAnd(() => renderSleepModal());
      break;

    case "set-sleep": {
      const choice = target.dataset.minutes ?? "off";
      stopAnd(async () => {
        closeModal();
        const timer = choice === "off" ? { off: true as const } : choice === "track" ? { afterTrack: true as const } : { minutes: Number(choice) };
        if (!(await playerCall(() => api.sleep(timer), localPlayer.needsServer))) return;
        toast(
          choice === "off" ? "Sleep timer off" : choice === "track" ? "The music pauses when this song ends" : `The music pauses in ${choice} minutes`,
          "ok",
        );
      });
      break;
    }

    case "toast-action":
      stopAnd(() => {
        const run = getState().toast?.action?.run;
        setState({ toast: null });
        run?.();
      });
      break;

    case "delete-track":
      stopAnd(async () => {
        if (findTrack(id as number)?.readOnly) {
          toast(READ_ONLY_MESSAGE, "error");
          return;
        }
        if (!window.confirm("Delete this song from your library? Its audio file goes too, unless another account has the song.")) return;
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

    // Downloads to this device (offline.ts): only ever what someone asks for here. A song is
    // stored once by its id, so it counts as downloaded in every playlist that holds it.
    case "download-track":
      stopAnd(async () => {
        if (!canStoreDownloads()) {
          toast(NO_DOWNLOADS_MESSAGE, "error");
          return;
        }
        const track = findTrack(id as number) ?? (await api.track(id as number));
        if (track.missing) {
          toast(MISSING_MESSAGE, "error");
          return;
        }
        // one song asked for on its own goes ahead of a playlist's
        downloadTracks([track], { first: true });
        toast(`Downloading “${track.title}” to this device`, "ok");
      });
      break;

    case "cancel-download":
      stopAnd(() => {
        cancelDownloads([id as number]);
        toast("Download cancelled", "ok");
      });
      break;

    case "remove-download":
      stopAnd(async () => {
        await removeDownload(id as number);
        toast("Removed from this device", "ok");
      });
      break;

    case "download-playlist":
      stopAnd(async () => {
        if (!canStoreDownloads()) {
          toast(NO_DOWNLOADS_MESSAGE, "error");
          return;
        }
        const tracks = await playlistTracksFor(id as number);
        const added = downloadTracks(tracks);
        const state = listDownloadState(tracks, isCached, isQueued);
        if (added > 0) toast(`Downloading ${songCount(added)} to this device`, "ok");
        else if (state.total === 0) toast("Nothing in this playlist can be downloaded right now", "error");
        else if (state.stored === state.total) toast("Every song here is already on this device", "ok");
        else toast("Already downloading", "ok");
      });
      break;

    case "cancel-playlist-downloads":
      stopAnd(async () => {
        const stopped = cancelDownloads((await playlistTracksFor(id as number)).map((track) => track.id));
        toast(`Stopped — ${songCount(stopped)} not downloaded`, "ok");
      });
      break;

    case "remove-playlist-downloads":
      stopAnd(async () => {
        const here = (await playlistTracksFor(id as number)).filter((track) => isCached(track.id));
        if (here.length === 0) return;
        const ask = `Remove the ${songCount(here.length)} of this playlist from this device? Any of them in your other playlists stop being downloaded there too. Your music on the server stays.`;
        if (!window.confirm(ask)) return;
        const { count, bytes } = await removeDownloads(here.map((track) => track.id));
        toast(`Removed ${songCount(count)} from this device, freeing ${fmtBytes(bytes)}`, "ok");
      });
      break;

    case "remove-from-playlist":
      stopAnd(async () => {
        const playlistId = Number(target.dataset.playlist);
        const trackId = id as number;
        const open = getState().currentPlaylist;
        const before = open?.playlist.id === playlistId ? open.tracks : (await api.playlist(playlistId)).tracks;
        await api.removeFromPlaylist(playlistId, trackId);
        await refreshPlaylistData();
        const title = before.find((track) => track.id === trackId)?.title ?? "The song";
        toast(`Removed “${title}”`, "info", {
          label: "Undo",
          run: () =>
            void guard("Undo", async () => {
              await restoreToPlaylist(playlistId, trackId, before.map((track) => track.id));
              await refreshPlaylistData();
            }),
        });
      });
      break;

    case "download-video": {
      const videoId = target.dataset.video ?? "";
      stopAnd(async () => {
        // someone else downloaded it already: it is in this library now, nothing to wait for
        const { ready } = await downloadResult(videoId);
        if (ready) {
          toast("Added to your library", "ok");
          return;
        }
        toast("Queued for download", "ok");
        setState({ view: "downloads" });
      });
      break;
    }

    // a job on the server ("cancel-download" is a song's download to this device)
    case "cancel-server-download":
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

    // offline, each of these acts on this device (local-player.ts) — queue edits and shuffle
    // need the server and say so
    case "toggle":
      event.stopPropagation();
      event.preventDefault();
      // pause: the sound stops at once, then the server hears where (mediaCommands.pause)
      if (getState().player?.isPlaying) mediaCommands.pause();
      else mediaCommands.play();
      break;
    case "listen-here":
      // play on THIS device, from where playback is: the audio starts inside the tap (iOS),
      // and the server makes this the active device, which silences the others (no toggle)
      event.preventDefault();
      audio.listenHere();
      break;
    case "devices":
    case "connect":
      event.preventDefault();
      renderDevicesModal();
      break;
    case "rename-device":
      event.preventDefault();
      renderDevicesModal({ rename: true });
      break;
    case "save-device-name": {
      event.preventDefault();
      const input = document.getElementById("device-name-input") as HTMLInputElement | null;
      renameDevice(input?.value ?? "");
      renderDevicesModal();
      // the server lists devices by the name their stream gave: a new stream, under the new name
      reconnectLive();
      if (isThisDevice(getState().player?.activeDevice) && isReachable()) {
        stopAnd(() => playerCall(() => api.transfer({}), () => undefined));
      }
      break;
    }
    case "transfer-to": {
      event.preventDefault();
      const deviceId = target.dataset.deviceId ?? "";
      closeModal();
      if (deviceId === audio.device.id) {
        // this device: same as "Listen here" (inside the tap)
        audio.listenHere();
        break;
      }
      if (deviceId === getState().player?.activeDevice?.id) break;
      // it starts there, from where this device's audio is if it was the one playing
      const positionMs = audio.heardPositionIfPlayer();
      stopAnd(() => playerCall(() => api.transfer({ deviceId, play: true, positionMs }), localPlayer.needsServer));
      break;
    }
    case "next":
      event.stopPropagation();
      event.preventDefault();
      stepTrack(1);
      break;
    case "previous":
      event.stopPropagation();
      event.preventDefault();
      stepTrack(-1);
      break;
    case "toggle-shuffle":
      stopAnd(() =>
        playerCall(() => api.shuffle(!(getState().player?.shuffle ?? false)), localPlayer.needsServer),
      );
      break;
    case "cycle-repeat": {
      const current = getState().player?.repeat ?? "off";
      const next = current === "off" ? "all" : current === "all" ? "one" : "off";
      stopAnd(() => playerCall(() => api.repeat(next), localPlayer.cycleRepeat));
      break;
    }
    case "toggle-autoplay":
      stopAnd(() => playerCall(() => api.autoplay(!(getState().player?.autoplay ?? true)), localPlayer.needsServer));
      break;
    case "toggle-mute": {
      const player = getState().player;
      // the muted flag travels on its own, so the level survives a mute/unmute round trip
      stopAnd(() => playerCall(() => api.setMuted(!(player?.muted ?? false)), localPlayer.toggleMute));
      break;
    }
    case "toggle-queue":
      setState({ queueOpen: !getState().queueOpen });
      break;
    // "Sort by" on a playlist's page: kept on this device; the field in use, picked again, turns round
    case "sort-playlist": {
      const by = target.dataset.by;
      const current = getState().playlistSorts[id as number];
      if (by === "custom") setPlaylistSort(id as number, null);
      else if (isTrackSortKey(by)) setPlaylistSort(id as number, { by, desc: current?.by === by ? !current.desc : defaultDesc(by) });
      break;
    }
    // the sorted order becomes the playlist's own
    case "save-playlist-sort": {
      const playlistId = id as number;
      const ids = shownPlaylistTracks().map((track) => track.id);
      stopAnd(async () => {
        await api.reorderPlaylist(playlistId, ids);
        setPlaylistSort(playlistId, null);
        await openPlaylist(playlistId);
        toast("Saved as the playlist's order", "ok");
      });
      break;
    }
    case "sort-queue": {
      const by = target.dataset.by;
      if (by !== "reverse" && !isTrackSortKey(by)) break;
      stopAnd(() => playerCall(() => api.queueSort(by), localPlayer.needsServer));
      break;
    }
    case "clear-queue":
      // everything but the song that plays (which plays on); stopped, everything
      stopAnd(() => playerCall(() => api.queueClear(true), localPlayer.needsServer));
      break;
    case "jump-queue": {
      const index = Number(target.dataset.index);
      stopAnd(async () => {
        const player = getState().player;
        if (!player) return;
        // data-index is QueueItem.index (not the array position, which can differ), and
        // "from here on" means in PLAY order — the shuffle order when shuffle is on
        const { current, upcoming, queued, played } = queueInPlayOrder(player);
        const ordered = [...played, ...(current ? [current] : []), ...upcoming];
        const from = ordered.findIndex((item) => item.index === index);
        const target = ordered[from];
        if (!target) return;
        if (target.track.missing) {
          toast(MISSING_MESSAGE, "error");
          return;
        }
        // The songs the user queued stay next, as in Spotify: after a song picked anywhere else
        // all of them, after one of them those queued behind it (the ones above it are skipped).
        const mine = upcoming.slice(0, queued);
        const picked = mine.indexOf(target);
        const stillQueued = (picked >= 0 ? mine.slice(picked + 1) : mine).filter((item) => !item.track.missing);
        // rebuild the queue from this point so the skipped tracks are not replayed, in the order
        // they were coming in (keepOrder: shuffle on, the server must not deal them again) —
        // offline: only move to it, rebuilding the queue needs the server
        const rest = ordered.slice(from + 1).filter((item) => !item.track.missing && !mine.includes(item));
        await startPlayback({
          tracks: [target, ...stillQueued, ...rest].map((item) => item.track),
          startIndex: 0,
          context: player.context ?? null,
          keepOrder: true,
          queued: stillQueued.length,
          offline: () => localPlayer.jumpTo(index),
        });
      });
      break;
    }
    case "remove-queue":
      stopAnd(async () => {
        const index = Number(target.dataset.index);
        const before = getState().player;
        if (!(await playerCall(() => api.queueRemove(index), localPlayer.needsServer))) return;
        const after = getState().player;
        const removed = before && after ? removedFromQueue(before, after, index) : null;
        if (!removed) return;
        const title = before?.queue.find((item) => item.index === index)?.track.title ?? "The song";
        toast(`Removed “${title}” from the queue`, "info", {
          label: "Undo",
          run: () => void guard("Undo", () => playerCall(() => restoreToQueue(removed), localPlayer.needsServer)),
        });
      });
      break;

    // from the playlist's page or its context menu (any playlist)
    case "rename-playlist":
      stopAnd(async () => {
        const state = getState();
        const current = state.playlists.find((p) => p.id === id) ?? (state.currentPlaylist?.playlist.id === id ? state.currentPlaylist?.playlist : undefined);
        if (!current) return;
        const name = window.prompt("Playlist name", current.name);
        if (!name) return;
        await api.renamePlaylist(current.id, name);
        await refreshPlaylistData();
      });
      break;

    // ---- playlist covers (covers.ts): the file picker opens inside the tap
    case "change-playlist-cover":
      event.stopPropagation();
      if (id !== undefined) chooseCover(id);
      break;

    case "reset-playlist-cover":
      stopAnd(() => resetCover(id as number));
      break;

    case "delete-playlist":
      stopAnd(async () => {
        if (!window.confirm("Delete this playlist? The downloaded files stay in your library.")) return;
        await api.deletePlaylist(id as number);
        await refreshPlaylists();
        // the open playlist went: Discover instead (another one, deleted from a menu, leaves the view be)
        const state = getState();
        if (state.view === "playlist" && state.currentPlaylist?.playlist.id === id) setState({ view: "discover", currentPlaylist: null });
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
      if (target.dataset.video) {
        const videoId = target.dataset.video;
        const playlistId = Number(target.dataset.id);
        const name = target.dataset.name ?? "the playlist";
        stopAnd(async () => {
          const { ready } = await downloadResult(videoId, playlistId);
          closeModal();
          await refreshPlaylistData();
          toast(ready ? `Added to ${name}` : `Downloading — it goes into ${name} once it's in your library`, "ok");
        });
        break;
      }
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
        // a search result: a new playlist, and the song downloaded into it (the search stays on screen)
        const videoId = target.dataset.video;
        if (videoId) {
          const playlist = await api.createPlaylist(name);
          const { ready } = await downloadResult(videoId, playlist.id);
          closeModal();
          await refreshPlaylists();
          toast(ready ? `Added to ${playlist.name}` : `Downloading — it goes into ${playlist.name} once it's in your library`, "ok");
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

    // a context menu's "Add to playlist › New playlist": a new one with the song in it
    case "new-playlist-with":
      renderNewPlaylistModal(
        (target.dataset.tracks ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0),
        target.dataset.video,
      );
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
      const identifier = (document.getElementById("account-email") as HTMLInputElement | null)?.value.trim() ?? "";
      const password = (document.getElementById("account-password") as HTMLInputElement | null)?.value ?? "";
      if (!identifier || !password) {
        toast("Enter your email or username and password", "error");
        break;
      }
      const fromPage = onSignInPage();
      authBusy = true;
      void guard("sign-in", async () => {
        await signInWithEmail(identifier, password);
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
      if (!email || password.length < 4) {
        toast("Enter an email and a password of at least 4 characters", "error");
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
      // Only the server can end the session. Offline the account would come straight back
      // from the cache, so say so instead of pretending.
      if (!isReachable()) {
        toast("Signing out needs the server — try again once it can be reached", "error");
        break;
      }
      void guard("sign-out", async () => {
        if (accountConfig().requireLogin) {
          // back to the sign-in page: the music stops now, not after the round trip; the
          // device forgets the account there (returnToSignIn), before the reload
          audio.reset();
          signOutNotice = "Signed out";
          await signOut();
          await returnToSignIn();
          return;
        }
        const leaving = deviceAccount;
        await signOut();
        // the new guest account took over the device (switchAccount); the old one's snapshots go
        if (leaving && leaving !== deviceAccount) await localDb.deleteSnapshots(leaving);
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

    case "change-password": {
      const newPassword = (document.getElementById("password-new") as HTMLInputElement | null)?.value ?? "";
      const confirm = (document.getElementById("password-confirm") as HTMLInputElement | null)?.value ?? "";
      if (newPassword.length < 4) {
        toast("Enter a new password of at least 4 characters", "error");
        break;
      }
      if (newPassword !== confirm) {
        toast("The two passwords do not match", "error");
        break;
      }
      void guard("change password", async () => {
        await api.changePassword(newPassword);
        const signedIn = currentAccount();
        if (signedIn) void rememberPassword(accountHandle(signedIn), newPassword);
        const first = document.getElementById("password-new") as HTMLInputElement | null;
        const second = document.getElementById("password-confirm") as HTMLInputElement | null;
        if (first) first.value = "";
        if (second) second.value = "";
        toast("Password changed", "ok");
      });
      break;
    }
  }
});

// A finger (or the mouse) coming down on something that plays a song: its stored copy is
// opened now, ~100 ms before the click, so the tap swaps the source in its own task. The
// buttons of the open list were got ready when it was shown (warmStarts).
document.addEventListener(
  "pointerdown",
  (event) => {
    const target = (event.target as HTMLElement | null)?.closest?.("[data-action]") as HTMLElement | null;
    if (!target) return;
    const action = target.dataset.action;
    const trackId =
      action === "play-from-row" || action === "play-track" || action === "dsc-play"
        ? Number(target.dataset.id)
        : action === "jump-queue"
          ? Number(target.dataset.track)
          : NaN;
    if (Number.isFinite(trackId)) warmTracks([trackId], { add: true });
  },
  { capture: true, passive: true },
);

// a list shown (a playlist opened, Home or the Library refreshed, a song downloaded): get its
// Play and Shuffle buttons' songs ready
subscribe((state, changed) => {
  if (!["playlist", "library"].includes(state.view) || document.body.dataset.auth !== "app") return;
  if ((["view", "currentPlaylist", "home", "library", "offlineRev"] as const).some((key) => changed.has(key))) warmStarts();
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

  // the Theme page: the fade picked, a picture to upload (theme-view.ts)
  if (target.id === "theme-fade" || target.id === "theme-upload") {
    handleThemeChange(target);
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
  if (target.id === "playlist-filter") setState({ playlistFilter: (target as HTMLInputElement).value });
  if (target.id === "friends-search" && target instanceof HTMLInputElement) handleFriendsInput(target);
  // the Theme page's colour pickers and sliders: the app follows as they move
  if (target.id.startsWith("theme-") && target instanceof HTMLInputElement) handleThemeInput(target);
  if (target.id === "queue-add-input") {
    const query = (target as HTMLInputElement).value;
    const held = getState().queueSearch;
    setState({ queueSearch: { query, results: query.trim() ? held.results : [], loading: held.loading } });
    window.clearTimeout(queueSearchTimer);
    if (query.trim()) queueSearchTimer = window.setTimeout(() => void runQueueSearch(query), 250);
  }
  if (target.id === "search-input") {
    const value = (target as HTMLInputElement).value;
    setState({ searchQuery: value });
    window.clearTimeout(searchTimer);
    window.clearTimeout(suggestTimer);
    if (!value.trim()) {
      setState({ searchResults: [], searchLibrary: [], searchSuggestions: [] });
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
let queueSearchTimer = 0;
let queueSearchSeq = 0;

/**
 * The queue drawer's "Add songs" field: the library's songs that match what is typed. Only the
 * newest search writes its answer, and only while its words are still the ones in the field.
 */
async function runQueueSearch(query: string): Promise<void> {
  if (!isReachable()) return;
  const seq = ++queueSearchSeq;
  const held = () => getState().queueSearch;
  setState({ queueSearch: { ...held(), loading: true } });
  try {
    const { tracks } = await api.tracks({ q: query.trim(), limit: 12 });
    if (seq === queueSearchSeq && held().query.trim() === query.trim()) setState({ queueSearch: { ...held(), results: tracks } });
  } catch (err) {
    // offline: the drawer says adding needs the server
    if (!isNetworkError(err)) toast(`Search failed: ${(err as Error).message}`, "error");
  } finally {
    if (seq === queueSearchSeq) setState({ queueSearch: { ...held(), loading: false } });
  }
}

/** The library's own songs for the search box: from the server, or without it from what this device knows. */
async function runLibrarySearch(query: string): Promise<void> {
  try {
    const tracks = await searchLibrary(query, 8);
    if (getState().searchQuery.trim() === query.trim()) setState({ searchLibrary: tracks });
  } catch (err) {
    console.warn("[mousa] could not search the library:", (err as Error).message);
  }
}

async function runSearch(query: string): Promise<void> {
  void runLibrarySearch(query);
  // (the results below say that this half needs the server)
  if (!isReachable()) return;
  setState({ searchLoading: true });
  try {
    const { results } = await api.search(query, 20);
    if (getState().searchQuery.trim() === query.trim()) setState({ searchResults: results });
  } catch (err) {
    // offline: the banner already says why nothing comes back
    if (!isNetworkError(err)) toast(`Search failed: ${(err as Error).message}`, "error");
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
  command("seek", () => api.seek(target), () => localPlayer.seek(target));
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
  // the tips' own keys: arrows turn their pages, Escape closes them
  if (tipsOpen()) return;

  // Escape first: it has to close a dialog even while one of its fields has focus
  if (event.key === "Escape") {
    // the playlist's search, the queue's "Add songs": emptied first, a second Escape closes
    if (target instanceof HTMLInputElement && (target.id === "playlist-filter" || target.id === "queue-add-input") && target.value) {
      event.preventDefault();
      target.value = "";
      target.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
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
        target.id === "device-name-input"
          ? document.querySelector('[data-action="save-device-name"]')
          : target.id === "import-url"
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
    // offline, the player keys drive the local transport (local-player.ts)
    case " ":
      // tabbed to a button or a link: space presses that
      if (keyboardFocus(target)) return;
      event.preventDefault();
      audio.prime();
      // playing: the sound stops at once, then the server hears where (as the pause button)
      if (getState().player?.isPlaying) mediaCommands.pause();
      else mediaCommands.play();
      break;
    case "ArrowRight":
      event.preventDefault();
      audio.prime();
      stepTrack(1);
      break;
    case "ArrowLeft":
      event.preventDefault();
      audio.prime();
      stepTrack(-1);
      break;
    case "ArrowUp":
    case "ArrowDown": {
      event.preventDefault();
      // from a level set offline and not sent yet, if there is one
      const level = audio.pendingVolumeLevel ?? getState().player?.volume ?? 0.8;
      const volume = Math.max(0, Math.min(1, level + (event.key === "ArrowUp" ? 0.05 : -0.05)));
      // offline the engine keeps it and sends it once the server answers
      command("volume", () => api.volume(volume), () => audio.setVolume(volume));
      break;
    }
    case "m":
      command("mute", () => api.setMuted(!(getState().player?.muted ?? false)), localPlayer.toggleMute);
      break;
    case "s":
      command("shuffle", () => api.shuffle(!(getState().player?.shuffle ?? false)));
      break;
    case "r": {
      const current = getState().player?.repeat ?? "off";
      command("repeat", () => api.repeat(current === "off" ? "all" : current === "all" ? "one" : "off"), localPlayer.cycleRepeat);
      break;
    }
    case "q":
      setState({ queueOpen: !getState().queueOpen });
      break;
    case "/":
      event.preventDefault();
      openSearch();
      break;
  }
});

// ---------------------------------------------------------------- drag reorder

// the queue drawer's upcoming songs: dragged to another place among themselves
installRowDrag({
  host: document.getElementById("queue") as HTMLElement,
  rows: ".queue-row.upcoming",
  scroller: () => document.querySelector<HTMLElement>("#queue .drawer-body"),
  hold: holdQueue,
  send: (row, before) =>
    guard("Move", () =>
      playerCall(
        // (both QueueItem.index, in play order)
        () => api.queueMove(Number(row.dataset.index), before ? Number(before.dataset.index) : null, Number(row.dataset.track)),
        localPlayer.needsServer,
      ),
    ),
});

// a playlist's songs, in its own order (not sorted, not filtered, not someone else's)
installRowDrag({
  host: document.getElementById("view") as HTMLElement,
  rows: ".track-list[data-playlist-id] > .track-row.draggable",
  scroller: () => document.getElementById("view"),
  send: (row, before) =>
    guard("reorder", async () => {
      const open = getState().currentPlaylist;
      if (!open) return;
      const dragged = Number(row.dataset.trackId);
      const ids = open.tracks.map((track) => track.id).filter((trackId) => trackId !== dragged);
      const at = before ? ids.indexOf(Number(before.dataset.trackId)) : ids.length;
      ids.splice(at === -1 ? ids.length : at, 0, dragged);
      try {
        if (!isReachable()) return localPlayer.needsServer();
        await api.reorderPlaylist(open.playlist.id, ids);
      } finally {
        // the row was moved by hand: draw the list as it is now, moved or not
        invalidateView();
        await openPlaylist(open.playlist.id);
      }
    }),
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
      <button class="btn small primary" data-action="token-prompt">${icon("key")}<span>Enter the token</span></button>`;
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

const UNREACHABLE_NOTICE = "Can't reach the server — retrying…";
/** How long the start waits for /api/me before going on as the account cached on this device. */
const BOOT_GRACE_MS = 3000;

/**
 * Ask the server who we are, before anything else. True when it answered — or, offline, when
 * refreshAccount() took the account it last confirmed from the cache; false when it answered
 * with an error (a 401 for the server token, a broken server), which the sign-in page deals
 * with. A NetworkError with nothing cached is no answer at all: the sign-in page comes up
 * saying the server cannot be reached, and this waits for connectivity.ts to find it again
 * and asks once more — the page then becomes the real sign-in page, or the app.
 */
async function identify(): Promise<boolean> {
  let waiting = false;
  for (;;) {
    try {
      await refreshAccountOrCached(BOOT_GRACE_MS);
    } catch (err) {
      if (!isNetworkError(err)) return false;
      if (!waiting) {
        waiting = true;
        document.body.dataset.auth = "gate";
        renderSignInPage("signin", gateNeedsToken, UNREACHABLE_NOTICE);
      }
      await serverReachable();
      continue;
    }
    if (waiting) {
      // whatever comes next draws its own page
      document.body.dataset.auth = "pending";
      const page = document.getElementById("gate");
      if (page) page.innerHTML = "";
    }
    return true;
  }
}

/** Resolves once connectivity.ts finds the server reachable (it probes with backoff meanwhile). */
function serverReachable(): Promise<void> {
  return new Promise((resolve) => {
    const stop = onReachabilityChange((reachable) => {
      if (!reachable) return;
      stop();
      resolve();
    });
    // marked reachable already (another request got through meanwhile): check it now
    if (isReachable()) {
      void probeNow().then((reachable) => {
        if (!reachable) return;
        stop();
        resolve();
      });
    }
  });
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
  // A 401 can race a sign-in made in another tab: only leave if we really are signed out —
  // on the server's word. Offline refreshAccount() answers from the cache, or throws a
  // NetworkError with none; neither is "signed out", and reloading into a sign-in page that
  // cannot work offline would only lock the person out of their downloaded music.
  let still: Account | null;
  try {
    still = await refreshAccount();
  } catch (err) {
    if (isNetworkError(err)) {
      leavingForSignIn = false;
      return;
    }
    still = null;
  }
  if (still && !still.isAnonymous) {
    leavingForSignIn = false;
    return;
  }
  audio.reset();
  updateMediaSession(null, 0);
  // signed out (here, in another tab, or expired): the device forgets the account before the
  // reload — its snapshots, the cached /api/me, the offline manifest. Downloaded audio stays.
  const leaving = deviceAccount;
  useDeviceAccount(null);
  forgetCachedAccount();
  forgetTheme();
  if (leaving) await localDb.deleteSnapshots(leaving);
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

/**
 * Follow the server's reachability: `reachable` in the state (the offline banner draws from
 * it), and when the server answers again, catch up on whatever changed meanwhile — the account
 * (the session may have ended while we ran on the cached one), Home, history, playlists (and
 * the open one), the library, downloads, the offline manifest, and the player. live.ts
 * reopens its stream by itself on regain.
 */
function followConnectivity(): void {
  setState({ reachable: isReachable() });
  onReachabilityChange((reachable) => {
    setState({ reachable });
    if (!reachable) return;
    void refreshAccount().catch(() => null);
    // theme edits made without the server go now; then the account's own, in case it changed
    flushTheme();
    void guard("theme", loadTheme);
    void guard("home", refreshHome);
    if (getState().view === "discover") refreshDiscoverPage();
    void guard("recent", refreshRecent);
    void guard("playlists", refreshPlaylistData);
    // the stream reopening right after needs no second look (checkForChangesElsewhere)
    elsewhereCheckedAt = Date.now();
    void guard("library", refreshLibrary);
    void guard("downloads", refreshDownloads);
    requestSync("reconnect");
    void catchUpPlayer();
  });
}

// ---------------------------------------------------------------- start

void (async () => {
  // first: everything below may find the server out of reach, and has to be able to say so
  startConnectivity();
  // what the audio engine decides, kept (and sent to the server's log) to explain a stop later
  startPlaybackLog();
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
  // Offline, the account it last confirmed comes from the cache; with none, identify() waits
  // for the server. If it answers with an error, the sign-in page is the safe answer:
  // nothing works signed out.
  const known = await identify();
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

  // this account's snapshots and downloads, before anything is read: bootstrap draws from them
  useDeviceAccount(currentAccount()?.id ?? null);
  followConnectivity();
  const player = await bootstrap();
  accountId = currentAccount()?.id ?? null;
  void guard("theme", loadTheme);
  // ---- friends & sharing ---- (the nav badge counts waiting requests)
  watchFriendsAccount();
  void guard("friends", loadFriends);
  // ---- song gifts ---- (the badges and the title count unopened ones; one that came while
  // the app was closed is announced once)
  installGifts({
    playTrack: (track) => {
      if (track.missing) {
        toast(MISSING_MESSAGE, "error");
        return;
      }
      audio.prime();
      void guard("play", () =>
        startPlayback({ tracks: [track], startIndex: 0, context: null, offline: () => localPlayer.playTracks([track], track.id, null) }),
      );
    },
  });
  void guard("messages", catchUpGifts);
  // the server's late answer to /api/me named another account than the cached one we started as
  // (signed out altogether: returnToSignIn() is already on it)
  if (accountId !== deviceAccount) {
    if (!leavingForSignIn) void switchAccount();
  } else if (player) {
    applyPlayer(player);
  }
  showConfigHint();
  // the app opens on Discover: its shelves and Rewind card (bootstrap read the rest)
  if (getState().view === "discover") refreshDiscoverPage();
  startLive({
    state: applyPlayer,
    clock: applyClock,
    devices: (devices) => setState({ devices }),
    // a phone that is not playing lets its stream go in the background (see live.ts)
    idle: () => handheld && audio.el.paused,
    hello: noteServerBuild,
    // a friend request came in (or was answered): the nav badge and the Friends page follow
    friends: () => void guard("friends", friendsChanged),
    // a song came in, or one I sent was opened or reacted to: the banner / a toast says so
    gifts: (event) => void guard("messages", () => giftsEvent(event)),
    // frames were missed while the stream was down: the whole state, once — and whatever
    // other devices changed meanwhile
    reopened: () => {
      void catchUpPlayer();
      checkForChangesElsewhere();
      void guard("friends", loadFriends);
      void guard("messages", catchUpGifts);
    },
  });
  followChangesElsewhere();
  startProgressLoop();
  void pollDownloads();
  startImportPolling();
  // someone new: a few tips, once the page has settled
  window.setTimeout(offerTips, 1500);
  // a few times a second, so a whole-second countdown never shows a second late
  window.setInterval(tickCountdowns, 250);
  if (spotifyReturn) {
    // the Import view is where the connection shows (and where it failed)
    setState({ view: "import" });
    void refreshSpotify();
  }
  render(getState());
})();
