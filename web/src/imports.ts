/**
 * Whole-playlist imports on the client: the jobs poll, the actions on a job, its review list
 * and Connect Spotify. This module only moves data in and out of the store; import-view.ts
 * draws it.
 *
 * A long playlist is imported by a background job on the server, a batch at a time (see
 * README → Whole playlists). There is no event stream for jobs, so the client polls
 * GET /api/import/jobs: every few seconds while the Import view is on screen or a job is
 * still working, slowly otherwise, and not at all while the page is hidden or nobody is
 * signed in. The same poll tells the sidebar when a job's playlist grew.
 */
import { api, ApiError, isNetworkError, spotifyConnectUrl, type ImportJob, type ImportTrackFilter } from "./api.ts";
import { currentAccount } from "./account.ts";
import { getState, refreshPlaylistData, setState, toast, type ImportFile } from "./store.ts";

/** While the Import view is open or a job is working. */
export const POLL_FAST_MS = 3_000;
/** Otherwise: enough to notice a job started on another device. */
export const POLL_SLOW_MS = 30_000;
/** Review items per page: a 1,500-track job can have hundreds. */
export const REVIEW_PAGE = 25;
/** Exportify CSVs of long playlists run to a few MB; anything this big is not one. */
const MAX_FILE_BYTES = 25 * 1024 * 1024;

// ---------------------------------------------------------------- per-item UI memory

/**
 * What the reviewer has typed into each "YouTube link or id" box, and which items have
 * their extra candidates expanded. Kept outside the DOM, so a refreshed review page puts
 * both back instead of wiping them.
 */
export const manualIds = new Map<string, string>();
export const openCandidates = new Set<string>();
export const itemKey = (jobId: number, position: number) => `${jobId}:${position}`;
/** Picks in flight, so a double tap does not send two. */
const picking = new Set<string>();

// ---------------------------------------------------------------- job helpers

/** Still doing something worth watching closely: matching, waiting for its next batch, or downloading. */
export function jobWorking(job: ImportJob): boolean {
  return job.status === "running" || job.status === "waiting" || job.pendingDownloads > 0;
}

/** The server lets a job go (DELETE) only once it is finished. */
export function jobRemovable(job: ImportJob): boolean {
  return job.status === "done" || job.status === "canceled" || job.status === "error";
}

/** The Spotify id in an open.spotify.com link (or spotify: URI), to tell whether a playlist is already importing. */
export function spotifyIdOf(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = /(?:playlist|album|track)[/:]([A-Za-z0-9]{10,})/.exec(url);
  return match?.[1] ?? null;
}

/** The active job importing this Spotify link, if any. */
export function activeJobFor(url: string): ImportJob | null {
  const id = spotifyIdOf(url);
  if (!id) return null;
  return (
    getState().importJobs.find(
      (job) => (job.status === "running" || job.status === "waiting" || job.status === "paused") && spotifyIdOf(job.sourceUrl) === id,
    ) ?? null
  );
}

/** Put a job the server just answered with into the list (newest first), replacing its old copy. */
function upsertJob(job: ImportJob): void {
  const jobs = getState().importJobs;
  const at = jobs.findIndex((j) => j.id === job.id);
  const next = at === -1 ? [job, ...jobs] : jobs.map((j) => (j.id === job.id ? job : j));
  if (at === -1) next.sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
  setState({ importJobs: next });
}

function dropJob(id: number): void {
  const state = getState();
  const patch: Parameters<typeof setState>[0] = { importJobs: state.importJobs.filter((j) => j.id !== id) };
  if (state.importReview?.jobId === id) patch.importReview = null;
  if (state.importExtend?.jobId === id) patch.importExtend = null;
  if (state.importFocus === id) patch.importFocus = null;
  setState(patch);
}

// ---------------------------------------------------------------- errors

