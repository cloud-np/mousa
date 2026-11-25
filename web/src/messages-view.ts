/**
 * The Messages view (drawn from state.gifts and state.friends, loaded by gifts.ts): the people
 * I can send songs to, and a chat-like thread per person — received gifts on the left, mine on
 * the right, oldest at the top, day separators between days.
 *
 * Wide screens show the list and the thread side by side; a phone shows the list, then one
 * thread (state.messagesWith) with the top bar's back arrow returning to the list.
 *
 * A sealed gift sent to me never gives away its song here: a card in the theme's colours with
 * the cover blurred past recognition, the sender's emoji and "Tap to open". The thread is made
 * of items (gift-threads.ts) so text messages can join them later.
 */
import { coverUrl, type Gift, type Track } from "./api.ts";
import { avatar } from "./friends-view.ts";
import { GIFT_REACTIONS, GIFT_THEMES } from "./gift-themes.ts";
import { buildConversations, clipLabel, threadItems, type Conversation } from "./gift-threads.ts";
import type { AppState } from "./store.ts";
import { esc, icon } from "./ui.ts";

/** Everyone in the list, from the state (friends, plus anyone with history). */
export function conversationsOf(state: AppState): Conversation[] {
  const friends = state.friends.overview?.friends ?? [];
  return buildConversations(state.gifts.overview?.gifts ?? [], friends);
}

/** The conversation shown: the chosen one, else (wide screens) the most recent. */
function openConversation(state: AppState, conversations: Conversation[]): Conversation | null {
  if (state.messagesWith) {
    const chosen = conversations.find((c) => c.person.id === state.messagesWith);
    if (chosen) return chosen;
  }
  return conversations[0] ?? null;
}

/** The phone's top bar title: the person whose thread is open, else "Messages". */
export function messagesTitle(state: AppState): string {
  if (!state.messagesWith) return "Messages";
  return conversationsOf(state).find((c) => c.person.id === state.messagesWith)?.person.name ?? "Messages";
}

function themeStyle(gift: Gift): string {
  const info = GIFT_THEMES[gift.theme] ?? GIFT_THEMES.love;
  return `--g1:${esc(info.gradient[0])};--g2:${esc(info.gradient[1])};--ga:${esc(info.accent)}`;
}

function cover(track: Track, cls: string): string {
  const url = coverUrl(track);
  return url
    ? `<img class="${cls}" src="${esc(url)}" alt="" loading="lazy" decoding="async" onerror="this.classList.add('art-broken');this.removeAttribute('src')">`
    : `<span class="${cls} msg-cover-none" aria-hidden="true">${icon("musicNote")}</span>`;
}

