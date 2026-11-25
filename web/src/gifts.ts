/**
 * Song gifts on the client: the gifts I sent and received (state.gifts, drawn by
 * messages-view.ts), what happens when one comes in live, and the actions behind the Messages
 * view's buttons — opening a sealed gift, replaying, reacting, unsending.
 *
 * A gift arriving has to be impossible to miss and say who it is from: a banner in the theme's
 * colours slides in at the top (Open goes straight into the reveal), the page title counts the
 * unopened ones, the nav and the Your Library tab carry a badge, and with the page hidden a
 * system notification says it too — only if the person already allowed them; nothing here
 * ever asks unprompted (the Messages view has a button for that).
 *
 * Everything needs the server (there is no offline copy of gifts): a failed load leaves the
 * last list in place.
 */
import { currentAccount, onAccountChange } from "./account.ts";
import { api, type Gift, type GiftEvent, type GiftsOverview, type Track } from "./api.ts";
import { stopClip } from "./gift-audio.ts";
import { openGiftComposer } from "./gift-composer.ts";
import { openGiftReveal, type RevealGift } from "./gift-reveal.ts";
import { GIFT_THEMES } from "./gift-themes.ts";
import { countUnopened, titleWithCount } from "./gift-threads.ts";
import { getState, guard, setState, subscribe, toast } from "./store.ts";
import { esc } from "./ui.ts";

export interface GiftsState {
  /** a load has finished (successfully or not) */
  loaded: boolean;
  overview: GiftsOverview | null;
}

export const EMPTY_GIFTS: GiftsState = { loaded: false, overview: null };

/** How many gifts sent to me are still sealed (the badges and the title count). */
export function unopenedGifts(state = getState()): number {
  const overview = state.gifts.overview;
  return overview ? countUnopened(overview.gifts) : 0;
}

export function findGift(id: number): Gift | undefined {
  return getState().gifts.overview?.gifts.find((g) => g.id === id);
}

export async function loadGifts(): Promise<void> {
  try {
    const overview = await api.gifts();
    setState({ gifts: { loaded: true, overview } });
  } catch (err) {
    setState({ gifts: { ...getState().gifts, loaded: true } });
    throw err;
  }
}

// ---------------------------------------------------------------- arriving gifts

/** Gifts this device has already announced with a banner, so a reload does not say it again. */
const ANNOUNCED_KEY = "mousa.giftsAnnounced";

function announced(): Set<number> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(ANNOUNCED_KEY) ?? "[]");
    return new Set(Array.isArray(stored) ? stored.filter((n): n is number => typeof n === "number") : []);
  } catch {
    return new Set();
  }
}

function markAnnounced(ids: number[]): void {
  try {
    const all = [...announced(), ...ids];
    // the newest few hundred are plenty: older gifts are long opened
    localStorage.setItem(ANNOUNCED_KEY, JSON.stringify(all.slice(-300)));
  } catch {
    // private mode: a reload may show the banner once more
  }
}

/**
 * Reload, then announce any sealed gift to me this device has not announced yet: the newest
 * with the banner (and a system notification while the page is hidden). Used on start, when
 * the live stream reopens after missing frames, and for a live `received`.
 */
export async function catchUpGifts(): Promise<void> {
  await loadGifts();
  const sealed = (getState().gifts.overview?.gifts ?? []).filter((g) => g.direction === "in" && g.openedAt === null);
  const seen = announced();
  const fresh = sealed.filter((g) => !seen.has(g.id));
  if (fresh.length === 0) return;
  markAnnounced(fresh.map((g) => g.id));
  // newest first from the server: the banner shows that one, and how many more came
  const newest = fresh.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
  showBanner(newest, fresh.length - 1);
  systemNotification(newest, fresh.length);
}

/** The live `gifts` event (live.ts): reload, then say what happened. */
export async function giftsEvent(event: GiftEvent): Promise<void> {
  if (event.type === "received") {
    await catchUpGifts();
    return;
  }
  await loadGifts();
  const gift = findGift(event.giftId);
  if (event.type === "opened") toast(`${event.by.name} opened your song${gift ? ` “${gift.track.title}”` : ""}`, "ok");
  else if (event.type === "reacted" && gift?.reaction) toast(`${event.by.name} reacted ${gift.reaction} to “${gift.track.title}”`, "ok");
  else if (event.type === "unsent") dismissBanner(event.giftId);
}

// ---------------------------------------------------------------- the banner

let bannerTimer = 0;
const BANNER_MS = 10_000;

function themeStyle(theme: Gift["theme"]): string {
  const info = GIFT_THEMES[theme] ?? GIFT_THEMES.love;
  return `--g1:${info.gradient[0]};--g2:${info.gradient[1]};--ga:${info.accent}`;
}

