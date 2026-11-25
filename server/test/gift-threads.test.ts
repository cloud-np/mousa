/**
 * The Messages view's logic (web/src/gift-threads.ts): who the conversations are and in what
 * order, the preview line under each name — which must never give away a sealed gift's song —
 * the thread's day separators, and the small labels (clip range, page title count).
 */
import { describe, expect, test } from "bun:test";
import type { Gift, PersonRef } from "../src/types.ts";
import {
  buildConversations,
  clipLabel,
  countUnopened,
  dayLabel,
  previewLine,
  threadItems,
  titleWithCount,
} from "../../web/src/gift-threads.ts";

const me: PersonRef = { id: "me", name: "Me", image: null };
const ana: PersonRef = { id: "ana", name: "Ana", image: null };
const bo: PersonRef = { id: "bo", name: "Bo", image: null };
const cy: PersonRef = { id: "cy", name: "Cy", image: null };

const HOUR = 3_600_000;
const NOW = new Date(2026, 10, 25, 15, 0).getTime();

let nextId = 1;
function gift(other: PersonRef, direction: "in" | "out", over: Partial<Gift> = {}): Gift {
  return {
    id: nextId++,
    direction,
    from: direction === "in" ? other : me,
    to: direction === "in" ? me : other,
    track: { id: 1, title: "Secret Song", artist: "Band", durationMs: 200_000 } as Gift["track"],
    theme: "love",
    emojis: [],
    note: "",
    startMs: null,
    endMs: null,
    createdAt: NOW - HOUR,
    openedAt: null,
    reaction: null,
    reactedAt: null,
    ...over,
  };
}

describe("the preview line", () => {
  test("a sealed gift to me never names its song", () => {
    const line = previewLine(gift(ana, "in"));
    expect(line).toBe("💌 Sent you a song");
    expect(line).not.toContain("Secret Song");
  });

  test("once opened (or reacted to) it can", () => {
    expect(previewLine(gift(ana, "in", { openedAt: NOW }))).toBe("Sent you “Secret Song”");
    expect(previewLine(gift(ana, "in", { openedAt: NOW, reaction: "🔥", reactedAt: NOW }))).toBe("You reacted 🔥 to “Secret Song”");
  });

  test("mine: sent, opened, then their reaction", () => {
    expect(previewLine(gift(ana, "out"))).toBe("You sent “Secret Song”");
    expect(previewLine(gift(ana, "out", { openedAt: NOW }))).toBe("Opened “Secret Song”");
    expect(previewLine(gift(ana, "out", { openedAt: NOW - 1, reaction: "❤️", reactedAt: NOW }))).toBe("Reacted ❤️ to “Secret Song”");
  });
});

describe("conversations", () => {
  test("friends and anyone with history, by latest activity; quiet friends last, by name", () => {
    const gifts = [
      gift(bo, "out", { createdAt: NOW - 5 * HOUR }),
      // an old gift Ana only just opened: her activity is the newest
      gift(ana, "out", { createdAt: NOW - 9 * HOUR, openedAt: NOW - HOUR }),
      // Cy is no longer a friend, but the history stays
      gift(cy, "in", { createdAt: NOW - 3 * HOUR }),
    ];
    const zed: PersonRef = { id: "zed", name: "Zed", image: null };
    const adam: PersonRef = { id: "adam", name: "adam", image: null };
    const list = buildConversations(gifts, [ana, bo, zed, adam]);
    expect(list.map((c) => c.person.id)).toEqual(["ana", "cy", "bo", "adam", "zed"]);
    expect(list.find((c) => c.person.id === "cy")?.friend).toBe(false);
    expect(list.find((c) => c.person.id === "zed")?.preview).toBe("");
  });

  test("counts unopened gifts from each person, and the thread reads oldest first", () => {
    const later = gift(ana, "in", { createdAt: NOW - HOUR });
    const earlier = gift(ana, "in", { createdAt: NOW - 2 * HOUR, openedAt: NOW - HOUR });
    const sealed = gift(ana, "in", { createdAt: NOW - 3 * HOUR });
    const [conversation] = buildConversations([later, earlier, sealed], [ana]);
    expect(conversation?.unopened).toBe(2);
    expect(conversation?.gifts.map((g) => g.id)).toEqual([sealed.id, earlier.id, later.id]);
    expect(countUnopened([later, earlier, sealed, gift(bo, "out")])).toBe(2);
  });
});

describe("the thread", () => {
  test("a day separator before each new day", () => {
    const yesterday = NOW - 24 * HOUR;
    const gifts = [gift(ana, "in", { createdAt: NOW - HOUR }), gift(ana, "out", { createdAt: yesterday }), gift(ana, "in", { createdAt: NOW - 2 * HOUR })];
    const items = threadItems(gifts, NOW);
    expect(items.map((i) => (i.kind === "day" ? i.label : "gift"))).toEqual(["Yesterday", "gift", "Today", "gift", "gift"]);
  });

  test("today, yesterday, then the date", () => {
    expect(dayLabel(NOW - HOUR, NOW)).toBe("Today");
    expect(dayLabel(NOW - 24 * HOUR, NOW)).toBe("Yesterday");
    expect(dayLabel(NOW - 30 * 24 * HOUR, NOW)).not.toMatch(/Today|Yesterday/);
  });
});

describe("labels", () => {
  test("the clip a gift plays, or none for the whole song", () => {
    expect(clipLabel(null, null, 200_000)).toBeNull();
    expect(clipLabel(45_000, 80_000, 200_000)).toBe("0:45 – 1:20");
    expect(clipLabel(45_000, null, 200_000)).toBe("0:45 – 3:20");
    expect(clipLabel(null, 30_000, 200_000)).toBe("0:00 – 0:30");
    expect(clipLabel(0, 200_000, 200_000)).toBeNull();
    expect(clipLabel(10_000, null, 0)).toBe("0:10 – end");
  });

  test("the page title counts unopened gifts, replacing an older count", () => {
    expect(titleWithCount("mousa", 2)).toBe("(2) mousa");
    expect(titleWithCount("(2) mousa", 3)).toBe("(3) mousa");
    expect(titleWithCount("(3) mousa", 0)).toBe("mousa");
    expect(titleWithCount("mousa", 120)).toBe("(99+) mousa");
  });
});
