/**
 * Song gifts: "Send a song" — the composer. Song (preset from a song's menu, else a search of
 * the library), To (a friend; preset from a person), Vibe (the three themes, each with its
 * little live animation), Emoji (up to three: they become the opening animation), a Note, and
 * optionally the part of the song to play. Preview shows exactly what the friend will see.
 *
 * It lives in the shared #modal host, so it is a bottom sheet on a phone (drag down or back to
 * close) and a centred card on wider screens. The interactive pieces are gift-widgets.ts's
 * and hold listeners, timers and maybe a playing clip, so the composer is built once and then
 * updated section by section — never redrawn whole — and everything is torn down the moment
 * the card leaves the page, however it was closed.
 */
import { currentAccount } from "./account.ts";
import { api, coverUrl, isNetworkError, type GiftTheme, type PersonRef, type Track } from "./api.ts";
import { isReachable } from "./connectivity.ts";
import { loadFriends } from "./friends.ts";
import { avatar } from "./friends-view.ts";
import { clipActive, stopClip } from "./gift-audio.ts";
import { openGiftReveal } from "./gift-reveal.ts";
import { GIFT_THEME_ORDER, GIFT_THEMES, MAX_GIFT_NOTE } from "./gift-themes.ts";
import { clipLabel } from "./gift-threads.ts";
import { loadGifts } from "./gifts.ts";
import { mountEmojiPicker, mountRangePicker, mountThemeSwatch, type EmojiPicker, type RangePicker } from "./gift-widgets.ts";
import { filterWords, trackMatches } from "./text-filter.ts";
import { getState, guard, setState, toast } from "./store.ts";
import { closeModal, esc, icon } from "./ui.ts";

interface Draft {
  track: Track | null;
  to: PersonRef | null;
  theme: GiftTheme;
  emojis: string[];
  note: string;
  /** "Play just a part" is on */
  clip: boolean;
  startMs: number | null;
  endMs: number | null;
}

/** Everything one open composer holds; dropped whole when it closes. */
interface Session {
  card: HTMLElement;
  draft: Draft;
  emoji: EmojiPicker | null;
  range: RangePicker | null;
  swatches: (() => void)[];
  /** the song search: what each result button stands for */
  results: Map<number, Track>;
  searchTimer: number;
  searchSeq: number;
  closePreview: (() => void) | null;
  sending: boolean;
  watcher: MutationObserver;
}

let session: Session | null = null;

/** The theme a new gift starts with: the last one used here. */
let lastTheme: GiftTheme = "friends";

export function openGiftComposer(options: { track?: Track | null; to?: PersonRef | null } = {}): void {
  const host = document.getElementById("modal");
  if (!host) return;
  teardown();
  closeModal();
  const draft: Draft = {
    track: options.track && !options.track.missing ? options.track : null,
    to: options.to ?? null,
    theme: lastTheme,
    emojis: [],
    note: "",
    clip: false,
    startMs: null,
    endMs: null,
  };
  host.classList.add("open");
  host.innerHTML = skeleton();
  const card = host.querySelector<HTMLElement>(".gift-c-card");
  if (!card) return;
  // closed any way at all (Cancel, a tap outside, back, Escape, a drag down): let go of everything
  const watcher = new MutationObserver(() => {
    if (!card.isConnected) teardown();
  });
  watcher.observe(host, { childList: true });
  session = { card, draft, emoji: null, range: null, swatches: [], results: new Map(), searchTimer: 0, searchSeq: 0, closePreview: null, sending: false, watcher };

  card.addEventListener("click", onClick);
  card.addEventListener("input", onInput);
  card.addEventListener("change", onChange);

  session.emoji = mountEmojiPicker(part("emoji"), {
    theme: draft.theme,
    selected: draft.emojis,
    onChange: (emojis) => {
      if (!session) return;
      session.draft.emojis = emojis;
      paintSwatches();
    },
  });
  paintSong();
  paintTo();
  paintThemes();
  paintSwatches();
  paintClip();
  paintFooter();
  // friends may not be loaded yet (the page opened on a song): the chips follow when they are
  if (!getState().friends.overview && isReachable()) {
    void guard("friends", async () => {
      await loadFriends();
      paintTo();
      paintFooter();
    });
  }
  // the first thing to do: pick a song, or a person
  if (!draft.track) part("song").querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
}

