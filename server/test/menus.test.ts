/**
 * The pure parts of the context menus and the search inside a playlist: where a menu goes
 * (web/src/placement.ts) and what a typed filter matches (web/src/text-filter.ts).
 */
import { describe, expect, test } from "bun:test";
import { trackMenuEntries } from "../../web/src/track-menu.ts";
import { placeAtPoint, placeBeside, placeUnder } from "../../web/src/placement.ts";
import { filterWords, foldText, textMatches, trackMatches } from "../../web/src/text-filter.ts";

const screen = { width: 1200, height: 800 };
const menu = { width: 220, height: 300 };

describe("placing a menu", () => {
  test("at a right-click: down and to the right of the pointer", () => {
    expect(placeAtPoint(100, 100, menu, screen)).toEqual({ left: 100, top: 100 });
  });

  test("near the right or bottom edge it opens the other way", () => {
    expect(placeAtPoint(1150, 100, menu, screen)).toEqual({ left: 930, top: 100 });
    expect(placeAtPoint(100, 700, menu, screen)).toEqual({ left: 100, top: 400 });
    expect(placeAtPoint(1150, 700, menu, screen)).toEqual({ left: 930, top: 400 });
  });

  test("it stays inside the viewport, even when it is taller than the room either side", () => {
    const tall = { width: 220, height: 700 };
    const spot = placeAtPoint(100, 400, tall, screen);
    expect(spot.top).toBeGreaterThanOrEqual(8);
    expect(spot.top + tall.height).toBeLessThanOrEqual(screen.height - 8);
    // bigger than the screen: pinned to the top margin (the panel scrolls)
    expect(placeAtPoint(100, 400, { width: 220, height: 900 }, screen).top).toBe(8);
  });

  test("under a ⋯ button, right edges lined up; above it at the bottom of the screen", () => {
    const button = { left: 900, top: 200, width: 28, height: 28 };
    expect(placeUnder(button, menu, screen)).toEqual({ left: 708, top: 232 });
    expect(placeUnder({ ...button, top: 700 }, menu, screen)).toEqual({ left: 708, top: 396 });
    // a button at the left edge: the menu does not leave the screen
    expect(placeUnder({ ...button, left: 10 }, menu, screen).left).toBe(8);
  });

  test("a submenu beside its menu, level with the item; on the left when the right has no room", () => {
    const parent = { left: 100, top: 100, width: 220, height: 300 };
    const item = { left: 104, top: 180, width: 212, height: 36 };
    expect(placeBeside(item, parent, menu, screen)).toEqual({ left: 318, top: 176 });
    const atRight = { ...parent, left: 900 };
    expect(placeBeside({ ...item, left: 904 }, atRight, menu, screen)).toEqual({ left: 682, top: 176 });
  });
});

describe("the search inside a playlist", () => {
  const halo = { title: "Halo", artist: "Beyoncé", album: "I Am... Sasha Fierce" };

  test("case and accents do not matter", () => {
    expect(foldText("Beyoncé Ölüm")).toBe("beyonce olum");
    expect(trackMatches(halo, filterWords("BEYONCE"))).toBe(true);
    expect(trackMatches(halo, filterWords("beyoncé"))).toBe(true);
  });

  test("every word has to be somewhere in the title, artist or album", () => {
    expect(trackMatches(halo, filterWords("beyonce halo"))).toBe(true);
    expect(trackMatches(halo, filterWords("halo sasha"))).toBe(true);
    expect(trackMatches(halo, filterWords("halo adele"))).toBe(false);
    // words, not one phrase: in any order
    expect(trackMatches(halo, filterWords("fierce halo"))).toBe(true);
  });

  test("a blank filter matches everything; a missing artist or album is no match, not an error", () => {
    expect(filterWords("   ")).toEqual([]);
    expect(trackMatches(halo, filterWords(""))).toBe(true);
    expect(trackMatches({ title: "Untitled", artist: null, album: null }, filterWords("untitled"))).toBe(true);
    expect(trackMatches({ title: "Untitled", artist: null, album: null }, filterWords("null"))).toBe(false);
  });

  test("a word does not run across title and artist", () => {
    expect(trackMatches({ title: "Sun", artist: "Day", album: null }, filterWords("sunday"))).toBe(false);
  });

  test("the playlist names of a menu's Find field match the same way", () => {
    expect(textMatches("Café del Mar", filterWords("cafe mar"))).toBe(true);
    expect(textMatches("Workout", filterWords("chill"))).toBe(false);
  });
});

describe("the song menu", () => {
  const track = { id: 7, title: "Song", artist: "Band", album: "", readOnly: false } as Parameters<typeof trackMenuEntries>[0];
  const actions = (stored: boolean) => trackMenuEntries(track, { stored }).map((e) => (e === "separator" ? e : e.action));

  test("offers Remove download only for a song stored on this device, before Delete from library", () => {
    expect(actions(false)).not.toContain("remove-download");
    const stored = actions(true);
    expect(stored).toContain("remove-download");
    expect(stored.indexOf("remove-download")).toBeLessThan(stored.indexOf("delete-track"));
  });
});
