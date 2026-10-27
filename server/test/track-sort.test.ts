/** The "Sort by" order shared by the queue (player.ts) and the playlist page (store.ts). */
import { describe, expect, test } from "bun:test";
import { defaultDesc, sortDirectionLabel, sortedIndices, type SortableTrack } from "../src/track-sort.ts";

function track(title: string, extra: Partial<SortableTrack> = {}): SortableTrack {
  return { title, artist: "X", album: null, durationMs: 1000, addedAt: 0, ...extra };
}

const titles = (list: SortableTrack[], order: number[]) => order.map((i) => list[i]!.title);

describe("sorting songs", () => {
  test("title: case, accents and numbers as a person reads them", () => {
    const list = [track("track 10"), track("Éclair"), track("apple"), track("track 2")];
    expect(titles(list, sortedIndices(list, { by: "title", desc: false }))).toEqual(["apple", "Éclair", "track 2", "track 10"]);
    expect(titles(list, sortedIndices(list, { by: "title", desc: true }))).toEqual(["track 10", "track 2", "Éclair", "apple"]);
  });

  test("artist: album by album, each in disc and track order", () => {
    const list = [
      track("b2", { artist: "B", album: "Two", trackNumber: 1 }),
      track("a1-2", { artist: "A", album: "One", trackNumber: 2 }),
      track("a1-1", { artist: "A", album: "One", trackNumber: 1 }),
      track("a1-d2", { artist: "A", album: "One", discNumber: 2, trackNumber: 1 }),
    ];
    expect(titles(list, sortedIndices(list, { by: "artist", desc: false }))).toEqual(["a1-1", "a1-2", "a1-d2", "b2"]);
    // turned round, the artists flip; each album keeps its own order
    expect(titles(list, sortedIndices(list, { by: "artist", desc: true }))).toEqual(["b2", "a1-1", "a1-2", "a1-d2"]);
  });

  test("blanks go last either way; ties keep their order", () => {
    const list = [track("none"), track("z", { album: "Z" }), track("a", { album: "A" }), track("none 2")];
    expect(titles(list, sortedIndices(list, { by: "album", desc: false }))).toEqual(["a", "z", "none", "none 2"]);
    expect(titles(list, sortedIndices(list, { by: "album", desc: true }))).toEqual(["z", "a", "none", "none 2"]);
  });

  test("date added starts newest first; duration shortest first", () => {
    expect(defaultDesc("added")).toBe(true);
    expect(defaultDesc("duration")).toBe(false);
    const list = [track("old", { addedAt: 1, durationMs: 300 }), track("new", { addedAt: 3, durationMs: 100 }), track("mid", { addedAt: 2, durationMs: 200 })];
    expect(titles(list, sortedIndices(list, { by: "added", desc: true }))).toEqual(["new", "mid", "old"]);
    expect(titles(list, sortedIndices(list, { by: "duration", desc: false }))).toEqual(["new", "mid", "old"]);
    expect(sortDirectionLabel({ by: "added", desc: true })).toBe("Newest first");
  });
});