function skeleton(): string {
  return `
    <div class="modal-card gift-c-card" role="dialog" aria-label="Send a song">
      <header class="gift-c-head">
        <h2>Send a song</h2>
        <button class="icon-btn gift-c-close" data-action="close-modal" aria-label="Close">${icon("close")}</button>
      </header>
      <section class="gift-c-section">
        <h3>Song</h3>
        <div data-part="song"></div>
      </section>
      <section class="gift-c-section">
        <h3>To</h3>
        <div data-part="to" class="gift-c-chips"></div>
      </section>
      <section class="gift-c-section">
        <h3>Vibe</h3>
        <div class="gift-c-themes" role="radiogroup" aria-label="Vibe">
          ${GIFT_THEME_ORDER.map((id) => {
            const info = GIFT_THEMES[id];
            return `
              <button class="gift-c-theme" data-gc="theme" data-theme="${id}" role="radio" aria-checked="false"
                      style="--g1:${esc(info.gradient[0])};--g2:${esc(info.gradient[1])};--ga:${esc(info.accent)}">
                <span class="gift-c-swatch" data-swatch="${id}" aria-hidden="true"></span>
                <span class="gift-c-theme-label">${esc(info.glyph)} ${esc(info.label)}</span>
                <span class="gift-c-theme-tag">${esc(info.tagline)}</span>
              </button>`;
          }).join("")}
        </div>
      </section>
      <section class="gift-c-section">
        <h3>Emoji <span class="gift-c-hint">up to 3 — they fly when it opens</span></h3>
        <div data-part="emoji"></div>
      </section>
      <section class="gift-c-section">
        <h3><label for="gift-c-note">Note</label> <span class="gift-c-hint gift-c-count" data-part="count">0/${MAX_GIFT_NOTE}</span></h3>
        <textarea id="gift-c-note" class="gift-c-note" rows="3" maxlength="${MAX_GIFT_NOTE}" placeholder="Why this one? (only they will read it)"></textarea>
      </section>
      <section class="gift-c-section">
        <label class="gift-c-toggle">
          <input type="checkbox" data-gc="clip" />
          <span class="gift-c-switch" aria-hidden="true"></span>
          <span>Play just a part <span class="gift-c-hint" data-part="clip-label"></span></span>
        </label>
        <div data-part="range" class="gift-c-range"></div>
      </section>
      <footer class="gift-c-foot">
        <button class="btn" data-gc="preview">Preview</button>
        <button class="btn primary gift-c-send" data-gc="send">Send 💌</button>
      </footer>
    </div>`;
}

function part(name: string): HTMLElement {
  return session?.card.querySelector<HTMLElement>(`[data-part="${name}"]`) ?? document.createElement("div");
}

// ---------------------------------------------------------------- the sections

function songArt(track: Track): string {
  const url = coverUrl(track);
  return url
    ? `<img class="gift-c-art" src="${esc(url)}" alt="" loading="lazy" onerror="this.classList.add('art-broken');this.removeAttribute('src')">`
    : `<span class="gift-c-art msg-cover-none" aria-hidden="true">${icon("musicNote")}</span>`;
}

function songRow(track: Track, extra: string): string {
  return `${songArt(track)}
    <span class="gift-c-song-text"><span class="gift-c-song-title">${esc(track.title)}</span><span class="gift-c-song-artist">${esc(track.artist)}</span></span>
    ${extra}`;
}

function paintSong(): void {
  if (!session) return;
  const { track } = session.draft;
  const host = part("song");
  if (track) {
    host.innerHTML = `<div class="gift-c-song picked">${songRow(track, `<button class="btn small ghost" data-gc="change-song">Change</button>`)}</div>`;
    return;
  }
  host.innerHTML = `
    <div class="search-bar compact gift-c-search">
      ${icon("search")}
      <input type="search" data-gc="search" placeholder="Search your library" aria-label="Search your library" autocomplete="off" spellcheck="false" />
    </div>
    <ul class="gift-c-results" data-part="results"></ul>`;
  showResults(starterSongs(), "Recently played");
}