/** What a failed call should say, plus what has to be re-read because of it. */
function explain(err: unknown): string {
  if (!(err instanceof ApiError)) return (err as Error)?.message ?? String(err);
  switch (err.code) {
    case "spotify_not_connected":
      // the link is gone (revoked) or never existed: the section has to say so
      void refreshSpotify();
      return err.message;
    case "not_allowlisted":
      return /user management/i.test(err.message)
        ? err.message
        : `${err.message} — ask the Spotify app's owner to add your Spotify email under User Management (max 5 users)`;
    case "spotify_error":
      return `Spotify: ${err.message}`;
    default:
      return err.message;
  }
}

/** Run a job action; a job that is gone (404) leaves the list instead of erroring forever. */
async function attempt<T>(label: string, jobId: number | null, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiError && err.status === 404 && jobId !== null) {
      dropJob(jobId);
      toast(`${label}: that import no longer exists`, "error");
      void pollJobs();
      return null;
    }
    // offline: the banner already says so (as guard() in store.ts)
    if (!isNetworkError(err)) toast(`${label}: ${explain(err)}`, "error");
    return null;
  }
}

// ---------------------------------------------------------------- polling

let timer: ReturnType<typeof setTimeout> | null = null;
let inFlight = false;
let again = false;
/** Each job's `placed` at the previous poll; null until a first poll has looked. */
let lastPlaced: Map<number, number> | null = null;

/** Only a visible page with someone signed in (or a guest, where guests exist) polls. */
function mayPoll(): boolean {
  return document.body.dataset.auth === "app" && document.visibilityState === "visible" && currentAccount() !== null;
}

export function pollInterval(): number {
  const state = getState();
  return state.view === "import" || state.importJobs.some(jobWorking) ? POLL_FAST_MS : POLL_SLOW_MS;
}

function schedule(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!mayPoll()) return;
  timer = setTimeout(() => {
    timer = null;
    void pollJobs();
  }, pollInterval());
}

/** Read the jobs now (and then keep polling at the pace the answer calls for). */
export async function pollJobs(): Promise<void> {
  if (inFlight) {
    again = true;
    return;
  }
  if (timer) clearTimeout(timer);
  timer = null;
  if (!mayPoll()) return;
  inFlight = true;
  try {
    const { jobs } = await api.importJobs();
    applyJobs(jobs);
  } catch {
    // a failed poll is retried at the next one; a lost session is handled by api.ts
  } finally {
    inFlight = false;
  }
  if (again) {
    again = false;
    return pollJobs();
  }
  schedule();
}

function applyJobs(jobs: ImportJob[]): void {
  const state = getState();
  const before = state.importJobs;
  if (!state.importJobsLoaded || JSON.stringify(jobs) !== JSON.stringify(before)) {
    setState({ importJobs: jobs, importJobsLoaded: true });
  }

  // A job's playlist grows as its downloads land (and a new job's playlist appears): the
  // sidebar counts and an open playlist follow, through the one refresh that does both.
  const placed = new Map(jobs.map((job) => [job.id, job.counts.placed]));
  const grew = lastPlaced !== null && jobs.some((job) => lastPlaced?.get(job.id) !== job.counts.placed);
  lastPlaced = placed;
  if (grew) void refreshPlaylistData().catch(() => undefined);

  // the open review page follows the counts it lists
  const review = state.importReview;
  if (review && !review.loading) {
    const was = before.find((j) => j.id === review.jobId);
    const now = jobs.find((j) => j.id === review.jobId);
    if (!now) {
      setState({ importReview: null });
    } else if (was && reviewCount(was, review.tab) !== reviewCount(now, review.tab)) {
      void loadReview(undefined, true);
    }
  }
}

function reviewCount(job: ImportJob, tab: "review" | "failed"): number {
  return tab === "review" ? job.counts.review + job.counts.unmatched : job.downloadsFailed;
}

