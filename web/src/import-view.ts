/**
 * The Import view: the start form, the import jobs and Connect Spotify.
 *
 * It is drawn differently from the other views. Those are one HTML string rebuilt when
 * their data changes; this one changes every few seconds (the jobs poll) while people type
 * into it, choose files and expand candidate lists. So the view is a fixed skeleton of
 * regions, each region is redrawn only when ITS state changes, every job is its own keyed
 * card whose parts are redrawn separately, and nothing a person types is part of any
 * region's markup — typed values are put back into the fields after a redraw. A poll that
 * moves a progress bar therefore never touches a half-typed CSV, an open candidate list, a
 * chosen file or the caret in a "YouTube link" box; the countdowns tick by themselves.
 */
import type { SearchResult } from "../../server/src/types.ts";
import type { ImportJob, ImportJobTrack } from "./api.ts";
import { currentAccount } from "./account.ts";
import { activeJobFor, itemKey, jobRemovable, manualIds, openCandidates, REVIEW_PAGE } from "./imports.ts";
import { getState, type AppState, type StateKey } from "./store.ts";
import { esc, fmtBytes, fmtDuration, icon, setHtml } from "./ui.ts";

/** The view's fixed frame. It never depends on state, so redrawing the view leaves the regions alone. */
export function renderImportSkeleton(): string {
  return `
    <header class="view-head">
      <div>
        <h1>Copy a Spotify playlist</h1>
        <p class="muted">
          Paste a link, pick one of your Spotify playlists, or upload an Exportify CSV. mousa finds each track on
          YouTube a batch at a time and fills a playlist in the same order — a long one keeps going in the background.
        </p>
      </div>
    </header>
    <section id="import-form" class="import-start"></section>
    <section id="import-jobs" class="import-jobs"></section>
    <section id="import-connect" class="import-connect"></section>`;
}

const FORM_DEPS: StateKey[] = ["importBusy", "importFile", "health"];
const JOBS_DEPS: StateKey[] = [
  "importJobs",
  "importJobsLoaded",
  "importFocus",
  "importExtend",
  "importReview",
  "importNotes",
  "importBusy",
  "spotify",
];
/** Values people type, kept in state: never part of any markup, put into the fields instead. */
const TYPED_KEYS: StateKey[] = ["importUrl", "importText", "importName"];
const CONNECT_DEPS: StateKey[] = ["spotify", "spotifyError", "spotifyPlaylists", "importJobs", "importBusy"];

/**
 * Redraw the regions whose state changed (all of them when `changed` is absent: the view
 * was just drawn). Returns whether any markup was rewritten, so focus can be restored.
 */
export function renderImportRegions(state: AppState, changed?: ReadonlySet<StateKey>): boolean {
  const has = (keys: StateKey[]) => !changed || keys.some((key) => changed.has(key));
  let rewrote = false;

  const form = document.getElementById("import-form");
  if (form && has(FORM_DEPS) && setHtml(form, formHtml(state))) {
    fillFields(form, state);
    rewrote = true;
  } else if (form && changed && TYPED_KEYS.some((key) => changed.has(key))) {
    // typing changes these too, and then the field already holds the value (a no-op); when
    // the code changes them — a started import clears its form — the field follows
    fillFields(form, state);
  }
  const jobs = document.getElementById("import-jobs");
  if (jobs && has(JOBS_DEPS)) rewrote = renderJobs(jobs, state) || rewrote;
  if (jobs && changed?.has("importExtendText")) jobs.querySelectorAll(".ij-callout").forEach((callout) => fillFields(callout, state));
  const connect = document.getElementById("import-connect");
  if (connect && has(CONNECT_DEPS)) rewrote = setHtml(connect, connectHtml(state)) || rewrote;

  bringIntoView(state);
  return rewrote;
}

/** Put typed values back into the fields of a region that was just rebuilt. */
function fillFields(root: Element, state: AppState): void {
  root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("[data-bind]").forEach((field) => {
    const bind = field.dataset.bind ?? "";
    let value = "";
    if (bind === "importUrl" || bind === "importText" || bind === "importName" || bind === "importExtendText") value = state[bind];
    else if (bind.startsWith("manual:")) value = manualIds.get(bind.slice("manual:".length)) ?? "";
    if (field.value !== value) field.value = value;
  });
}

let scrolledTo: number | null = null;
let reviewAt = "";