/** Before anything is typed: what was played lately (else the newest in the library). */
function starterSongs(): Track[] {
  const state = getState();
  const pool = state.recent.length ? state.recent : state.home.tracks;
  return pool.filter((t) => !t.missing).slice(0, 6);
}

function showResults(tracks: Track[], heading = ""): void {
  if (!session) return;
  session.results = new Map(tracks.map((t) => [t.id, t]));
  const list = part("results");
  list.innerHTML =
    tracks.length === 0
      ? heading
        ? ""
        : `<li class="gift-c-none">No song in your library matches.</li>`
      : `${heading ? `<li class="gift-c-results-head">${esc(heading)}</li>` : ""}${tracks
          .map((t) => `<li><button class="gift-c-song" data-gc="pick-song" data-id="${t.id}">${songRow(t, "")}</button></li>`)
          .join("")}`;
}

function search(text: string): void {
  if (!session) return;
  window.clearTimeout(session.searchTimer);
  const query = text.trim();
  if (!query) {
    session.searchSeq++;
    showResults(starterSongs(), "Recently played");
    return;
  }
  session.searchTimer = window.setTimeout(async () => {
    if (!session) return;
    const seq = ++session.searchSeq;
    let tracks: Track[];
    try {
      tracks = isReachable() ? (await api.tracks({ q: query, limit: 20 })).tracks : localMatches(query);
    } catch (err) {
      if (!isNetworkError(err)) throw err;
      tracks = localMatches(query);
    }
    if (!session || seq !== session.searchSeq) return; // a later keystroke already asked
    showResults(tracks.filter((t) => !t.missing).slice(0, 20));
  }, 200);
}

/** Offline: what this device already holds. */
function localMatches(query: string): Track[] {
  const words = filterWords(query);
  const state = getState();
  const seen = new Set<number>();
  return [...state.home.tracks, ...state.library].filter((t) => {
    if (seen.has(t.id) || !trackMatches(t, words)) return false;
    seen.add(t.id);
    return true;
  });
}

function friendsList(): PersonRef[] {
  return (getState().friends.overview?.friends ?? []).map((f) => ({ id: f.id, name: f.name, image: f.image }));
}

function paintTo(): void {
  if (!session) return;
  const { to } = session.draft;
  const friends = friendsList();
  // someone preset who is no longer a friend still shows, so it is clear why sending fails
  const people = to && !friends.some((f) => f.id === to.id) ? [to, ...friends] : friends;
  const host = part("to");
  if (people.length === 0) {
    host.innerHTML = getState().friends.overview
      ? `<p class="gift-c-hint gift-c-nofriends">Songs go to friends. <button class="btn small" data-gc="find-friends">${icon("group")}<span>Add a friend first</span></button></p>`
      : `<p class="gift-c-hint">Loading your friends…</p>`;
    return;
  }
  host.innerHTML = people
    .map(
      (p) => `
      <button class="gift-c-chip${to?.id === p.id ? " picked" : ""}" data-gc="pick-to" data-user="${esc(p.id)}" aria-pressed="${to?.id === p.id}">
        ${avatar(p)}<span>${esc(p.name)}</span>
      </button>`,
    )
    .join("");
}

function paintThemes(): void {
  if (!session) return;
  for (const button of session.card.querySelectorAll<HTMLElement>(".gift-c-theme")) {
    const on = button.dataset.theme === session.draft.theme;
    button.classList.toggle("picked", on);
    button.setAttribute("aria-checked", String(on));
  }
}

/** The theme cards' little animations, with the emoji picked so far (else each theme's own). */
function paintSwatches(): void {
  if (!session) return;
  for (const stop of session.swatches) stop();
  session.swatches = [];
  for (const host of session.card.querySelectorAll<HTMLElement>("[data-swatch]")) {
    host.innerHTML = "";
    const theme = host.dataset.swatch as GiftTheme;
    session.swatches.push(mountThemeSwatch(host, theme, session.draft.emojis));
  }
}