/** Signed out, or another account: nothing of the old account's imports may linger. */
export function resetImports(): void {
  lastPlaced = null;
  manualIds.clear();
  openCandidates.clear();
  setState({
    importJobs: [],
    importJobsLoaded: false,
    importFocus: null,
    importReview: null,
    importExtend: null,
    importExtendText: "",
    importNotes: {},
    spotify: null,
    spotifyError: null,
    spotifyPlaylists: null,
  });
}

let started = false;

/** Begin polling (once the app is up), and follow the page's visibility. */
export function startImportPolling(): void {
  if (started) return;
  started = true;
  document.addEventListener("visibilitychange", () => {
    // hidden: the pending poll is dropped at once; visible again: catch up now
    if (document.visibilityState === "visible") void pollJobs();
    else if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  });
  void pollJobs();
}

/** The Import view came on screen: fresh jobs at once, and whether Spotify is (still) linked. */
export function importViewShown(): void {
  void pollJobs();
  void refreshSpotify();
}

/** The view changed away: the next poll runs at the slower pace unless a job is working. */
export function importViewHidden(): void {
  if (timer && !inFlight) schedule();
}

// ---------------------------------------------------------------- starting a job

/** "Road_Trip.csv" → "Road Trip": Exportify names its files after the playlist. */
function nameFromFile(file: ImportFile | null): string {
  if (!file) return "";
  return file.name
    .replace(/\.(csv|json|txt)$/i, "")
    .replace(/[_]+/g, " ")
    .trim();
}

type StartSource =
  | { kind: "url" }
  | { kind: "text" }
  | { kind: "liked" }
  | { kind: "playlist"; url: string; key: string }
  | { kind: "youtube-playlist"; id: string; key: string };

/** Start an import; the job's id, or null when nothing started (a missing field, an error already toasted). */
export async function startImport(source: StartSource): Promise<number | null> {
  const state = getState();
  if (state.importBusy) return null;
  let payload: { url?: string; text?: string; name?: string; likedSongs?: true; youtubePlaylistId?: string };
  let busy: string;
  switch (source.kind) {
    case "url": {
      const url = state.importUrl.trim();
      if (!url) {
        toast("Paste a Spotify playlist, album or track link first", "error");
        return null;
      }
      payload = { url };
      busy = "url";
      break;
    }
    case "text": {
      const text = state.importFile?.text ?? state.importText;
      if (!text.trim()) {
        toast("Paste the CSV, or choose the exported file, first", "error");
        return null;
      }
      const name = state.importName.trim() || nameFromFile(state.importFile);
      payload = { text, ...(name ? { name } : {}) };
      busy = "text";
      break;
    }
    case "liked":
      payload = { likedSongs: true };
      busy = "liked";
      break;
    case "playlist":
      payload = { url: source.url };
      busy = source.key;
      break;
    case "youtube-playlist":
      payload = { youtubePlaylistId: source.id };
      busy = source.key;
      break;
  }

  setState({ importBusy: busy });
  const result = await attempt("Import", null, () => api.createImportJob(payload)).finally(() => setState({ importBusy: null }));
  if (!result) return null;
  const { job, existing, upgraded, added } = result;
  upsertJob(job);
  setState({ importFocus: job.id });
  if (upgraded) {
    toast(`“${job.name}” now imports the whole playlist: ${added} more track${added === 1 ? "" : "s"}`, "ok");
    if (source.kind === "url") setState({ importUrl: "" });
  } else if (existing) {
    toast(`“${job.name}” is already being imported — here it is`, "info");
  } else {
    toast(
      `Importing “${job.name}”: ${job.total} track${job.total === 1 ? "" : "s"}, matched ${job.batchSize} at a time`,
      "ok",
    );
    // the form has done its job; the next import starts from an empty one
    if (source.kind === "url") setState({ importUrl: "" });
    if (source.kind === "text") setState({ importText: "", importFile: null, importName: "" });
  }
  // the job's playlist exists now (created, or reused from an earlier import of the link)
  void refreshPlaylistData().catch(() => undefined);
  void pollJobs();
  return job.id;
}