/** A job just started (or found already running) scrolls into view once; so does a new review page. */
function bringIntoView(state: AppState): void {
  if (state.importFocus !== null && state.importFocus !== scrolledTo) {
    const card = document.getElementById(`import-job-${state.importFocus}`);
    if (card) {
      scrolledTo = state.importFocus;
      card.scrollIntoView({ block: "nearest" });
    }
  }
  if (state.importFocus === null) scrolledTo = null;
  const review = state.importReview;
  const at = review ? `${review.jobId}:${review.tab}:${review.offset}` : "";
  if (at !== reviewAt) {
    reviewAt = at;
    if (review && !review.loading) document.querySelector(`#import-job-${review.jobId} .ij-review-tabs`)?.scrollIntoView({ block: "nearest" });
  }
}

// ---------------------------------------------------------------- countdowns

/** "in 12 s", "in 4:05", "any moment now" — until the next batch may start. */
export function countdownText(until: number, now = Date.now()): string {
  const ms = until - now;
  if (ms <= 500) return "any moment now";
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `in ${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `in ${minutes}:${String(seconds % 60).padStart(2, "0")}`;
  return `in ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** On a timer, while the Import view shows a countdown: only those spans change, and only when their text does. */
export function tickCountdowns(): void {
  if (getState().view !== "import") return;
  const now = Date.now();
  document.querySelectorAll<HTMLElement>("#view [data-until]").forEach((el) => {
    const until = Number(el.dataset.until);
    const text = countdownText(until, now);
    if (el.textContent !== text) el.textContent = text;
    // run out: until the next poll says what the job is doing, the countdown steps aside
    const wrap = el.closest<HTMLElement>(".ij-next");
    if (wrap && wrap.hidden !== until - now <= 0) wrap.hidden = until - now <= 0;
  });
}

// ---------------------------------------------------------------- start form

function formHtml(state: AppState): string {
  const busy = state.importBusy;
  const file = state.importFile;
  const health = state.health;
  const blocked =
    health && !health.ytdlpAvailable
      ? `<p class="small ij-warn">Downloading is unavailable: ${esc(health.ytdlpError || "yt-dlp is not installed on the server")}. An import still matches its tracks, but nothing arrives until that is fixed.</p>`
      : "";
  return `
    <h2>Start an import</h2>
    <div class="search-bar import-link">
      ${icon("search")}
      <input id="import-url" data-bind="importUrl" type="url" inputmode="url" placeholder="https://open.spotify.com/playlist/…"
             spellcheck="false" autocomplete="off" autocapitalize="off" aria-label="Spotify playlist, album or track link" />
      <button class="btn primary" data-action="import-start-url" ${busy ? "disabled" : ""}>${busy === "url" ? "Reading…" : "Import"}</button>
    </div>
    <p class="muted small">
      A playlist, album or track link. A playlist you own or collaborate on comes through whole once you connect Spotify
      (below); any other playlist gives its first 100 tracks, and the rest can be added from a CSV.
    </p>
    ${blocked}

    <div class="paste-section">
      <h2>Or paste an Exportify CSV</h2>
      <p class="muted small">
        Private playlists can't be scraped. Export them at
        <a href="https://exportify.net" target="_blank" rel="noreferrer">exportify.net</a> and paste the CSV here — or choose the exported file.
      </p>
      <textarea id="import-text" data-bind="importText" rows="4" placeholder="Track Name,Artist Name(s),Album Name,Duration (ms)…"
                spellcheck="false"${file ? " hidden" : ""}></textarea>
      <div class="ij-file-row">
        <label class="btn small file-pick">${icon("plus")}<span>${file ? "Choose another file…" : "Choose file…"}</span>
          <input id="import-file" type="file" accept=".csv,.json,.txt,text/csv,application/json,text/plain" />
        </label>
        ${
          file
            ? `<span class="file-chip" title="${esc(file.name)}">
                 <span class="file-name">${esc(file.name)}</span><span class="muted">${fmtBytes(file.size)}</span>
                 <button class="icon-btn tiny" data-action="import-clear-file" title="Use pasted text instead" aria-label="Forget this file">${icon("close")}</button>
               </span>`
            : ""
        }
      </div>
      <div class="form-row ij-text-row">
        <input id="import-name" data-bind="importName" type="text" placeholder="Playlist name (optional)" autocomplete="off" aria-label="Playlist name" />
        <button class="btn" data-action="import-start-text" ${busy ? "disabled" : ""}>${busy === "text" ? "Reading…" : file ? "Import file" : "Import list"}</button>
      </div>
    </div>`;
}

// ---------------------------------------------------------------- jobs

function renderJobs(host: HTMLElement, state: AppState): boolean {
  let head = host.querySelector<HTMLElement>(":scope > .ij-head");
  let list = host.querySelector<HTMLElement>(":scope > .ij-list");
  if (!head || !list) {
    host.innerHTML = `<div class="ij-head"></div><div class="ij-list"></div>`;
    head = host.querySelector<HTMLElement>(":scope > .ij-head") as HTMLElement;
    list = host.querySelector<HTMLElement>(":scope > .ij-list") as HTMLElement;
  }
  let rewrote = setHtml(head, jobsHeadHtml(state));

  // one keyed card per job, newest first; cards are moved or dropped, never rebuilt wholesale
  const wanted = new Set(state.importJobs.map((job) => job.id));
  for (const card of [...list.children] as HTMLElement[]) {
    if (!wanted.has(Number(card.dataset.job))) {
      card.remove();
      rewrote = true;
    }
  }
  let previous: Element | null = null;
  for (const job of state.importJobs) {
    let card = document.getElementById(`import-job-${job.id}`);
    if (!card || card.parentElement !== list) {
      card = document.createElement("article");
      card.className = "ij-card";
      card.id = `import-job-${job.id}`;
      card.dataset.job = String(job.id);
      card.innerHTML = `<div class="ij-main"></div><div class="ij-callout"></div><div class="ij-review-tabs"></div><div class="ij-review-body"></div>`;
      rewrote = true;
    }
    const expected: Element | null = previous ? previous.nextElementSibling : list.firstElementChild;
    if (expected !== card) list.insertBefore(card, expected);
    rewrote = renderCard(card, job, state) || rewrote;
    previous = card;
  }
  return rewrote;
}

function jobsHeadHtml(state: AppState): string {
  const count = state.importJobs.length;
  return `
    <h2>Imports ${count ? `<span class="muted small">${count}</span>` : ""}</h2>
    ${
      !state.importJobsLoaded
        ? `<p class="muted small">Loading your imports…</p>`
        : count === 0
          ? `<p class="muted small">No imports yet. Start one above: it keeps going in the background, a batch at a time, and you can leave this page.</p>`
          : ""
    }`;
}

function renderCard(card: HTMLElement, job: ImportJob, state: AppState): boolean {
  card.classList.toggle("focused", state.importFocus === job.id);
  card.dataset.status = job.status;
  const part = (cls: string) => card.querySelector<HTMLElement>(`:scope > .${cls}`);
  let rewrote = setHtml(part("ij-main"), jobMainHtml(job, state));

  const callout = part("ij-callout");
  if (callout && setHtml(callout, job.truncated ? truncatedHtml(job, state) : "")) {
    fillFields(callout, state);
    rewrote = true;
  }

  const review = state.importReview?.jobId === job.id ? state.importReview : null;
  rewrote = setHtml(part("ij-review-tabs"), review ? reviewTabsHtml(job, review) : "") || rewrote;
  const body = part("ij-review-body");
  if (body && setHtml(body, review ? reviewBodyHtml(job, review) : "")) {
    fillFields(body, state);
    rewrote = true;
  }
  return rewrote;
}

function sourceLabel(job: ImportJob): string {
  if (job.source === "liked") return "Liked Songs";
  if (job.source === "pasted") return "Pasted list";
  return job.via === "api" ? "Spotify" : "Spotify, public embed";
}

function statusChip(job: ImportJob): string {
  switch (job.status) {
    case "running":
      return `<span class="pill ok ij-status"><span class="spinner tiny"></span>${job.processed < job.total ? "Matching" : "Downloading"}</span>`;
    case "waiting":
      return `<span class="pill warn ij-status">Waiting</span>`;
    case "paused":
      return `<span class="pill ij-status">Paused</span>`;
    case "done":
      return `<span class="pill ok ij-status">${icon("check")} Done</span>`;
    case "canceled":
      return `<span class="pill ij-status">Canceled</span>`;
    case "error":
      return `<span class="pill danger ij-status">Error</span>`;
  }
}

/** One line on what the job is doing now, in the server's own words where it has them. */
function statusLine(job: ImportJob): string {
  const downloading = job.pendingDownloads > 0 ? ` · ${job.pendingDownloads} still downloading` : "";
  switch (job.status) {
    case "running":
      return job.processed < job.total
        ? `Matching tracks ${job.processed + 1}–${Math.min(job.total, job.processed + job.batchSize)} of ${job.total}${downloading}`
        : `Everything is matched; ${job.pendingDownloads} download${job.pendingDownloads === 1 ? "" : "s"} to go`;
    case "waiting": {
      const reason = esc(job.waitingReason ?? "waiting for its next batch");
      // past its time the batch waits on something else (downloads, another import): the reason says what
      const due = job.nextBatchAt !== null && job.nextBatchAt <= Date.now();
      const next = job.nextBatchAt
        ? `<span class="ij-next"${due ? " hidden" : ""}> · next batch <span class="ij-countdown" data-until="${job.nextBatchAt}">${countdownText(job.nextBatchAt)}</span></span>`
        : "";
      return `${reason}${next}`;
    }
    case "paused":
      return `Paused — no new batches${job.pendingDownloads > 0 ? `; ${queued(job.pendingDownloads)} still arrive` : ""}`;
    case "done":
      return `Finished${job.finishedAt ? ` ${new Date(job.finishedAt).toLocaleString()}` : ""}`;
    case "canceled":
      return `Canceled — nothing more is matched${job.pendingDownloads > 0 ? `; ${queued(job.pendingDownloads)} still arrive` : ""}`;
    case "error":
      return `<span class="ij-error-text">${esc(job.error ?? "the import stopped")}</span> — Resume tries again`;
  }
}

function queued(n: number): string {
  return n === 1 ? "the queued download" : `the ${n} queued downloads`;
}

function percent(part: number, whole: number): string {
  if (whole <= 0) return "0";
  return Math.max(0, Math.min(100, (part / whole) * 100)).toFixed(1);
}

function jobMainHtml(job: ImportJob, state: AppState): string {
  const toReview = job.counts.review + job.counts.unmatched;
  const review = state.importReview?.jobId === job.id ? state.importReview : null;
  const counts: [string, number, string][] = [
    ["matched", job.counts.matched, "matched"],
    ["already", job.counts.alreadyInLibrary, "already in library"],
    ["review", job.counts.review, "to review"],
    ["unmatched", job.counts.unmatched, "unmatched"],
    ["skipped", job.counts.skipped, "skipped"],
    ["failed", job.downloadsFailed, job.downloadsFailed === 1 ? "failed download" : "failed downloads"],
    ["pending", job.pendingDownloads, job.pendingDownloads === 1 ? "pending download" : "pending downloads"],
  ];
  const actions: string[] = [];
  if (job.status === "running" || job.status === "waiting") actions.push(jobButton(job, "pause", "Pause"));
  if (job.status === "paused" || job.status === "error") actions.push(jobButton(job, "resume", "Resume", "primary"));
  if (job.status === "waiting") actions.push(jobButton(job, "resume", "Skip the wait"));
  if (job.status === "running" || job.status === "waiting" || job.status === "paused" || job.status === "error") {
    actions.push(jobButton(job, "cancel", "Cancel"));
  }
  if (jobRemovable(job)) actions.push(jobButton(job, "remove", "Remove", "ghost"));
  if (toReview > 0 || review?.tab === "review") {
    actions.push(
      `<button class="btn small${review?.tab === "review" ? " on" : ""}" data-action="import-review" data-id="${job.id}" data-tab="review" aria-expanded="${review?.tab === "review"}">Review <span class="ij-n">${toReview}</span></button>`,
    );
  }
  if (job.downloadsFailed > 0 || review?.tab === "failed") {
    actions.push(
      `<button class="btn small${review?.tab === "failed" ? " on" : ""}" data-action="import-review" data-id="${job.id}" data-tab="failed" aria-expanded="${review?.tab === "failed"}">Failed downloads <span class="ij-n">${job.downloadsFailed}</span></button>`,
    );
  }
  const note = state.importNotes[job.id];
  return `
    <div class="ij-top">
      <div class="ij-title">
        <h3 title="${esc(job.name)}">${esc(job.name)}</h3>
        <div class="small muted">
          ${esc(sourceLabel(job))} · ${job.total} track${job.total === 1 ? "" : "s"} · ${job.batchSize} per batch
          ${job.sourceUrl ? ` · <a href="${esc(job.sourceUrl)}" target="_blank" rel="noreferrer">source</a>` : ""}
        </div>
      </div>
      ${statusChip(job)}
    </div>
    <div class="ij-bar" role="progressbar" aria-label="Tracks matched" aria-valuemin="0" aria-valuemax="${job.total}" aria-valuenow="${job.processed}">
      <span class="ij-bar-matched" style="width:${percent(job.processed, job.total)}%"></span>
      <span class="ij-bar-placed" style="width:${percent(job.counts.placed, job.total)}%"></span>
    </div>
    <div class="ij-progress small">
      <span><b>${job.processed}</b> / ${job.total} matched</span>
      <span class="ij-placed"><b>${job.counts.placed}</b> in the playlist</span>
    </div>
    <p class="small muted ij-line">${statusLine(job)}</p>
    <ul class="ij-counts small">
      ${counts.map(([key, n, label]) => `<li class="${n === 0 ? "zero" : ""}" data-count="${key}"><b>${n}</b> ${label}</li>`).join("")}
    </ul>
    ${note ? `<p class="small ij-note">${icon("check")} ${esc(note)}</p>` : ""}
    <div class="ij-actions">
      ${actions.join("")}
      <button class="btn small ghost" data-action="open-playlist" data-id="${job.playlistId}" title="Open the playlist this import fills">${icon("playlists")}<span>Open playlist</span></button>
    </div>`;
}

function jobButton(job: ImportJob, action: string, label: string, cls = ""): string {
  return `<button class="btn small${cls ? ` ${cls}` : ""}" data-action="import-job" data-op="${action}" data-id="${job.id}">${esc(label)}</button>`;
}

/** A guest (MOUSA_REQUIRE_LOGIN=0) cannot link Spotify: it belongs to a real account. */
function isGuest(): boolean {
  return currentAccount()?.isAnonymous === true;
}

function truncatedHtml(job: ImportJob, state: AppState): string {
  const spotify = state.spotify;
  const canConnect = !!spotify?.configured && !spotify.connected && !isGuest();
  const extend = state.importExtend?.jobId === job.id ? state.importExtend : null;
  const reconnectHint =
    spotify?.connected && job.source === "spotify" && job.via === "embed"
      ? `<p class="small muted">Spotify is connected now. If this playlist is yours (or you collaborate on it), cancel this import and start it again: it is then read whole.</p>`
      : "";
  return `
    <div class="callout warn ij-truncated">
      <p class="small"><strong>Only part of this playlist could be read.</strong> ${esc(job.truncatedReason ?? "The source gave only part of the list.")}</p>
      ${reconnectHint}
      <div class="ij-actions">
        ${canConnect ? `<button class="btn small" data-action="spotify-connect">${icon("link")}<span>Connect Spotify</span></button>` : ""}
        ${extend ? "" : `<button class="btn small primary" data-action="import-extend-open" data-id="${job.id}">${icon("plus")}<span>Add the rest</span></button>`}
      </div>
      ${
        extend
          ? `<div class="ij-extend">
               <p class="small muted">Export this same playlist at <a href="https://exportify.net" target="_blank" rel="noreferrer">exportify.net</a>
                 and paste the CSV (or choose the file): the tracks after the first ${job.total} are added and matched.</p>
               <textarea id="ij-extend-text-${job.id}" data-bind="importExtendText" rows="3" spellcheck="false"
                         placeholder="Track Name,Artist Name(s),Album Name,Duration (ms)…"${extend.file ? " hidden" : ""}></textarea>
               <div class="ij-file-row">
                 <label class="btn small file-pick">${icon("plus")}<span>Choose file…</span>
                   <input id="ij-extend-file-${job.id}" class="ij-extend-file" data-job="${job.id}" type="file" accept=".csv,.json,.txt,text/csv,application/json,text/plain" />
                 </label>
                 ${
                   extend.file
                     ? `<span class="file-chip" title="${esc(extend.file.name)}"><span class="file-name">${esc(extend.file.name)}</span><span class="muted">${fmtBytes(extend.file.size)}</span>
                          <button class="icon-btn tiny" data-action="import-extend-clear-file" aria-label="Forget this file">${icon("close")}</button></span>`
                     : ""
                 }
               </div>
               <div class="ij-actions">
                 <button class="btn small primary" data-action="import-extend" data-id="${job.id}" ${extend.busy ? "disabled" : ""}>${extend.busy ? "Adding…" : "Add tracks"}</button>
                 <button class="btn small ghost" data-action="import-extend-close">Cancel</button>
               </div>
             </div>`
          : ""
      }
    </div>`;
}

// ---------------------------------------------------------------- review

type Review = NonNullable<AppState["importReview"]>;

function reviewTabsHtml(job: ImportJob, review: Review): string {
  const tab = (name: "review" | "failed", label: string, n: number) =>
    `<button class="seg-btn${review.tab === name ? " on" : ""}" role="tab" aria-selected="${review.tab === name}"
             data-action="import-review-tab" data-id="${job.id}" data-tab="${name}">${label} <span class="ij-n">${n}</span></button>`;
  return `
    <div class="seg" role="tablist" aria-label="Tracks of ${esc(job.name)}">
      ${tab("review", "Needs a decision", job.counts.review + job.counts.unmatched)}
      ${tab("failed", "Failed downloads", job.downloadsFailed)}
    </div>
    <button class="icon-btn tiny" data-action="import-review-close" title="Close" aria-label="Close the review list">${icon("close")}</button>`;
}

function reviewBodyHtml(job: ImportJob, review: Review): string {
  if (review.error) {
    return `<p class="small ij-error-text">${esc(review.error)}</p>
            <button class="btn small" data-action="import-review-page" data-id="${job.id}" data-offset="${review.offset}">${icon("refresh")}<span>Try again</span></button>`;
  }
  if (review.loading && review.tracks.length === 0) return `<p class="small muted ij-loading"><span class="spinner tiny"></span> Loading…</p>`;
  if (review.tracks.length === 0) {
    return `<p class="small muted ij-empty">${
      review.tab === "review"
        ? "Nothing needs a decision right now. Tracks the matcher is unsure about collect here as the batches run."
        : "No failed downloads."
    }</p>`;
  }
  const first = review.offset + 1;
  const last = review.offset + review.tracks.length;
  const pager =
    review.total > REVIEW_PAGE
      ? `<div class="ij-pager">
           <button class="btn small" data-action="import-review-page" data-id="${job.id}" data-offset="${Math.max(0, review.offset - REVIEW_PAGE)}" ${review.offset === 0 ? "disabled" : ""}>${icon("back")}<span>Previous</span></button>
           <span class="small muted">${first}–${last} of ${review.total}</span>
           <button class="btn small" data-action="import-review-page" data-id="${job.id}" data-offset="${review.offset + REVIEW_PAGE}" ${last >= review.total ? "disabled" : ""}><span>Next</span>${icon("chevronRight")}</button>
         </div>`
      : `<p class="small muted ij-range">${review.total} track${review.total === 1 ? "" : "s"}</p>`;
  return `
    <ol class="ij-review-list${review.loading ? " loading" : ""}">
      ${review.tracks.map((track) => reviewItem(job, track, review.tab)).join("")}
    </ol>
    ${pager}`;
}

function uniqueCandidates(track: ImportJobTrack): SearchResult[] {
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  for (const candidate of [track.match, ...track.alternatives]) {
    if (!candidate || seen.has(candidate.videoId)) continue;
    seen.add(candidate.videoId);
    out.push(candidate);
  }
  return out;
}

function candidateRow(job: ImportJob, track: ImportJobTrack, candidate: SearchResult, current: boolean): string {
  const who = candidate.channel || candidate.artist || "";
  const meta = [who ? esc(who) : "", candidate.durationMs ? fmtDuration(candidate.durationMs) : "", current ? "current choice" : ""]
    .filter(Boolean)
    .join(" · ");
  return `
    <li class="ij-cand${current ? " current" : ""}">
      <div class="col-main">
        <div class="ij-cand-title" title="${esc(candidate.title)}">${esc(candidate.title)}</div>
        <div class="small muted">${meta}</div>
      </div>
      <a class="btn small ghost" href="https://www.youtube.com/watch?v=${encodeURIComponent(candidate.videoId)}" target="_blank" rel="noreferrer"
         title="Listen on YouTube first">Preview</a>
      <button class="btn small${current ? "" : " primary"}" data-action="import-pick" data-id="${job.id}" data-position="${track.position}"
              data-video="${esc(candidate.videoId)}">${current ? "Retry" : "Use this"}</button>
    </li>`;
}

function reviewItem(job: ImportJob, track: ImportJobTrack, tab: "review" | "failed"): string {
  const key = itemKey(job.id, track.position);
  const candidates = uniqueCandidates(track);
  const currentId = tab === "failed" ? (track.match?.videoId ?? null) : null;
  const shown = candidates.slice(0, 2);
  const more = candidates.slice(2);
  const pill =
    tab === "failed"
      ? `<span class="pill danger">Download failed</span>`
      : track.status === "ambiguous"
        ? `<span class="pill warn">Needs review</span>`
        : `<span class="pill danger">No match</span>`;
  const row = (candidate: SearchResult) => candidateRow(job, track, candidate, candidate.videoId === currentId);
  return `
    <li class="ij-item" data-position="${track.position}">
      <div class="ij-item-head">
        <span class="col-index">${track.position + 1}</span>
        <div class="col-main">
          <div class="t-title">${esc(track.title)}</div>
          <div class="small muted">${esc(track.artist || "Unknown artist")}${track.album ? ` · ${esc(track.album)}` : ""}${
            track.durationMs ? ` · ${fmtDuration(track.durationMs)}` : ""
          }</div>
        </div>
        ${pill}
      </div>
      ${tab === "failed" && track.downloadError ? `<p class="small ij-error-text">${esc(track.downloadError)}</p>` : ""}
      ${
        candidates.length === 0
          ? `<p class="small muted ij-none">Nothing usable came up on YouTube — paste a link to the right video, or skip it.</p>`
          : `<ul class="ij-cands">${shown.map(row).join("")}</ul>`
      }
      ${
        more.length > 0
          ? `<details class="ij-more" data-key="${key}"${openCandidates.has(key) ? " open" : ""}>
               <summary class="small">${more.length} more candidate${more.length === 1 ? "" : "s"}</summary>
               <ul class="ij-cands">${more.map(row).join("")}</ul>
             </details>`
          : ""
      }
      <div class="ij-manual">
        <input id="ij-manual-${job.id}-${track.position}" class="ij-manual-input" data-bind="manual:${key}" data-job="${job.id}"
               data-position="${track.position}" type="text" inputmode="url" placeholder="YouTube link or video id" autocomplete="off"
               autocapitalize="off" spellcheck="false" aria-label="YouTube link or video id for ${esc(track.title)}" />
        <button class="btn small" data-action="import-pick-manual" data-id="${job.id}" data-position="${track.position}">${icon("check")}<span>Use</span></button>
        <button class="btn small ghost" data-action="import-skip" data-id="${job.id}" data-position="${track.position}">${icon("next")}<span>Skip</span></button>
      </div>
    </li>`;
}

// ---------------------------------------------------------------- Connect Spotify

function connectHtml(state: AppState): string {
  const status = state.spotify;
  const head = `<h2>Your Spotify</h2>`;
  if (!status) {
    return `${head}${
      state.spotifyError
        ? `<p class="small ij-error-text">Could not ask the server about Spotify: ${esc(state.spotifyError)}</p>
           <button class="btn small" data-action="spotify-refresh">${icon("refresh")}<span>Try again</span></button>`
        : `<p class="muted small">Checking Spotify…</p>`
    }`;
  }
  if (!status.configured) {
    return `${head}
      <div class="callout ij-setup">
        <p class="small"><strong>Connect Spotify is not set up on this server.</strong> It needs a Spotify app: put its Client ID in
          <code>SPOTIFY_CLIENT_ID</code> (in <code>deploy/.env</code>) — the README's <em>Connect Spotify</em> section walks through it —
          and register this exact redirect URI in the Spotify dashboard:</p>
        <code class="ij-uri">${esc(status.redirectUri)}</code>
        <p class="small muted">Until then links still work: albums and tracks in full, any playlist up to its first 100 tracks.</p>
      </div>`;
  }
  if (isGuest()) {
    return `${head}
      <p class="muted small">Sign in to connect Spotify: the link belongs to your mousa account, and it reads your own playlists and Liked Songs.</p>
      <button class="btn small" data-action="sign-in-prompt">Sign in to connect Spotify</button>`;
  }
  if (!status.connected) {
    return `${head}
      <p class="muted small">
        Sign in with your Spotify account to import the whole of any playlist you own or collaborate on, and your Liked Songs.
        The Spotify app's owner has to add your Spotify email under <em>User Management</em> first (at most 5 people).
      </p>
      <button class="btn primary" data-action="spotify-connect">${icon("link")}<span>Connect Spotify</span></button>`;
  }
  return `${head}
    <div class="sp-who small">
      <span>Connected as <strong>${esc(status.displayName || status.spotifyUserId || "your Spotify account")}</strong></span>
      <span class="muted">·</span>
      <button class="linklike" data-action="spotify-disconnect">Disconnect</button>
      <button class="btn small ghost" data-action="spotify-refresh" title="Read your playlists again">${icon("refresh")}<span>Refresh</span></button>
    </div>
    ${spotifyPlaylistsHtml(state)}`;
}

function spotifyPlaylistsHtml(state: AppState): string {
  const list = state.spotifyPlaylists;
  if (!list) return `<p class="muted small">Loading your playlists…</p>`;
  const busy = state.importBusy;
  const action = (key: string, url: string | null, label: string) => {
    const job = url ? activeJobFor(url) : null;
    if (job) return `<button class="btn small" data-action="import-focus" data-id="${job.id}">Importing…</button>`;
    return url
      ? `<button class="btn small primary" data-action="import-spotify-playlist" data-url="${esc(url)}" data-key="${esc(key)}" ${busy ? "disabled" : ""}>${busy === key ? "Reading…" : esc(label)}</button>`
      : `<button class="btn small primary" data-action="import-liked" ${busy ? "disabled" : ""}>${busy === "liked" ? "Reading…" : esc(label)}</button>`;
  };
  const likedJob = state.importJobs.find((j) => j.source === "liked" && (j.status === "running" || j.status === "waiting" || j.status === "paused"));
  const liked = list.likedSongs
    ? `<li class="sp-row sp-liked">
         <div class="art art-sm art-fallback sp-heart" aria-hidden="true">♥</div>
         <div class="col-main">
           <div class="t-title">Liked Songs (${list.likedSongs.trackCount})</div>
           <div class="small muted">Every song you liked on Spotify</div>
         </div>
         ${likedJob ? `<button class="btn small" data-action="import-focus" data-id="${likedJob.id}">Importing…</button>` : action("liked", null, "Import")}
       </li>`
    : "";
  const rows = list.items
    .map((p) => {
      const cover = p.imageUrl
        ? `<img class="art art-sm" src="${esc(p.imageUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`
        : `<div class="art art-sm art-fallback">${esc(p.name.slice(0, 1).toUpperCase())}</div>`;
      const who = p.ownedByMe ? "yours" : p.owner ? `by ${esc(p.owner)}` : "";
      const note = !p.fullImport
        ? p.trackCount > 100
          ? `<div class="small sp-note">Only the first 100 can be read — copy it into your own playlist in Spotify, or add the rest from an Exportify CSV.</div>`
          : `<div class="small muted">Not yours: read from its public page, which is fine up to 100 tracks.</div>`
        : "";
      return `
        <li class="sp-row" data-spotify-id="${esc(p.id)}">
          ${cover}
          <div class="col-main">
            <div class="t-title" title="${esc(p.name)}">${esc(p.name)}</div>
            <div class="small muted">${[who, `${p.trackCount} track${p.trackCount === 1 ? "" : "s"}`, p.collaborative ? "collaborative" : ""].filter(Boolean).join(" · ")}</div>
            ${note}
          </div>
          ${action(`pl:${p.id}`, p.url, "Import")}
        </li>`;
    })
    .join("");
  const more =
    list.items.length < list.total
      ? `<button class="btn small" data-action="spotify-more" ${list.loading ? "disabled" : ""}>${list.loading ? "Loading…" : `Show more (${list.items.length} of ${list.total})`}</button>`
      : "";
  return `
    ${list.error ? `<p class="small ij-error-text">${esc(list.error)}</p><button class="btn small" data-action="spotify-refresh">${icon("refresh")}<span>Try again</span></button>` : ""}
    ${list.loading && list.items.length === 0 && !list.likedSongs ? `<p class="muted small">Loading your playlists…</p>` : ""}
    ${liked || rows ? `<ul class="sp-list">${liked}${rows}</ul>` : !list.loading && !list.error ? `<p class="muted small">No playlists on this Spotify account.</p>` : ""}
    ${more}`;
}
