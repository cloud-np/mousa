/**
 * Calls, earbuds and the network going with them (web/src/audio.ts, local-player.ts): the
 * system pauses the <audio> element and starts it again past the app, usually while the phone
 * is changing networks. Music that was paused must stay paused; music the system started again
 * must go on. The real engine and local transport, against a fake element and a fake server.
 *
 * The engine is one object for the life of a page and wants a DOM, so every scenario runs in a
 * child `bun test` of its own and leaves the other test files alone.
 *
 *   bun test server/test/interruptions.test.ts
 */
import { expect, test } from "bun:test";
import type { PlayerState, Track } from "../../web/src/api.ts";

const SCENARIO = process.env.MOUSA_INTERRUPTION_SCENARIO;

const scenarios: Record<string, () => Promise<void>> = {
  "a call: paused here and on the server, and playing again after it": async () => {
    const { el, server } = await playing();
    el.pause();
    await until(() => !server.state.isPlaying, "the server to hear the pause");
    await settle();
    await el.play();
    await until(() => server.state.isPlaying, "the server to hear the resume");
    await settle();
    expect(el.paused).toBe(false);
  },

  "a heartbeat sent before the pause got there does not start the music in the middle of the call": async () => {
    const { el, server, heartbeat } = await playing();
    server.hold();
    el.pause();
    await tick();
    heartbeat();
    await tick();
    expect(el.paused).toBe(true);
    server.release();
    await settle();
    expect(el.paused).toBe(true);
    expect(server.state.isPlaying).toBe(false);
  },

  "the call ends before the pause is answered: the pause coming back does not stop the music": async () => {
    const { el, server } = await playing();
    server.hold();
    el.pause();
    await tick();
    await el.play();
    await tick();
    server.release();
    await settle();
    expect(el.paused).toBe(false);
    expect(server.state.isPlaying).toBe(true);
  },

  "a frame landing while the resumed stream is still buffering does not stop it": async () => {
    const { el, server, frame } = await playing();
    el.pause();
    await until(() => !server.state.isPlaying, "the server to hear the pause");
    await settle();
    // the connection went with the call: no data, so no 'playing' yet
    el.readyState = 1;
    void el.play();
    await tick();
    frame();
    await tick();
    expect(el.paused).toBe(false);
  },

  "the pause is lost on the way with the server reachable: it is sent again": async () => {
    const { el, server, heartbeat } = await playing();
    server.lose(1);
    el.pause();
    await until(() => !server.state.isPlaying, "the pause to be sent again");
    heartbeat();
    await settle();
    expect(el.paused).toBe(true);
  },

  "the resume is lost on the way with the server reachable: it is sent again": async () => {
    const { el, server } = await playing();
    el.pause();
    await until(() => !server.state.isPlaying, "the server to hear the pause");
    await settle();
    server.lose(1);
    await el.play();
    await until(() => server.state.isPlaying, "the resume to be sent again");
    await settle();
    expect(el.paused).toBe(false);
  },

  "the network goes with the call: the music does not start by itself when it is back": async () => {
    const { el, server, connectivity } = await playing();
    server.down = true;
    el.pause();
    await until(() => !connectivity.isReachable(), "the server to be out of reach");
    await settle();
    server.down = false;
    await connectivity.probeNow();
    await settle();
    expect(el.paused).toBe(true);
    expect(server.state.isPlaying).toBe(false);
  },

  "the network goes as the call ends: the music goes on, and the server hears of it once it is back": async () => {
    const { el, server, connectivity } = await playing();
    el.pause();
    await until(() => !server.state.isPlaying, "the server to hear the pause");
    await settle();
    server.down = true;
    await el.play();
    await until(() => !connectivity.isReachable(), "the server to be out of reach");
    await settle();
    expect(el.paused).toBe(false);
    server.down = false;
    await connectivity.probeNow();
    await settle();
    expect(el.paused).toBe(false);
    expect(server.state.isPlaying).toBe(true);
  },

  "a paused song whose stream breaks off with the network stays paused, on that song": async () => {
    const { el, server, connectivity, held } = await playing();
    el.pause();
    await until(() => !server.state.isPlaying, "the server to hear the pause");
    await settle();
    server.down = true;
    await connectivity.probeNow();
    el.fail(2);
    await settle();
    expect(held()?.isPlaying).toBe(false);
    expect(held()?.track?.id).toBe(1);
    server.down = false;
    await connectivity.probeNow();
    await settle();
    expect(el.paused).toBe(true);
    expect(server.state.isPlaying).toBe(false);
    // …and it is loaded again, to go on from where it stopped
    expect(el.getAttribute("src")).toContain("/api/tracks/1/stream");
    expect(held()?.positionMs).toBeGreaterThan(29_000);
  },

  "the server took this device for gone and paused: the music here goes on, and the server hears of it": async () => {
    const { el, server, held } = await playing();
    el.currentTime = 95;
    server.change({ isPlaying: false, pausedAway: true, positionMs: 30_000 });
    await settle();
    expect(el.paused).toBe(false);
    expect(el.currentTime).toBe(95);
    expect(held()?.isPlaying).toBe(true);
    expect(server.state.isPlaying).toBe(true);
    expect(server.state.positionMs).toBe(95_000);
  },

  "paused by the server while this device was out of reach, playing on: it goes on once back": async () => {
    const { el, server, connectivity } = await playing();
    server.down = true;
    await connectivity.probeNow();
    el.currentTime = 95;
    server.state = { ...server.state, isPlaying: false, pausedAway: true, updatedAt: server.state.updatedAt + 1 };
    server.down = false;
    await connectivity.probeNow();
    await settle();
    expect(el.paused).toBe(false);
    expect(server.state.isPlaying).toBe(true);
    expect(server.state.positionMs).toBe(95_000);
  },

  "a pause by the server that finds nothing playing here is a pause": async () => {
    const { el, server, frame } = await playing();
    el.pause();
    await until(() => !server.state.isPlaying, "the server to hear the pause");
    await settle();
    server.state = { ...server.state, pausedAway: true, updatedAt: server.state.updatedAt + 1 };
    frame();
    await settle();
    expect(el.paused).toBe(true);
    expect(server.state.isPlaying).toBe(false);
  },

  "the sleep timer's end of this song: the music stops there, and the next one does not start": async () => {
    const { el, server, held, frame } = await playing();
    server.state = { ...server.state, sleepAfterTrack: true, updatedAt: server.state.updatedAt + 1 };
    frame();
    el.currentTime = 180;
    el.end();
    await settle();
    expect(el.paused).toBe(true);
    expect(held()).toMatchObject({ isPlaying: false, track: { id: 1 } });
    expect(server.finished).toBe(1);
  },

  "back online, a hand-back whose first request is lost is tried again": async () => {
    const { server, connectivity, store } = await playing();
    server.down = true;
    await connectivity.probeNow();
    expect(store.getState().localMode).toBe(true);
    server.down = false;
    server.lose(1);
    await connectivity.probeNow();
    await until(() => !store.getState().localMode, "local mode to end", 14_000);
  },

  // ---- changing songs, on a link slow enough for the answers to come after the next press

  "ten quick presses of next: the songs passed on the way are not streamed, and the server is told two of the ten": async () => {
    const { el, server, held, next } = await playing(14);
    const from = el.sources.length;
    for (let i = 0; i < 10; i++) {
      next();
      await Bun.sleep(60);
    }
    expect(held()?.track?.id).toBe(11);
    await until(() => server.state.track?.id === 11, "the server to hear of the song");
    await settle();
    // (the first press cannot know that more follow)
    expect(el.sources.slice(from).map(songOf)).toEqual([2, 11]);
    expect(server.synced).toEqual([2, 11]);
    expect(held()?.track?.id).toBe(11);
    expect(el.paused).toBe(false);
  },

  "a report about the song left, taken by the server after the press, does not bring it back": async () => {
    const { el, server, held, next } = await playing(6);
    server.hold();
    next();
    await tick();
    // newer than what the press moved on from, and still about the old song
    server.change({ positionMs: 31_000 });
    await tick();
    expect(held()?.track?.id).toBe(2);
    next();
    server.change({ positionMs: 32_000 });
    await tick();
    expect(held()?.track?.id).toBe(3);
    server.release();
    await until(() => server.state.track?.id === 3, "the server to hear of the song");
    await settle();
    expect(held()?.track?.id).toBe(3);
    expect(songOf(el.src)).toBe(3);
  },

  "a next that got lost on the way is told again, and goes no song further": async () => {
    const { el, server, held, next } = await playing(6);
    server.lose(1);
    next();
    await until(() => server.state.track?.id === 2, "the step to be told again");
    await settle();
    expect(held()?.track?.id).toBe(2);
    expect(songOf(el.src)).toBe(2);
    expect(server.synced).toEqual([2]);
  },

  "next pressed in a list just started, its answer still to come: the music stays, and the server follows": async () => {
    const { el, server, held, next, startList } = await playing(12);
    server.hold();
    startList([5, 6, 7, 8, 9], 0);
    await tick();
    next();
    await Bun.sleep(60);
    next();
    expect(held()?.track?.id).toBe(7);
    server.release();
    await until(() => server.state.track?.id === 7, "the server to hear of the song");
    await settle();
    expect(held()).toMatchObject({ track: { id: 7 }, sessionId: server.state.sessionId, queueIndex: 2 });
    expect(songOf(el.src)).toBe(7);
  },

  "the answer to the list before, coming once more after next in the new one, is not taken for the new one's": async () => {
    const { el, server, held, next, startList, apply } = await playing(12);
    // the first list, answered only once the second one plays
    server.hold();
    startList([1, 2, 3, 4, 5, 6], 1);
    await tick();
    const first = { ...structuredClone(server.state), sessionId: "first", updatedAt: server.state.updatedAt + 1 };
    first.track = first.queue[1]!.track;
    first.queueIndex = 1;
    startList([3, 4, 5, 6], 0);
    await tick();
    apply(structuredClone(first));
    next();
    await tick();
    apply(structuredClone(first));
    await tick();
    expect(held()?.track?.id).toBe(4);
    expect(held()?.sessionId).not.toBe("first");
    server.release();
    await until(() => server.state.track?.id === 4 && server.state.queue.length === 4, "the server to hear of the song");
    await settle();
    expect(server.refused).toBe(0);
    expect(held()?.track?.id).toBe(4);
    expect(songOf(el.src)).toBe(4);
  },

  "a step refused because the queue was made anew, the server still on the song left: on in the new queue": async () => {
    const { el, server, held, next } = await playing(6);
    server.state = { ...server.state, sessionId: "anew", updatedAt: server.state.updatedAt + 1 };
    next();
    await until(() => server.state.track?.id === 2, "the server to hear of the song");
    await settle();
    expect(server.refused).toBe(1);
    expect(held()).toMatchObject({ track: { id: 2 }, sessionId: "anew" });
    expect(songOf(el.src)).toBe(2);
  },

  "a step refused because another list was chosen elsewhere: that one plays": async () => {
    const { el, server, held, next, library } = await playing(8);
    const queue = [6, 7, 8].map((id, index) => ({ index, track: library[id - 1]! }));
    server.state = { ...server.state, sessionId: "theirs", queue, track: queue[0]!.track, queueIndex: 0, playOrder: [0, 1, 2], updatedAt: server.state.updatedAt + 1 };
    next();
    await until(() => held()?.track?.id === 6, "the other list to play");
    await settle();
    expect(songOf(el.src)).toBe(6);
    expect(server.state.track?.id).toBe(6);
  },

  "playback taken to another device right after a press goes there": async () => {
    const { el, server, held, next } = await playing(6);
    server.hold();
    next();
    await tick();
    server.change({ activeDevice: { id: "the-car", name: "Car" } });
    await tick();
    expect(held()?.activeDevice?.id).toBe("the-car");
    expect(el.paused).toBe(true);
    server.release();
  },

  "a song whose bytes come in slowly is left to arrive: not asked for again, not skipped": async () => {
    const { el, held, next } = await playing(6);
    el.slow = true;
    next();
    await until(() => songOf(el.src) === 2, "the song to be asked for");
    const asked = el.sources.length;
    const arriving = setInterval(() => el.dispatchEvent(new Event("progress")), 500);
    await Bun.sleep(12_000);
    clearInterval(arriving);
    expect(el.sources.length).toBe(asked);
    expect(held()?.track?.id).toBe(2);
  },

  "a health check stuck behind a song on a slow link does not make the server unreachable; silence does": async () => {
    const { server, connectivity } = await playing();
    server.healthMs = 60_000;
    const arriving = setInterval(() => connectivity.noteHeard(), 400);
    expect(await connectivity.probeNow()).toBe(true);
    clearInterval(arriving);
    expect(connectivity.isReachable()).toBe(true);
    // nothing more: gone, noticed within the longer wait
    expect(await connectivity.probeNow()).toBe(false);
    expect(connectivity.isReachable()).toBe(false);
  },
};