/** Read a chosen file as text (an Exportify CSV of a long playlist is a few MB). */
export async function readImportFile(input: HTMLInputElement): Promise<ImportFile | null> {
  const file = input.files?.[0];
  if (!file) return null;
  if (file.size > MAX_FILE_BYTES) {
    toast(`${file.name} is ${Math.round(file.size / 1024 / 1024)} MB — that is not an Exportify export`, "error");
    return null;
  }
  try {
    return { name: file.name, size: file.size, text: await file.text() };
  } catch (err) {
    toast(`Could not read ${file.name}: ${(err as Error).message}`, "error");
    return null;
  }
}

// ---------------------------------------------------------------- job actions

export async function jobAction(id: number, action: "pause" | "resume" | "cancel" | "remove"): Promise<void> {
  const job = getState().importJobs.find((j) => j.id === id);
  const labels = { pause: "Pause", resume: "Resume", cancel: "Cancel", remove: "Remove" } as const;
  if (action === "cancel") {
    const ok = window.confirm(
      `Stop importing “${job?.name ?? "this playlist"}”? Tracks already queued still arrive; the rest are not matched.`,
    );
    if (!ok) return;
  }
  if (action === "remove") {
    const done = await attempt(labels.remove, id, () => api.deleteImportJob(id));
    if (!done) return;
    dropJob(id);
    toast(`Removed “${job?.name ?? "the import"}” from the list — its playlist stays`, "info");
    return;
  }
  const result = await attempt(labels[action], id, () => api.importJobAction(id, action));
  if (!result) return;
  upsertJob(result.job);
  void pollJobs();
}

export function focusJob(id: number): void {
  setState({ importFocus: id, view: "import" });
}

// ---------------------------------------------------------------- review

/** Open a job's review list on a tab; `toggle`: the same button again closes it. */
export async function openReview(jobId: number, tab: "review" | "failed", toggle = true): Promise<void> {
  const current = getState().importReview;
  if (current && current.jobId === jobId && current.tab === tab) {
    if (toggle) setState({ importReview: null });
    return;
  }
  setState({ importReview: { jobId, tab, offset: 0, tracks: [], total: 0, loading: true, error: null } });
  await loadReview(0);
}

export function closeReview(): void {
  setState({ importReview: null });
}

/** Load a page of the open review list. `quiet`: a background refresh that keeps the page on screen. */
export async function loadReview(offset?: number, quiet = false): Promise<void> {
  const review = getState().importReview;
  if (!review) return;
  const at = Math.max(0, offset ?? review.offset);
  if (!quiet) setState({ importReview: { ...review, offset: at, loading: true, error: null } });
  try {
    const res = await api.importJob(review.jobId, review.tab, at, REVIEW_PAGE);
    const now = getState().importReview;
    if (!now || now.jobId !== review.jobId || now.tab !== review.tab) return; // the reviewer moved on
    // the last item of the last page was just settled: show the page before it
    if (res.tracks.length === 0 && at > 0 && res.tracksTotal > 0) {
      await loadReview(Math.floor((res.tracksTotal - 1) / REVIEW_PAGE) * REVIEW_PAGE, quiet);
      return;
    }
    const same =
      now.offset === at && !now.loading && now.total === res.tracksTotal && JSON.stringify(now.tracks) === JSON.stringify(res.tracks);
    if (!same) setState({ importReview: { ...now, offset: at, tracks: res.tracks, total: res.tracksTotal, loading: false, error: null } });
    upsertJob(res.job);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      dropJob(review.jobId);
      void pollJobs();
      return;
    }
    const now = getState().importReview;
    if (now && now.jobId === review.jobId && now.tab === review.tab) {
      setState({ importReview: { ...now, loading: false, error: explain(err) } });
    }
  }
}