function clockOf(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

function giftEmojis(gift: Gift): string[] {
  const own = gift.emojis.length ? gift.emojis : (GIFT_THEMES[gift.theme]?.defaultEmojis ?? []);
  return own.slice(0, 3);
}

// ---------------------------------------------------------------- the list

function conversationRow(c: Conversation, active: boolean): string {
  const sub = c.preview || (c.friend ? "Send them a song" : "");
  return `
    <li>
      <button class="msg-conv${active ? " active" : ""}${c.unopened ? " unread" : ""}" data-action="msg-select" data-user="${esc(c.person.id)}"
              ${active ? 'aria-current="true"' : ""}>
        ${avatar(c.person)}
        <span class="msg-conv-text">
          <span class="msg-conv-name">${esc(c.person.name)}</span>
          <span class="msg-conv-preview">${esc(sub)}</span>
        </span>
        ${c.unopened ? `<span class="badge" aria-label="${c.unopened} unopened">${c.unopened}</span>` : ""}
      </button>
    </li>`;
}

// ---------------------------------------------------------------- the thread

function clipBadge(gift: Gift): string {
  const label = clipLabel(gift.startMs, gift.endMs, gift.track.durationMs);
  return label ? `<span class="msg-clip" title="The part they picked">${esc(label)}</span>` : "";
}

/** A gift sent to me, still sealed: the surprise stays one. */
function sealedCard(gift: Gift): string {
  const info = GIFT_THEMES[gift.theme] ?? GIFT_THEMES.love;
  return `
    <button class="msg-gift msg-sealed" style="${themeStyle(gift)}" data-action="msg-open" data-id="${gift.id}"
            aria-label="A song from ${esc(gift.from.name)} — tap to open">
      <span class="msg-sealed-art" aria-hidden="true">${cover(gift.track, "msg-sealed-cover")}<span class="msg-sealed-glyph">${esc(info.glyph)}</span></span>
      <span class="msg-sealed-text">
        <span class="msg-sealed-emoji" aria-hidden="true">${giftEmojis(gift).map((e) => `<span>${esc(e)}</span>`).join("")}</span>
        <span class="msg-sealed-from">${esc(info.label)} from ${esc(gift.from.name)}</span>
        <span class="msg-sealed-cta">Tap to open</span>
      </span>
    </button>`;
}

/** The song itself: cover (tap to watch it again), title, artist, the part played. */
function songCard(gift: Gift): string {
  return `
    <button class="msg-song" data-action="msg-replay" data-id="${gift.id}" title="Play it again">
      <span class="msg-song-art">${cover(gift.track, "msg-song-cover")}<span class="msg-song-play" aria-hidden="true">${icon("play")}</span></span>
      <span class="msg-song-text">
        <span class="msg-song-title">${esc(gift.track.title)}</span>
        <span class="msg-song-artist">${esc(gift.track.artist)}</span>
        ${clipBadge(gift)}
      </span>
    </button>`;
}

function reactionRow(gift: Gift): string {
  return `
    <div class="msg-react-row" data-id="${gift.id}" hidden>
      ${GIFT_REACTIONS.map(
        (e) =>
          `<button class="msg-react${e === gift.reaction ? " picked" : ""}" data-action="msg-react" data-id="${gift.id}" data-emoji="${esc(e)}"
                   aria-pressed="${e === gift.reaction}" aria-label="React ${esc(e)}">${esc(e)}</button>`,
      ).join("")}
    </div>`;
}

function openedCard(gift: Gift): string {
  const mine = gift.direction === "out";
  const note = gift.note ? `<p class="msg-note">${esc(gift.note)}</p>` : "";
  let reaction = "";
  if (!mine && gift.openedAt !== null) {
    reaction = `
      <button class="msg-reaction-chip${gift.reaction ? "" : " empty"}" data-action="msg-react-toggle" data-id="${gift.id}"
              aria-label="${gift.reaction ? `Your reaction ${esc(gift.reaction)} — change it` : "React"}">
        ${gift.reaction ? esc(gift.reaction) : `<span class="msg-react-add">React</span>`}
      </button>
      ${reactionRow(gift)}`;
  } else if (mine && gift.reaction) {
    reaction = `<span class="msg-reaction-chip theirs" title="${esc(gift.to.name)} reacted">${esc(gift.reaction)}</span>`;
  }
  const sealedMine = mine && gift.openedAt === null;
  return `
    <div class="msg-gift msg-card${sealedMine ? " waiting" : ""}" style="${themeStyle(gift)}">
      ${songCard(gift)}
      ${note}
      ${
        sealedMine
          ? `<div class="msg-waiting"><span>${esc(GIFT_THEMES[gift.theme]?.glyph ?? "💌")} Delivered · not opened yet</span>
               <button class="btn small ghost" data-action="msg-unsend" data-id="${gift.id}">Unsend</button></div>`
          : ""
      }
    </div>
    ${reaction ? `<div class="msg-reaction">${reaction}</div>` : ""}`;
}

function giftItem(gift: Gift): string {
  const mine = gift.direction === "out";
  const sealedForMe = !mine && gift.openedAt === null;
  const status = mine ? (gift.openedAt !== null ? ` · Opened ${clockOf(gift.openedAt)}` : "") : "";
  return `
    <div class="msg-item ${mine ? "out" : "in"}" data-id="${gift.id}">
      ${sealedForMe ? sealedCard(gift) : openedCard(gift)}
      <span class="msg-meta">${esc(clockOf(gift.createdAt))}${esc(status)}</span>
    </div>`;
}

function thread(c: Conversation): string {
  const items = threadItems(c.gifts);
  const body =
    items.length === 0
      ? `<div class="msg-empty-thread">
           ${avatar(c.person)}
           <p>Nothing between you and ${esc(c.person.name)} yet.</p>
           <p class="small muted">Send a song: they see a sealed card, open it, and you hear how they felt.</p>
         </div>`
      : items.map((item) => (item.kind === "day" ? `<div class="msg-day"><span>${esc(item.label)}</span></div>` : giftItem(item.gift))).join("");
  return `
    <section class="msg-thread" aria-label="Songs with ${esc(c.person.name)}">
      <header class="msg-thread-head">
        ${avatar(c.person)}
        <span class="msg-thread-name">${esc(c.person.name)}</span>
        ${c.friend ? "" : `<span class="small muted">not friends any more</span>`}
      </header>
      <div class="msg-thread-scroll" data-with="${esc(c.person.id)}">${body}</div>
      <footer class="msg-thread-foot">
        ${
          c.friend
            ? `<button class="btn primary msg-send" data-action="msg-compose" data-user="${esc(c.person.id)}">Send a song 💌</button>`
            : `<p class="small muted">Songs go to friends only — add ${esc(c.person.name)} again to send one.</p>`
        }
      </footer>
    </section>`;
}

/** The "Enable notifications" button: only while the browser has not been asked yet. */
function notifyButton(): string {
  if (typeof Notification === "undefined" || Notification.permission !== "default") return "";
  return `<button class="btn small" data-action="msg-notify">Enable notifications</button>`;
}

export function renderMessagesView(state: AppState): string {
  const head = (sub: string) => `
    <header class="view-head msg-head">
      <div><h1>Messages</h1><p class="muted">${esc(sub)}</p></div>
      ${notifyButton()}
    </header>`;
  if (!state.gifts.overview) {
    return head(state.gifts.loaded ? "Could not load your songs." : "Loading…");
  }
  const conversations = conversationsOf(state);
  if (conversations.length === 0) {
    return `${head("Songs you and your friends send each other")}
      <div class="empty msg-empty">
        <p class="msg-empty-glyph" aria-hidden="true">💌</p>
        <h2>Send a song to someone</h2>
        <p class="muted">Add a friend first — then pick a song, a vibe and a few words, and they get it as a sealed card to open.</p>
        <button class="btn primary" data-action="set-view" data-view="friends">${icon("group")}<span>Find friends</span></button>
      </div>`;
  }
  const open = openConversation(state, conversations);
  const unopened = conversations.reduce((n, c) => n + c.unopened, 0);
  return `${head(unopened ? `${unopened} song${unopened === 1 ? "" : "s"} waiting to be opened` : "Songs you and your friends send each other")}
    <div class="msg-layout" data-open="${state.messagesWith && open ? "1" : "0"}">
      <nav class="msg-list" aria-label="Conversations">
        <ul>${conversations.map((c) => conversationRow(c, c === open)).join("")}</ul>
      </nav>
      ${open ? thread(open) : ""}
    </div>`;
}

// ---------------------------------------------------------------- keeping the thread's place

/** Where the thread was before a redraw: whose, how far, and whether it was at the newest. */
let place: { with: string; top: number; atEnd: boolean } | null = null;

/** Call just before the view is redrawn. */
export function noteThreadScroll(): void {
  const el = document.querySelector<HTMLElement>(".msg-thread-scroll");
  if (!el) return;
  place = { with: el.dataset.with ?? "", top: el.scrollTop, atEnd: el.scrollHeight - el.scrollTop - el.clientHeight < 80 };
}

/**
 * Just after: a thread opened (or one that was at its newest) shows the newest at the bottom;
 * one scrolled up into the past stays where it was.
 */
export function placeThreadScroll(): void {
  const el = document.querySelector<HTMLElement>(".msg-thread-scroll");
  if (!el) return;
  if (place && place.with === el.dataset.with && !place.atEnd) {
    el.scrollTop = place.top;
    return;
  }
  el.scrollTop = el.scrollHeight;
  // the view's own layout (body[data-view], set by mobile.ts after this render) only bounds the
  // thread's height on the next frame: until then it has nothing to scroll
  requestAnimationFrame(() => {
    if (el.isConnected) el.scrollTop = el.scrollHeight;
  });
}
