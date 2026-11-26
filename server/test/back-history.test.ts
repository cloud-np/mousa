/**
 * The phone's back button (web/src/back-history.ts): the history entries the open layers and
 * the guard hold, and what a back press does. Backing out of the app while music plays used
 * to close an installed app's window, and the music with it; the guard catches that press.
 */
import { describe, expect, test } from "bun:test";
import { GUARD, planPop, planSync, readEntry, rootBackStep, type BackEntry, type HistoryMove } from "../../web/src/back-history.ts";

const FLOOR: BackEntry = { layers: 0, guard: false };
const layer = (layers: number, guard: boolean): BackEntry => ({ layers, guard });

describe("reading an entry", () => {
  test("anything not ours is the app's own entry", () => {
    for (const state of [null, undefined, {}, "x", { mousaLayers: "2" }, { mousaLayers: -1 }]) expect(readEntry(state)).toEqual(FLOOR);
  });

  test("layers and the guard, as recorded", () => {
    expect(readEntry({ mousaLayers: 2 })).toEqual(layer(2, false));
    expect(readEntry({ mousaLayers: 0, mousaGuard: true })).toEqual(GUARD);
    expect(readEntry({ mousaLayers: 1, mousaGuard: true, other: 1 })).toEqual(layer(1, true));
  });
});

describe("bringing history in line (planSync)", () => {
  test("nothing open and no music: nothing to do", () => {
    expect(planSync(FLOOR, 0, false)).toEqual({ kind: "stay" });
  });

  test("music starts at the root: the guard goes in", () => {
    expect(planSync(FLOOR, 0, true)).toEqual({ kind: "push", entries: [GUARD] });
    expect(planSync(GUARD, 0, true)).toEqual({ kind: "stay" });
  });

  test("layers open on top of the guard, which they record", () => {
    expect(planSync(GUARD, 1, true)).toEqual({ kind: "push", entries: [layer(1, true)] });
    expect(planSync(layer(1, true), 3, true)).toEqual({ kind: "push", entries: [layer(2, true), layer(3, true)] });
    // the music and the sheet in one tap: the guard first
    expect(planSync(FLOOR, 1, true)).toEqual({ kind: "push", entries: [GUARD, layer(1, true)] });
  });

  test("with no music, layers open on the app's entry as they always did", () => {
    expect(planSync(FLOOR, 2, false)).toEqual({ kind: "push", entries: [layer(1, false), layer(2, false)] });
    expect(planSync(layer(2, false), 1, false)).toEqual({ kind: "go", delta: -1 });
    expect(planSync(layer(2, false), 0, false)).toEqual({ kind: "go", delta: -2 });
  });

  test("closing layers from the page lands on the guard while the music plays", () => {
    expect(planSync(layer(2, true), 1, true)).toEqual({ kind: "go", delta: -1 });
    expect(planSync(layer(2, true), 0, true)).toEqual({ kind: "go", delta: -2 });
  });

  test("the music stops: the guard comes off — at once at the root, with the last layer otherwise", () => {
    expect(planSync(GUARD, 0, false)).toEqual({ kind: "go", delta: -1 });
    expect(planSync(layer(1, true), 1, false)).toEqual({ kind: "stay" });
    expect(planSync(layer(2, true), 2, false)).toEqual({ kind: "stay" });
    expect(planSync(layer(1, true), 0, false)).toEqual({ kind: "go", delta: -2 });
  });

  test("music started under a layer: the guard waits, and the lowest layer's entry becomes it", () => {
    expect(planSync(layer(1, false), 1, true)).toEqual({ kind: "stay" });
    expect(planSync(layer(1, false), 2, true)).toEqual({ kind: "push", entries: [layer(2, false)] });
    expect(planSync(layer(1, false), 0, true)).toEqual({ kind: "relabel", entry: GUARD });
    // two layers closed at once: back to the lowest first (the next sync relabels it)
    expect(planSync(layer(2, false), 0, true)).toEqual({ kind: "go", delta: -1 });
  });
});

describe("a back press (planPop)", () => {
  test("onto a layer's entry or the guard: close what the entry says is closed", () => {
    expect(planPop(layer(1, true), 2, true)).toBe("follow");
    expect(planPop(GUARD, 1, true)).toBe("follow");
    expect(planPop(GUARD, 0, false)).toBe("follow");
  });

  test("onto the app's own entry with nothing playing: as before", () => {
    expect(planPop(FLOOR, 0, false)).toBe("follow");
    expect(planPop(FLOOR, 1, false)).toBe("follow");
  });

  test("onto the app's own entry while playing: caught at the root, or the guard regained under a layer", () => {
    expect(planPop(FLOOR, 0, true)).toBe("catch");
    expect(planPop(FLOOR, 1, true)).toBe("regain");
  });
});

describe("a caught back at the root (rootBackStep)", () => {
  const at = (view: string, extra: Partial<{ dialog: boolean; queue: boolean; parent: string | null }> = {}) =>
    rootBackStep({ dialog: false, queue: false, view, parent: null, ...extra });

  test("closes what is open first (wider screens keep no entries for those)", () => {
    expect(at("messages", { dialog: true, queue: true })).toEqual({ kind: "close-dialog" });
    expect(at("messages", { queue: true })).toEqual({ kind: "close-queue" });
  });

  test("steps out: a Library page to the Library tab, any other tab to Discover", () => {
    expect(at("playlist", { parent: "playlists" })).toEqual({ kind: "view", view: "playlists" });
    expect(at("playlists")).toEqual({ kind: "view", view: "discover" });
    expect(at("friends")).toEqual({ kind: "view", view: "discover" });
  });

  test("on Discover it stays and says how to leave", () => {
    expect(at("discover")).toEqual({ kind: "hint" });
  });
});