/**
 * The 11-character video id in anything a person would paste: a bare id, youtu.be/…,
 * youtube.com/watch?v=…, music.youtube.com, /shorts/, /embed/, /live/.
 */
export function youtubeIdOf(input: string): string | null {
  const text = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(text)) return text;
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^(www\.|m\.|music\.)/, "");
  let id: string | null = null;
  if (host === "youtu.be") id = url.pathname.split("/")[1] ?? null;
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    id = url.searchParams.get("v") ?? /^\/(?:shorts|embed|live|v)\/([^/?#]+)/.exec(url.pathname)?.[1] ?? null;
  }
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

export async function pickTrack(jobId: number, position: number, choice: { videoId: string } | { skip: true }): Promise<void> {
  const key = itemKey(jobId, position);
  if (picking.has(key)) return;
  picking.add(key);
  try {
    const label = "skip" in choice ? "Skip" : "Pick";
    const result = await attempt(label, jobId, () => api.pickImportTrack(jobId, { position, ...choice }));
    if (!result) return;
    manualIds.delete(key);
    openCandidates.delete(key);
    upsertJob(result.job);
    const track = result.track;
    if ("skip" in choice) toast(`Skipped “${track.title}”`, "info");
    else {
      const what = track.match?.title ?? choice.videoId;
      toast(
        track.status === "already-in-library"
          ? `“${track.title}”: already in your library — it goes straight into the playlist`
          : `“${track.title}”: downloading “${what}”`,
        "ok",
      );
    }
    await loadReview(undefined, true);
  } finally {
    picking.delete(key);
  }
}

export function pickManual(jobId: number, position: number, typed?: string): void {
  const value = typed ?? manualIds.get(itemKey(jobId, position)) ?? "";
  if (!value.trim()) {
    toast("Paste a YouTube link or video id first", "error");
    return;
  }
  const videoId = youtubeIdOf(value);
  if (!videoId) {
    toast("That does not look like a YouTube link or an 11-character video id", "error");
    return;
  }
  void pickTrack(jobId, position, { videoId });
}

// ---------------------------------------------------------------- add the rest

export function openExtend(jobId: number): void {
  const current = getState().importExtend;
  if (current?.jobId === jobId) return;
  setState({ importExtend: { jobId, file: null, busy: false }, importExtendText: "" });
}

export function closeExtend(): void {
  setState({ importExtend: null, importExtendText: "" });
}

export async function extendJob(jobId: number): Promise<void> {
  const state = getState();
  const form = state.importExtend;
  if (!form || form.jobId !== jobId || form.busy) return;
  const text = form.file?.text ?? state.importExtendText;
  if (!text.trim()) {
    toast("Paste the Exportify CSV of this playlist, or choose the file, first", "error");
    return;
  }
  setState({ importExtend: { ...form, busy: true } });
  const result = await attempt("Add the rest", jobId, () => api.extendImportJob(jobId, text));
  const after = getState().importExtend;
  if (!result) {
    if (after?.jobId === jobId) setState({ importExtend: { ...after, busy: false } });
    return;
  }
  upsertJob(result.job);
  const added = result.added;
  const note = added > 0 ? `Added ${added} more track${added === 1 ? "" : "s"} from the CSV` : "That list had nothing past the tracks already here";
  setState({ importExtend: null, importExtendText: "", importNotes: { ...getState().importNotes, [jobId]: note } });
  toast(added > 0 ? `${note} — matching carries on` : note, added > 0 ? "ok" : "info");
  void pollJobs();
}

// ---------------------------------------------------------------- Connect Spotify

let spotifyLoading = false;

/**
 * Re-read whether Spotify is set up and linked (cheap: no call to Spotify). A linked
 * account's playlists are read the first time, for a different Spotify account, or when
 * asked to (`reload`: the Refresh button).
 */
export async function refreshSpotify(reload = false): Promise<void> {
  if (spotifyLoading) return;
  spotifyLoading = true;
  try {
    const before = getState().spotify;
    const status = await api.spotifyStatus();
    if (JSON.stringify(status) !== JSON.stringify(before) || getState().spotifyError) setState({ spotify: status, spotifyError: null });
    const guest = currentAccount()?.isAnonymous === true;
    if (!status.connected || guest) {
      if (getState().spotifyPlaylists) setState({ spotifyPlaylists: null });
    } else if (reload || !getState().spotifyPlaylists || before?.spotifyUserId !== status.spotifyUserId) {
      await loadSpotifyPlaylists(0);
    }
  } catch (err) {
    setState({ spotifyError: explain(err) });
  } finally {
    spotifyLoading = false;
  }
}

export async function loadSpotifyPlaylists(offset = 0): Promise<void> {
  const previous = getState().spotifyPlaylists;
  const keep = offset > 0 && previous ? previous : null;
  setState({
    spotifyPlaylists: {
      items: keep?.items ?? [],
      total: keep?.total ?? 0,
      likedSongs: keep?.likedSongs ?? null,
      loading: true,
      error: null,
    },
  });
  try {
    const page = await api.spotifyPlaylists(offset, 50);
    const items = keep ? [...keep.items, ...page.playlists.filter((p) => !keep.items.some((k) => k.id === p.id))] : page.playlists;
    setState({ spotifyPlaylists: { items, total: page.total, likedSongs: page.likedSongs, loading: false, error: null } });
  } catch (err) {
    const message = explain(err);
    const now = getState().spotifyPlaylists;
    setState({
      spotifyPlaylists: {
        items: now?.items ?? [],
        total: now?.total ?? 0,
        likedSongs: now?.likedSongs ?? null,
        loading: false,
        error: message,
      },
    });
  }
}

/** A top-level navigation: Spotify's consent page, then back to /?spotify=connected. */
export function connectSpotify(): void {
  window.location.assign(spotifyConnectUrl());
}

export async function disconnectSpotify(): Promise<void> {
  try {
    await api.spotifyDisconnect();
  } catch (err) {
    toast(`Disconnect: ${explain(err)}`, "error");
    return;
  }
  const status = getState().spotify;
  setState({
    spotify: status ? { ...status, connected: false, displayName: null, spotifyUserId: null } : status,
    spotifyPlaylists: null,
  });
  toast("Spotify disconnected — its tokens are gone from this server", "info");
}

const CALLBACK_ERRORS: Record<string, string> = {
  denied: "Spotify sign-in was cancelled — nothing was connected.",
  not_allowlisted:
    "Spotify refused this account: ask the Spotify app's owner to add your Spotify email under User Management (max 5 users).",
  state_mismatch: "That Spotify sign-in expired or was already used — press Connect Spotify again.",
  exchange_failed:
    "Spotify did not complete the sign-in. Try again; if it keeps failing, check SPOTIFY_CLIENT_ID and the redirect URI registered for the app.",
  not_configured: "Connect Spotify is not set up on this server (SPOTIFY_CLIENT_ID is missing).",
  sign_in_required: "Sign in to mousa with your account before connecting Spotify.",
};

/**
 * Back from Spotify's consent page: `?spotify=connected` or `?spotify_error=<code>`. Read once
 * and stripped from the address, so a reload does not say it again.
 */
export function consumeSpotifyReturn(): { text: string; kind: "ok" | "error" } | null {
  const url = new URL(window.location.href);
  const connected = url.searchParams.get("spotify");
  const code = url.searchParams.get("spotify_error");
  if (connected === null && code === null) return null;
  url.searchParams.delete("spotify");
  url.searchParams.delete("spotify_error");
  window.history.replaceState({}, "", url.toString());
  if (code) return { text: CALLBACK_ERRORS[code] ?? `Connecting Spotify failed (${code}).`, kind: "error" };
  return { text: "Spotify connected — your playlists are listed under Import", kind: "ok" };
}