function paintClip(): void {
  if (!session) return;
  const { track, clip } = session.draft;
  const toggle = session.card.querySelector<HTMLInputElement>('[data-gc="clip"]');
  const length = track?.durationMs ?? 0;
  if (toggle) {
    toggle.checked = clip;
    toggle.disabled = !track || length <= 0;
  }
  session.range?.destroy();
  session.range = null;
  const host = part("range");
  host.innerHTML = "";
  if (track && clip && length > 0) {
    session.range = mountRangePicker(host, {
      trackId: track.id,
      durationMs: length,
      startMs: session.draft.startMs,
      endMs: session.draft.endMs,
      onChange: (startMs, endMs) => {
        if (!session) return;
        session.draft.startMs = startMs;
        session.draft.endMs = endMs;
        paintClipLabel();
      },
    });
  }
  paintClipLabel();
}

function paintClipLabel(): void {
  if (!session) return;
  const { track, clip, startMs, endMs } = session.draft;
  const label = part("clip-label");
  if (!track) label.textContent = "— pick a song first";
  else if (track.durationMs <= 0) label.textContent = "— this song's length is unknown";
  else label.textContent = clip ? (clipLabel(startMs, endMs, track.durationMs) ?? "the whole song") : "";
}

function paintFooter(): void {
  if (!session) return;
  const send = session.card.querySelector<HTMLButtonElement>('[data-gc="send"]');
  const preview = session.card.querySelector<HTMLButtonElement>('[data-gc="preview"]');
  const ready = Boolean(session.draft.track && session.draft.to);
  if (send) {
    send.disabled = !ready || session.sending;
    send.textContent = session.sending ? "Sending…" : session.draft.to ? `Send to ${session.draft.to.name} 💌` : "Send 💌";
  }
  if (preview) preview.disabled = !session.draft.track;
}

// ---------------------------------------------------------------- events

function onClick(event: Event): void {
  if (!session) return;
  const target = (event.target as HTMLElement).closest<HTMLElement>("[data-gc]");
  if (!target || !session.card.contains(target)) return;
  const draft = session.draft;
  switch (target.dataset.gc) {
    case "pick-song": {
      const track = session.results.get(Number(target.dataset.id));
      if (!track) return;
      draft.track = track;
      draft.startMs = null;
      draft.endMs = null;
      paintSong();
      paintClip();
      paintFooter();
      break;
    }
    case "change-song":
      draft.track = null;
      draft.clip = false;
      paintSong();
      paintClip();
      paintFooter();
      part("song").querySelector<HTMLInputElement>("input")?.focus();
      break;
    case "pick-to": {
      const user = target.dataset.user;
      const person = friendsList().find((p) => p.id === user) ?? (draft.to?.id === user ? draft.to : null);
      draft.to = person;
      paintTo();
      paintFooter();
      break;
    }
    case "theme": {
      const theme = target.dataset.theme as GiftTheme;
      if (!GIFT_THEMES[theme]) return;
      draft.theme = theme;
      session.emoji?.setTheme(theme);
      paintThemes();
      break;
    }
    case "find-friends":
      closeModal();
      // the nav's own entry, so the Friends page loads as for a tap
      document.querySelector<HTMLElement>('#nav [data-view="friends"]')?.click();
      break;
    case "preview":
      openPreview();
      break;
    case "send":
      void send();
      break;
  }
}

function onInput(event: Event): void {
  if (!session) return;
  const target = event.target as HTMLElement;
  if (target instanceof HTMLInputElement && target.dataset.gc === "search") {
    search(target.value);
  } else if (target instanceof HTMLTextAreaElement && target.id === "gift-c-note") {
    session.draft.note = target.value.slice(0, MAX_GIFT_NOTE);
    const count = part("count");
    count.textContent = `${target.value.length}/${MAX_GIFT_NOTE}`;
    count.classList.toggle("full", target.value.length >= MAX_GIFT_NOTE);
  }
}