/**
 * A phone's session history and the page on it, wired as mobile.ts wires the planners. It
 * also counts what Chrome punishes: an entry pushed after a back or forward with no tap since,
 * which makes the back button skip the page — closing the app all the same.
 */
class Phone {
  entries: BackEntry[] = [FLOOR];
  at = 0;
  /** layers open (on a phone, each holds an entry) */
  open = 0;
  playing = false;
  /** a tap since the last traversal */
  tapped = false;
  untappedPushes = 0;
  /** back on the first entry: the installed app's window closed, and the music stopped */
  closed = false;
  caught = 0;

  get here(): BackEntry {
    return this.entries[this.at]!;
  }

  /** A tap that changes what is open or playing (syncHistory follows it). */
  tap(change: Partial<Pick<Phone, "open" | "playing">>): void {
    this.tapped = true;
    Object.assign(this, change);
    this.sync();
  }

  back(): void {
    if (this.at === 0) {
      this.closed = true;
      return;
    }
    const openBefore = this.open;
    this.traverse(-1);
    const landed = this.here;
    this.open = Math.min(this.open, landed.layers);
    const step = planPop(landed, openBefore, this.playing);
    if (step !== "follow") {
      this.traverse(1);
      if (this.here.layers > 0 || !this.here.guard) this.entries[this.at] = GUARD;
      if (step === "catch") this.caught++;
    }
    this.sync();
  }

  private sync(): void {
    this.apply(planSync(this.here, this.open, this.playing));
  }

  private apply(move: HistoryMove): void {
    if (move.kind === "push") {
      if (!this.tapped) this.untappedPushes += move.entries.length;
      this.entries = [...this.entries.slice(0, this.at + 1), ...move.entries];
      this.at = this.entries.length - 1;
    } else if (move.kind === "relabel") {
      this.entries[this.at] = move.entry;
    } else if (move.kind === "go") {
      this.traverse(move.delta);
      this.sync();
    }
  }

  private traverse(delta: number): void {
    this.at += delta;
    expect(this.at).toBeGreaterThanOrEqual(0);
    expect(this.at).toBeLessThan(this.entries.length);
    this.tapped = false;
  }
}

describe("backing out of the app while music plays", () => {
  test("back at the root never closes the app, however often it is pressed, and never pushes again", () => {
    const phone = new Phone();
    phone.tap({ playing: true });
    for (let i = 0; i < 6; i++) phone.back();
    expect(phone.closed).toBe(false);
    expect(phone.caught).toBe(6);
    expect(phone.entries).toEqual([FLOOR, GUARD]);
    expect(phone.untappedPushes).toBe(0);
  });

  test("with nothing playing, back at the root closes the app as it always did", () => {
    const phone = new Phone();
    phone.back();
    expect(phone.closed).toBe(true);
  });

  test("paused: the guard comes off, and back leaves", () => {
    const phone = new Phone();
    phone.tap({ playing: true });
    phone.tap({ playing: false });
    expect(phone.at).toBe(0);
    phone.back();
    expect(phone.closed).toBe(true);
  });

  test("Now Playing and the queue close one back at a time, then back is caught", () => {
    const phone = new Phone();
    phone.tap({ playing: true });
    phone.tap({ open: 1 });
    phone.tap({ open: 2 });
    phone.back();
    expect(phone.open).toBe(1);
    phone.back();
    expect(phone.open).toBe(0);
    expect(phone.caught).toBe(0);
    phone.back();
    phone.back();
    expect({ closed: phone.closed, caught: phone.caught, untapped: phone.untappedPushes }).toEqual({ closed: false, caught: 2, untapped: 0 });
  });

  test("play pressed on the open sheet: the back that closes it leaves the guard in its place", () => {
    const phone = new Phone();
    phone.tap({ open: 1 });
    phone.tap({ playing: true });
    expect(phone.entries).toEqual([FLOOR, layer(1, false)]);
    phone.back();
    expect(phone.open).toBe(0);
    expect(phone.caught).toBe(0);
    expect(phone.entries).toEqual([FLOOR, GUARD]);
    phone.back();
    phone.back();
    expect({ closed: phone.closed, caught: phone.caught, untapped: phone.untappedPushes }).toEqual({ closed: false, caught: 2, untapped: 0 });
  });

  test("…and closing that sheet with its chevron does the same", () => {
    const phone = new Phone();
    phone.tap({ open: 1 });
    phone.tap({ playing: true });
    phone.tap({ open: 0 });
    expect(phone.entries).toEqual([FLOOR, GUARD]);
    expect(phone.at).toBe(1);
    phone.back();
    expect(phone.closed).toBe(false);
  });

  test("paused on the sheet: the guard waits under it, comes off with it, and back then leaves", () => {
    const phone = new Phone();
    phone.tap({ playing: true });
    phone.tap({ open: 1 });
    phone.tap({ playing: false });
    expect(phone.entries).toEqual([FLOOR, GUARD, layer(1, true)]);
    phone.back();
    expect(phone.open).toBe(0);
    expect(phone.at).toBe(0);
    phone.back();
    expect(phone.closed).toBe(true);
    expect(phone.untappedPushes).toBe(0);
  });
});