/** The banner card at the top of the page: "💌 <name> sent you a song", Open / Later. */
function showBanner(gift: Gift, more: number): void {
  dismissBanner();
  const info = GIFT_THEMES[gift.theme] ?? GIFT_THEMES.love;
  const banner = document.createElement("div");
  banner.className = "gift-banner";
  banner.dataset.id = String(gift.id);
  banner.setAttribute("role", "status");
  banner.setAttribute("style", themeStyle(gift.theme));
  const emojis = (gift.emojis.length ? gift.emojis : info.defaultEmojis).slice(0, 3).join(" ");
  banner.innerHTML = `
    <span class="gift-banner-glyph" aria-hidden="true">${esc(info.glyph)}</span>
    <span class="gift-banner-text">
      <span class="gift-banner-title">${esc(gift.from.name)} sent you a song</span>
      <span class="gift-banner-sub">${esc(emojis)}${more > 0 ? ` · and ${more} more waiting` : " · tap Open to unwrap it"}</span>
    </span>
    <span class="gift-banner-actions">
      <button class="gift-banner-open" data-action="msg-banner-open" data-id="${gift.id}">Open</button>
      <button class="gift-banner-later" data-action="msg-banner-later">Later</button>
    </span>`;
  document.body.appendChild(banner);
  // in on the next frame, so the slide plays
  requestAnimationFrame(() => banner.classList.add("in"));
  bannerTimer = window.setTimeout(() => dismissBanner(), BANNER_MS);
}

/** Slide the banner out (only the one for `giftId`, when given). */
function dismissBanner(giftId?: number): void {
  const banner = document.querySelector<HTMLElement>(".gift-banner");
  if (!banner || (giftId !== undefined && banner.dataset.id !== String(giftId))) return;
  window.clearTimeout(bannerTimer);
  banner.classList.remove("in");
  banner.classList.add("out");
  window.setTimeout(() => banner.remove(), 260);
}

/**
 * A system notification while the page is hidden — only with permission already granted
 * (never asked for here). Desktop browsers take `new Notification`; Android's Chrome only
 * shows them through the service worker.
 */