if (!SCENARIO) {
  for (const name of Object.keys(scenarios)) {
    test.concurrent(name, async () => {
      const child = Bun.spawn([process.execPath, "test", import.meta.path], {
        env: { ...process.env, MOUSA_INTERRUPTION_SCENARIO: name },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code !== 0) throw new Error(`${out}\n${err}`);
    }, 40_000);
  }
} else {
  test(SCENARIO, async () => {
    const run = scenarios[SCENARIO];
    if (!run) throw new Error(`no scenario called ${SCENARIO}`);
    await run();
  }, 25_000);
}

// ---------------------------------------------------------------- time

const tick = () => Bun.sleep(10);
/** Long enough for a request, its answer and whatever they set off. */
const settle = () => Bun.sleep(150);

async function until(condition: () => boolean, what: string, ms = 6000): Promise<void> {
  const from = performance.now();
  while (!condition()) {
    if (performance.now() - from > ms) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

// ---------------------------------------------------------------- a browser and a server, as far as the engine needs them

/** The song a source streams. */
const songOf = (src: string): number => Number(/tracks\/(\d+)\//.exec(src)?.[1]);

function track(id: number): Track {
  return {
    id,
    videoId: null,
    title: `Track ${id}`,
    rawTitle: null,
    artist: "Artist",
    album: null,
    durationMs: 180_000,
    filePath: `/music/${id}.flac`,
    fileName: `${id}.flac`,
    fileSize: 1000,
    mime: "audio/flac",
    thumbnailUrl: null,
    artUrl: null,
    channel: null,
    source: "library",
    downloaded: true,
    addedAt: 0,
    playCount: 0,
    lastPlayedAt: null,
  };
}

/** The engine playing the first of `count` songs, 30 s in, on this device — in step with the server. */
async function playing(count = 3) {
  /** The parts of an <audio> element the engine reads, its events delivered in a later task as a browser does. */
  class FakeAudio extends EventTarget {
    paused = true;
    ended = false;
    muted = false;
    volume = 1;
    currentTime = 0;
    duration = Number.NaN;
    readyState = 0;
    networkState = 0;
    error: { code: number } | null = null;
    preload = "";
    crossOrigin = "";
    style = {} as Record<string, string>;
    /** Every source it was given. */
    sources: string[] = [];
    /** A new source has nothing to play yet. */
    slow = false;
    private attributes = new Map<string, string>();

    private fire(type: string): void {
      setTimeout(() => this.dispatchEvent(new Event(type)), 0);
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null;
    }
    setAttribute(name: string, value: string): void {
      this.attributes.set(name, value);
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name);
    }
    get src(): string {
      return this.getAttribute("src") ?? "";
    }
    set src(url: string) {
      this.setAttribute("src", url);
      this.load();
      this.sources.push(url);
      if (this.slow) return;
      this.duration = 180;
      this.readyState = 4;
      this.fire("loadedmetadata");
    }
    load(): void {
      this.paused = true;
      this.error = null;
      this.currentTime = 0;
      this.duration = Number.NaN;
      this.readyState = 0;
    }
    async play(): Promise<void> {
      if (!this.paused) return;
      this.paused = false;
      this.fire("play");
      if (this.readyState >= 3) this.fire("playing");
      else this.fire("waiting");
    }
    pause(): void {
      if (this.paused) return;
      this.paused = true;
      this.fire("pause");
    }
    /** The song played to its end. */
    end(): void {
      this.ended = true;
      this.paused = true;
      this.fire("pause");
      this.fire("ended");
    }
    /** The source broke (MediaError `code`). */
    fail(code: number): void {
      this.error = { code };
      this.fire("error");
    }
  }

  const noStorage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined, clear: () => undefined, key: () => null, length: 0 };
  const page = Object.assign(new EventTarget(), { visibilityState: "visible", body: { appendChild: () => undefined, dataset: {} } });
  Object.assign(globalThis, {
    Audio: FakeAudio,
    HTMLMediaElement: { HAVE_NOTHING: 0, HAVE_METADATA: 1, HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3, HAVE_ENOUGH_DATA: 4 },
    localStorage: noStorage,
    document: page,
    window: Object.assign(new EventTarget(), { location: { href: "http://mousa.test/", origin: "http://mousa.test" }, history: { replaceState: () => undefined } }),
  });

  const { thisDevice } = await import("../../web/src/device.ts");
  const tracks = Array.from({ length: count }, (_, i) => track(i + 1));
  /** The account's player on the server, with what the network does to requests on the way to it. */
  const server = {
    state: {
      track: tracks[0],
      isPlaying: true,
      positionMs: 30_000,
      positionUpdatedAt: Date.now(),
      durationMs: 180_000,
      volume: 1,
      muted: false,
      shuffle: false,
      repeat: "off",
      context: null,
      queue: tracks.map((t, index) => ({ index, track: t })),
      queueIndex: 0,
      playOrder: tracks.map((_, i) => i),
      playOrderIndex: 0,
      updatedAt: 100,
      sessionId: "s",
      activeDevice: { id: thisDevice.id, name: thisDevice.name },
    } as PlayerState,
    finished: 0,
    /** The songs it was told this device plays (PUT /sync that moved it), and the reports it refused. */
    synced: [] as number[],
    refused: 0,
    /** How long the health check's answer takes. */
    healthMs: 0,
    down: false,
    losing: 0,
    gate: null as { opened: Promise<void>; open: () => void } | null,
    /** The next `n` player requests never get there. */
    lose(n: number) {
      this.losing = n;
    },
    /** Player requests wait on the way until release(). */
    hold() {
      let open = () => undefined as void;
      this.gate = { opened: new Promise<void>((resolve) => (open = resolve)), open: () => open() };
    },
    release() {
      this.gate?.open();
      this.gate = null;
    },
    change(patch: Partial<PlayerState>) {
      this.state = { ...this.state, ...patch, positionUpdatedAt: Date.now(), updatedAt: this.state.updatedAt + 1 };
      // every device hears of it over the live stream, ahead of the answer
      applyPlayer(structuredClone(this.state));
    },
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), "http://mousa.test").pathname;
    if (server.down) throw new TypeError("Load failed");
    if (path === "/api/health" && server.healthMs > 0) {
      await new Promise((resolve, reject) => {
        setTimeout(resolve, server.healthMs);
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    if (!path.startsWith("/api/player")) return path === "/api/health" ? Response.json({ ok: true }) : new Response(null, { status: 404 });
    if (server.losing > 0) {
      server.losing--;
      throw new TypeError("Load failed");
    }
    await server.gate?.opened;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
    if (path === "/api/player/pause" && server.state.isPlaying) server.change({ isPlaying: false, positionMs: body.positionMs ?? server.state.positionMs });
    if (path === "/api/player/play" && body.trackIds) {
      const queue = (body.trackIds as number[]).map((id, index) => ({ index, track: tracks[id - 1]! }));
      const queueIndex = body.startIndex ?? 0;
      server.change({ queue, queueIndex, track: queue[queueIndex]!.track, playOrder: queue.map((q) => q.index), playOrderIndex: queueIndex, sessionId: `list-${body.trackIds.join("-")}`, positionMs: 0, isPlaying: true });
    } else if (path === "/api/player/play" && !server.state.isPlaying) server.change({ isPlaying: true });
    if (path === "/api/player/finished") {
      server.finished++;
      server.change({ isPlaying: false, positionMs: 180_000, sleepAfterTrack: false });
    }
    if (path === "/api/player/sync") {
      const item = server.state.queue[body.queueIndex];
      if (body.sessionId !== server.state.sessionId || item?.track.id !== body.trackId) {
        server.refused++;
        return Response.json({ error: { code: "stale_session", message: "the queue was replaced" } }, { status: 409 });
      }
      if (item!.track.id !== server.state.track?.id) server.synced.push(item!.track.id);
      server.change({ track: item!.track, queueIndex: item!.index, playOrderIndex: item!.index, isPlaying: body.isPlaying, positionMs: body.positionMs, pausedAway: false });
    }
    return Response.json(server.state);
  }) as typeof fetch;

  const store = await import("../../web/src/store.ts");
  const connectivity = await import("../../web/src/connectivity.ts");
  const { audio } = await import("../../web/src/audio.ts");
  const local = await import("../../web/src/local-player.ts");
  const policy = await import("../../web/src/audio-policy.ts");

  // main.ts's applyPlayer and applyClock, without the page around them
  function applyPlayer(state: PlayerState, origin: "server" | "local" = "server"): void {
    if (origin === "server" && store.getState().localMode) return;
    const held = store.getState().player;
    if (held && state.updatedAt < held.updatedAt) return;
    if (origin === "server") {
      const moved = audio.rebase(state);
      if (moved) return applyPlayer(moved, "local");
      if (audio.isStale(state)) return;
    }
    store.setState({ player: state });
    audio.sync(state);
    local.noteApplied(origin);
  }
  audio.setApply(applyPlayer);
  local.startLocalPlayer(applyPlayer);
  // …and what it does when the server answers again
  connectivity.onReachabilityChange((reachable) => {
    if (reachable) void fetch("/api/player").then(async (res) => applyPlayer((await res.json()) as PlayerState), () => undefined);
  });

  const el = audio.el as unknown as FakeAudio;
  applyPlayer(structuredClone(server.state));
  await until(() => !el.paused, "the music to start");
  await settle();
  el.currentTime = 30;
  return {
    el,
    server,
    store,
    connectivity,
    held: () => store.getState().player,
    library: tracks,
    apply: applyPlayer,
    /** Next pressed (main.ts stepTrack). */
    next: () => {
      const held = store.getState().player as PlayerState;
      const target = policy.localStep(held, 1, audio.position(held), () => true, {});
      if (target.kind !== "item") throw new Error("nothing follows");
      audio.playNow(policy.withCurrentItem(held, target.item, target.orderIndex, Date.now(), true));
      audio.tellStep();
    },
    /** A list started (main.ts startPlayback). */
    startList: (ids: number[], startIndex: number) => {
      const held = store.getState().player as PlayerState;
      const sent = fetch("/api/player/play", { method: "PUT", body: JSON.stringify({ trackIds: ids, startIndex }) });
      const next = policy.buildLocalQueue({
        base: held,
        tracks: ids.map((id) => tracks[id - 1]!),
        startTrackId: null,
        startIndex,
        context: null,
        shuffle: false,
        keepOrder: false,
        queued: undefined,
        sessionId: `local-${ids.join("-")}`,
        now: Date.now(),
        random: Math.random,
      }) as PlayerState;
      audio.playNow({ ...next, activeDevice: { id: thisDevice.id, name: thisDevice.name } }, { start: true });
      void sent.then(async (res) => applyPlayer((await res.json()) as PlayerState));
    },
    /** The whole state, as a stream that opens again sends it. */
    frame: () => applyPlayer(structuredClone(server.state)),
    /** The clock frame, sent while the server's player plays. */
    heartbeat: () => {
      const held = store.getState().player as PlayerState;
      const { isPlaying, positionMs, updatedAt } = server.state;
      if (held.updatedAt === updatedAt && !audio.isStale({ ...held, isPlaying, updatedAt })) applyPlayer({ ...held, isPlaying, positionMs });
    },
  };
}
