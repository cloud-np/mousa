/**
 * The pure parts of the context menus and the search inside a playlist: where a menu goes
 * (web/src/placement.ts) and what a typed filter matches (web/src/text-filter.ts).
 */
import { describe, expect, test } from "bun:test";
import { trackMenuEntries } from "../../web/src/track-menu.ts";
import { placeAtPoint, placeBeside, placeUnder } from "../../web/src/placement.ts";
import { putBack } from "../../web/src/undo.ts";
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
    // Greek: an accent, capitals, and the sigma that ends a word
    expect(foldText("ΆΣΜΑΤΟΣ")).toBe(foldText("άσματος"));
    expect(trackMatches({ title: "Ο Δρόμος", artist: "Λοΐζος" }, filterWords("ΔΡΟΜΟΣ λοιζοσ"))).toBe(true);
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

describe("Undo after removing a song from a playlist", () => {
  test("it goes back where it was", () => {
    expect(putBack([1, 3, 4, 2], 2, [1, 2, 3, 4])).toEqual([1, 2, 3, 4]);
    expect(putBack([2, 3, 1], 1, [1, 2, 3])).toEqual([1, 2, 3]);
    expect(putBack([1, 2, 3], 3, [1, 2, 3])).toEqual([1, 2, 3]);
  });

  test("the list changed meanwhile: beside the songs it was beside", () => {
    // 3 went too, 9 is new
    expect(putBack([1, 4, 9, 2], 2, [1, 2, 3, 4])).toEqual([1, 2, 4, 9]);
    // everything after it went
    expect(putBack([1, 9, 2], 2, [1, 2, 3])).toEqual([1, 2, 9]);
    expect(putBack([8, 9, 2], 2, [1, 2, 3])).toEqual([8, 9, 2]);
  });
});

describe("the song menu", () => {
  type Song = Parameters<typeof trackMenuEntries>[0];
  const track = { id: 7, title: "Song", artist: "Band", album: "", readOnly: false } as Song;
  const actions = (place: Parameters<typeof trackMenuEntries>[1], song: Song = track) =>
    trackMenuEntries(song, place).map((e) => (e === "separator" ? e : e.action));
  const DEVICE = ["download-track", "cancel-download", "remove-download"];
  const deviceActions = (place: Parameters<typeof trackMenuEntries>[1], song?: Song) =>
    actions(place, song).filter((action) => DEVICE.includes(action));

  test("one download entry, by where the song stands on this device", () => {
    expect(deviceActions({})).toEqual(["download-track"]);
    expect(deviceActions({ queued: true })).toEqual(["cancel-download"]);
    expect(deviceActions({ stored: true })).toEqual(["remove-download"]);
    // a song's menu is the same in every list: a playlist row offers it too
    expect(deviceActions({ playlistId: 3 })).toEqual(["download-track"]);
  });

  test("Play is in every song's menu but the playing one's, which has the sleep timer", () => {
    expect(actions({})[0]).toBe("play-track");
    expect(actions({ playlistId: 3, inList: true })[0]).toBe("play-from-row");
    expect(actions({ queueIndex: 2 })[0]).toBe("jump-queue");
    const playing = actions({ playing: true });
    expect(playing.filter((action) => action.startsWith("play-") && action !== "play-artist")).toEqual([]);
    expect(playing).toContain("sleep-timer");
    expect(actions({})).not.toContain("sleep-timer");
  });

  test("a song whose file is missing cannot be downloaded, but a downloaded one can be removed", () => {
    const missing = { ...track, missing: true } as Song;
    expect(deviceActions({}, missing)).toEqual([]);
    expect(deviceActions({ stored: true }, missing)).toEqual(["remove-download"]);
  });

  test("the download entry comes before Delete from library", () => {
    const entries = actions({ stored: true });
    expect(entries.indexOf("remove-download")).toBeLessThan(entries.indexOf("delete-track"));
    const fresh = actions({});
    expect(fresh.indexOf("download-track")).toBeLessThan(fresh.indexOf("delete-track"));
  });
});