function systemNotification(gift: Gift, count: number): void {
  if (document.visibilityState !== "hidden" || typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const title = count > 1 ? `${count} songs are waiting for you` : `${gift.from.name} sent you a song ${GIFT_THEMES[gift.theme]?.glyph ?? "💌"}`;
  const options: NotificationOptions = { body: "Open mousa to unwrap it", tag: `mousa-gift-${gift.id}`, icon: "/icons/icon-192.png" };
  try {
    const note = new Notification(title, options);
    note.onclick = () => {
      window.focus();
      note.close();
      // the reveal needs a tap to start sound: take them to the gift, the Open is theirs
      showConversation(gift.from.id);
    };
  } catch {
    void navigator.serviceWorker?.getRegistration().then((reg) => reg?.showNotification(title, options)).catch(() => undefined);
  }
}

// ---------------------------------------------------------------- opening, replaying, reacting

/** How "Play the whole song" reaches the player (main.ts owns it): set by installGifts. */
let playTrack: (track: Track) => void = () => undefined;

function revealGift(gift: Gift): RevealGift {
  return {
    from: gift.from,
    to: gift.to,
    track: gift.track,
    theme: gift.theme,
    emojis: gift.emojis,
    note: gift.note,
    startMs: gift.startMs,
    endMs: gift.endMs,
    reaction: gift.reaction,
  };
}

async function react(id: number, emoji: string | null): Promise<void> {
  await guard("react", async () => {
    await api.reactGift(id, emoji);
    await loadGifts();
  });
}

function playWhole(gift: Gift): void {
  stopClip();
  playTrack(gift.track);
}

/**
 * Open a gift: a sealed one sent to me goes through the whole reveal (the tap on its Open is
 * what marks it opened on the server and lets the browser start the sound); anything else is
 * replayed.
 */
export function openGiftFlow(id: number): void {
  const gift = findGift(id);
  if (!gift) return;
  if (gift.direction !== "in" || gift.openedAt !== null) {
    replayGift(id);
    return;
  }
  dismissBanner(id);
  openGiftReveal({
    gift: revealGift(gift),
    mode: "open",
    onOpened: () =>
      void guard("open the song", async () => {
        await api.openGift(id);
        await loadGifts();
      }),
    onReact: (emoji) => react(id, emoji),
    onPlayFull: () => playWhole(gift),
  });
}

/** Watch a gift again (sent or received): straight to the revealed card. */
export function replayGift(id: number): void {
  const gift = findGift(id);
  if (!gift) return;
  openGiftReveal({
    gift: revealGift(gift),
    mode: "replay",
    ...(gift.direction === "in" ? { onReact: (emoji: string | null) => react(id, emoji) } : {}),
    onPlayFull: () => playWhole(gift),
  });
}

async function unsend(id: number): Promise<void> {
  const gift = findGift(id);
  if (!gift || gift.direction !== "out" || gift.openedAt !== null) return;
  if (!window.confirm(`Unsend “${gift.track.title}”? ${gift.to.name} will not see it any more.`)) return;
  await api.unsendGift(id);
  toast("Unsent", "ok");
  await loadGifts();
}

/** Show one conversation in the Messages view (a phone shows that thread alone). */
export function showConversation(personId: string): void {
  setState({ view: "messages", messagesWith: personId });
  void guard("messages", loadGifts);
}

/** Actions named `msg-…`. Returns void; failures surface as toasts through guard(). */
export function handleGiftsAction(action: string, target: HTMLElement): void {
  const id = Number(target.dataset.id);
  const user = target.dataset.user ?? "";
  const run = (label: string, fn: () => Promise<void>) => void guard(label, fn);
  switch (action) {
    case "msg-select":
      setState({ messagesWith: user || null });
      break;
    case "msg-back":
      setState({ messagesWith: null });
      break;
    case "msg-open":
    case "msg-banner-open":
      openGiftFlow(id);
      break;
    case "msg-replay":
      replayGift(id);
      break;
    case "msg-banner-later":
      dismissBanner();
      break;
    case "msg-unsend":
      run("unsend", () => unsend(id));
      break;
    case "msg-react-toggle": {
      // the reaction row under a bubble: shown in place, no redraw
      const row = document.querySelector<HTMLElement>(`.msg-react-row[data-id="${id}"]`);
      if (row) row.hidden = !row.hidden;
      break;
    }
    case "msg-react": {
      const emoji = target.dataset.emoji ?? "";
      // tapping the one already picked takes it back
      const current = findGift(id)?.reaction ?? null;
      void react(id, emoji && emoji !== current ? emoji : null);
      break;
    }
    case "msg-compose":
      // from a person (the thread footer, the Friends page)
      openGiftComposer({ to: user ? personById(user) : null });
      break;
    case "msg-compose-track":
      // from a song (its menu): one the server knows even if no list here holds it
      run("send a song", async () => {
        const trackId = Number(target.dataset.track);
        const track = trackById(trackId) ?? (await api.track(trackId));
        openGiftComposer({ track });
      });
      break;
    case "msg-notify":
      run("notifications", async () => {
        if (typeof Notification === "undefined") return;
        const answer = await Notification.requestPermission();
        if (answer === "granted") toast("Notifications on — you will hear about new songs even in another tab", "ok");
        // the header's button goes either way
        setState({ gifts: { ...getState().gifts } });
      });
      break;
  }
}

/** A person by id: a friend, else someone from the gift history. */
export function personById(id: string): { id: string; name: string; image: string | null } | null {
  const state = getState();
  const friend = state.friends.overview?.friends.find((f) => f.id === id);
  if (friend) return { id: friend.id, name: friend.name, image: friend.image };
  for (const gift of state.gifts.overview?.gifts ?? []) {
    if (gift.from.id === id) return gift.from;
    if (gift.to.id === id) return gift.to;
  }
  return null;
}

/** A song this device holds in some list (the menus' tracks come from these). */
function trackById(id: number): Track | null {
  const state = getState();
  const lists: Track[][] = [state.library, state.home.tracks, state.recent, state.currentPlaylist?.tracks ?? [], state.player?.queue.map((q) => q.track) ?? []];
  for (const list of lists) {
    const found = list.find((t) => t.id === id);
    if (found) return found;
  }
  if (state.player?.track?.id === id) return state.player.track;
  return null;
}

// ---------------------------------------------------------------- wiring

let baseTitle = "";

/** The page title says how many gifts wait: "(2) mousa". */
function syncTitle(): void {
  if (!baseTitle) baseTitle = titleWithCount(document.title, 0);
  const next = titleWithCount(baseTitle, unopenedGifts());
  if (document.title !== next) document.title = next;
}

/**
 * Once at start (main.ts): how "Play the whole song" plays, the title count, and a fresh list
 * for a new account.
 */
export function installGifts(options: { playTrack(track: Track): void }): void {
  playTrack = options.playTrack;
  subscribe((_state, changed) => {
    if (changed.has("gifts")) syncTitle();
  });
  let accountId = currentAccount()?.id ?? null;
  onAccountChange(() => {
    // the same account said again (a /api/me refresh): nothing to throw away
    const id = currentAccount()?.id ?? null;
    if (id === accountId) return;
    accountId = id;
    dismissBanner();
    setState({ gifts: { ...EMPTY_GIFTS }, messagesWith: null });
    if (id) void guard("messages", catchUpGifts);
  });
}