function onChange(event: Event): void {
  if (!session) return;
  const target = event.target as HTMLElement;
  if (target instanceof HTMLInputElement && target.dataset.gc === "clip") {
    session.draft.clip = target.checked;
    if (!target.checked) {
      session.draft.startMs = null;
      session.draft.endMs = null;
      if (clipActive()) stopClip();
    }
    paintClip();
  }
}

// ---------------------------------------------------------------- preview & send

/** What is being sent, as the reveal and the server take it. */
function range(draft: Draft): { startMs: number | null; endMs: number | null } {
  return draft.clip ? { startMs: draft.startMs, endMs: draft.endMs } : { startMs: null, endMs: null };
}

function openPreview(): void {
  if (!session?.draft.track) return;
  const { draft } = session;
  const me = currentAccount();
  // the range picker's own "listen" must not play under the preview
  if (clipActive()) stopClip();
  const to = draft.to ?? { id: "", name: "your friend", image: null };
  session.closePreview = openGiftReveal({
    gift: {
      from: { id: me?.id ?? "", name: me?.name || "You", image: me?.image ?? null },
      to,
      track: draft.track as Track,
      theme: draft.theme,
      emojis: draft.emojis,
      note: draft.note.trim(),
      ...range(draft),
    },
    mode: "preview",
    onClose: () => {
      if (session) session.closePreview = null;
      window.removeEventListener("keydown", previewEscape, true);
    },
  });
  // Escape closes the preview only, not the composer under it (main.ts closes any dialog)
  window.addEventListener("keydown", previewEscape, true);
}

function previewEscape(event: KeyboardEvent): void {
  if (event.key !== "Escape" || !session?.closePreview) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const close = session.closePreview;
  session.closePreview = null;
  window.removeEventListener("keydown", previewEscape, true);
  close();
}

async function send(): Promise<void> {
  if (!session || session.sending) return;
  const current = session;
  const { draft } = current;
  if (!draft.track || !draft.to) return;
  current.sending = true;
  paintFooter();
  if (clipActive()) stopClip();
  const to = draft.to;
  const sent = await guard("send", () =>
    api.sendGift({
      to: to.id,
      trackId: draft.track!.id,
      theme: draft.theme,
      emojis: draft.emojis,
      note: draft.note.trim(),
      ...range(draft),
    }),
  );
  if (!sent) {
    // the toast said why; the draft stays for another try
    current.sending = false;
    if (session === current) paintFooter();
    return;
  }
  lastTheme = draft.theme;
  // a little flourish on the card, then it goes
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  // (from the top: the flourish covers the card's box, not wherever it was scrolled to)
  current.card.scrollTop = 0;
  current.card.classList.add("gift-c-sent");
  current.card.insertAdjacentHTML(
    "beforeend",
    `<div class="gift-c-flourish" style="--g1:${esc(GIFT_THEMES[draft.theme].gradient[0])};--g2:${esc(GIFT_THEMES[draft.theme].gradient[1])}" aria-hidden="true">
       <span class="gift-c-flourish-glyph">${esc(GIFT_THEMES[draft.theme].glyph)}</span>
       <span class="gift-c-flourish-text">Sent!</span>
     </div>`,
  );
  window.setTimeout(
    () => {
      if (session === current) closeModal();
      toast(`Sent to ${to.name}`, "ok");
      // the gifts list (and an open thread with them) shows it
      void guard("messages", loadGifts);
      if (getState().view === "messages") setState({ messagesWith: to.id });
    },
    reduced ? 350 : 900,
  );
}

/** The card is gone: stop the widgets, any clip they play, and the preview. */
function teardown(): void {
  const current = session;
  if (!current) return;
  session = null;
  current.watcher.disconnect();
  window.clearTimeout(current.searchTimer);
  current.emoji?.destroy();
  current.range?.destroy();
  for (const stop of current.swatches) stop();
  window.removeEventListener("keydown", previewEscape, true);
  current.closePreview?.();
  if (clipActive()) stopClip();
}
