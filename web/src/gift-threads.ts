/**
 * Song gifts: the Messages view's logic, kept apart from the DOM so a test can check it —
 * who the conversations are and in what order, the one-line preview under each name (which
 * must never give away what a sealed gift holds), the thread's items with day separators,
 * and the little labels a gift wears.
 *
 * A thread is a list of items rather than of gifts so text messages can slot in later as
 * another `kind` without the view or the ordering changing shape.
 */
import type { Gift, PersonRef } from "../../server/src/types.ts";
import { GIFT_THEMES } from "./gift-themes.ts";

export interface Conversation {
  person: PersonRef;
  /** everything between us, oldest first (the order the thread reads in) */
  gifts: Gift[];
  /** the latest thing that happened between us (sent, opened, reacted); 0 with no history */
  lastActivity: number;
  /** gifts from them I have not opened yet */
  unopened: number;
  /** the line under the name ("" with no history) */
  preview: string;
  /** we are friends now (a song can be sent) */
  friend: boolean;
}

/** The other person in a gift, as I see it. */
export function otherPerson(gift: Gift): PersonRef {
  return gift.direction === "in" ? gift.from : gift.to;
}

/** When the gift last changed: sent, opened or reacted to. */
export function giftActivity(gift: Gift): number {
  return Math.max(gift.createdAt, gift.openedAt ?? 0, gift.reactedAt ?? 0);
}

/** “Title”, with curly quotes the way the rest of the app quotes a song. */
function quoted(title: string): string {
  return `“${title}”`;
}

/**
 * The preview line for a conversation, from its latest gift. A sealed gift to me says only
 * that something came (its glyph and "Sent you a song") — the song is the surprise.
 */
export function previewLine(gift: Gift): string {
  const latest = giftActivity(gift);
  if (gift.direction === "in") {
    if (gift.openedAt === null) return `${GIFT_THEMES[gift.theme]?.glyph ?? "💌"} Sent you a song`;
    if (gift.reaction && gift.reactedAt !== null && gift.reactedAt >= latest) return `You reacted ${gift.reaction} to ${quoted(gift.track.title)}`;
    return `Sent you ${quoted(gift.track.title)}`;
  }
  if (gift.reaction && gift.reactedAt !== null && gift.reactedAt >= latest) return `Reacted ${gift.reaction} to ${quoted(gift.track.title)}`;
  if (gift.openedAt !== null && gift.openedAt >= latest) return `Opened ${quoted(gift.track.title)}`;
  return `You sent ${quoted(gift.track.title)}`;
}

/**
 * Everyone I can talk to: my friends plus anyone I have gift history with (an unfriended
 * person's history stays visible). Ordered by the latest activity; people with none follow,
 * by name.
 */
export function buildConversations(gifts: readonly Gift[], friends: readonly PersonRef[]): Conversation[] {
  const byId = new Map<string, Conversation>();
  const friendIds = new Set(friends.map((f) => f.id));
  const get = (person: PersonRef) => {
    let conversation = byId.get(person.id);
    if (!conversation) {
      conversation = { person, gifts: [], lastActivity: 0, unopened: 0, preview: "", friend: friendIds.has(person.id) };
      byId.set(person.id, conversation);
    }
    return conversation;
  };
  for (const friend of friends) get(friend);
  for (const gift of gifts) {
    const conversation = get(otherPerson(gift));
    conversation.gifts.push(gift);
    if (gift.direction === "in" && gift.openedAt === null) conversation.unopened++;
  }
  for (const conversation of byId.values()) {
    conversation.gifts.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
    let latest: Gift | null = null;
    for (const gift of conversation.gifts) {
      if (!latest || giftActivity(gift) >= giftActivity(latest)) latest = gift;
    }
    if (latest) {
      conversation.lastActivity = giftActivity(latest);
      conversation.preview = previewLine(latest);
      // the freshest name and picture: the history may hold an older one
      const fresh = otherPerson(conversation.gifts[conversation.gifts.length - 1]!);
      if (!friendIds.has(conversation.person.id)) conversation.person = fresh;
    }
  }
  return [...byId.values()].sort(
    (a, b) => b.lastActivity - a.lastActivity || a.person.name.localeCompare(b.person.name, undefined, { sensitivity: "base" }),
  );
}

// ---------------------------------------------------------------- the thread

export type ThreadItem = { kind: "day"; key: string; label: string } | { kind: "gift"; key: string; gift: Gift };

/** Local midnight of a moment, as a key two moments of the same day share. */
function dayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/** "Today", "Yesterday", a weekday within the week, else the date (with the year when not this one). */
export function dayLabel(at: number, now: number = Date.now()): string {
  const day = new Date(at);
  const today = new Date(now);
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((midnight(today) - midnight(day)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days > 1 && days < 7) return day.toLocaleDateString(undefined, { weekday: "long" });
  return day.toLocaleDateString(undefined, {
    day: "numeric",
    month: "long",
    ...(day.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}),
  });
}

/** A conversation's gifts, oldest first, with a day separator before each new day. */
export function threadItems(gifts: readonly Gift[], now: number = Date.now()): ThreadItem[] {
  const items: ThreadItem[] = [];
  let lastDay = "";
  for (const gift of [...gifts].sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)) {
    const key = dayKey(gift.createdAt);
    if (key !== lastDay) {
      items.push({ kind: "day", key: `day:${key}`, label: dayLabel(gift.createdAt, now) });
      lastDay = key;
    }
    items.push({ kind: "gift", key: `gift:${gift.id}`, gift });
  }
  return items;
}

// ---------------------------------------------------------------- labels

/** 83000 → "1:23". */
export function clockTime(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** The part of the song a gift plays ("0:45 – 1:20"), or null for the whole song. */
export function clipLabel(startMs: number | null, endMs: number | null, durationMs: number): string | null {
  if (startMs === null && endMs === null) return null;
  const start = startMs ?? 0;
  const end = endMs ?? (durationMs > 0 ? durationMs : null);
  if (start === 0 && end !== null && durationMs > 0 && end >= durationMs) return null;
  return `${clockTime(start)} – ${end === null ? "end" : clockTime(end)}`;
}

/** The page title with "(n) " in front while gifts wait unopened; an older count is replaced. */
export function titleWithCount(title: string, unopened: number): string {
  const bare = title.replace(/^\(\d+\+?\) /, "");
  return unopened > 0 ? `(${unopened > 99 ? "99+" : unopened}) ${bare}` : bare;
}

/** How many gifts sent to me are still sealed. */
export function countUnopened(gifts: readonly Gift[]): number {
  return gifts.filter((g) => g.direction === "in" && g.openedAt === null).length;
}
