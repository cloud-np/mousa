/**
 * Server-side player state — one queue, one position, per account.
 *
 * Every account owns its own queue, position, volume, shuffle order and repeat mode, so
 * two people (or one person signed in on a phone and in a car) never fight over a single
 * global transport. The server owns the ordering, the queue and the position clock; the
 * audio is played by exactly one of the account's devices, the *active device* (Spotify
 * Connect style). Every other device is a remote control: it shows the state and sends
 * commands, and stays silent. See claimFor / transfer for how a device becomes the active one.
 *
 * The queue is one list: the songs of what was started (a playlist, an album, the library),
 * and among them the songs the user queued ("Add to queue", "Play next"), which play next,
 * ahead of the rest — Spotify's "Next in queue" above "Next from …". They are entries of the
 * list like any other, kept right after the current item in the play order (keepQueuedNext),
 * so every device walks the same order and plays them next without knowing about them.
 */
import { existsSync } from "node:fs";
import { pickAutoplay } from "./autoplay.ts";
import { db, tx } from "./db.ts";
import { getTracksByIds, recordPlay } from "./library.ts";
import { defaultDesc, sortedIndices, type TrackSortKey } from "./track-sort.ts";
import { fail, log } from "./util.ts";
import type { ExportTrack } from "./db.ts";
import type { ClockFrame, DeviceInfo, GiftEvent, PlayerState, QueueItem, RepeatMode } from "./types.ts";

interface PlayerRow {
  user_id: string;
  track_id: number | null;
  is_playing: number;
  position_ms: number;
  anchor_at: number;
  volume: number;
  muted: number;
  shuffle: number;
  repeat: RepeatMode;
  context: string | null;
  queue_json: string;
  queue_index: number;
  shuffle_json: string;
  session_id: string;
  updated_at: number;
  active_device_id: string | null;
  active_device_name: string | null;
  autoplay: number;
  queued_json: string;
  sleep_at: number | null;
  sleep_after_track: number;
}

/**
 * The columns the clock needs; the ticker reads only these for every playing account, and
 * they are all a heartbeat carries, so a heartbeat never touches the queue.
 */
type ClockRow = Pick<
  PlayerRow,
  "user_id" | "track_id" | "is_playing" | "position_ms" | "anchor_at" | "queue_index" | "updated_at" | "active_device_id" | "sleep_at"
>;

const TICK_MS = 1000;
/** A track paused this close to its end counts as finished: pressing play goes on from there. */
const END_SLACK_MS = 250;
/**
 * How far past the end of a track the server clock must run before the ticker ends it.
 *
 * The clock starts the moment a track is loaded, before any of its bytes reach a device, so
 * it runs ahead of what people hear; ending a track on the clock's own idea of the end cut
 * songs short and only then sent the device off to load the next one. A device that plays
 * the audio reports the real end through PUT /finished, applied at once; the ticker is the
 * fallback for when no device is playing, and a few seconds late does not matter there.
 */
export const END_GRACE_MS = 4000;
/** A playing account with no other frame for this long gets a position heartbeat. */
const HEARTBEAT_MS = 5000;
/**
 * Longest queue an account can hold. Every state frame carries the whole queue, so this is
 * a sanity bound, not a feature: "play all" on a bigger list keeps the window around the
 * chosen track, and adding to a full queue is refused.
 */
export const MAX_QUEUE = 10_000;
/**
 * A device whose event stream dropped still counts as connected for this long: phones switch
 * networks and the client replaces a silent stream within 45 s, so a blip must not let
 * another device take playback over from it.
 */
export const DEVICE_GRACE_MS = 60_000;
/**
 * A paused active device keeps playback for this long: pressing play elsewhere within it
 * resumes on that device (a remote control); after it, the device that presses play takes over.
 */
export const IDLE_TAKEOVER_MS = 5 * 60_000;
/** Songs autoplay appends each time the last song in the queue starts. */
export const AUTOPLAY_BATCH = 10;
/** Ids per library lookup, well under SQLite's bound-variable limit. */
const LOOKUP_CHUNK = 500;

function selectRow(userId: string): PlayerRow | null {
  return db.query("SELECT * FROM player_states WHERE user_id = ?").get(userId) as PlayerRow | null;
}

function ensureRow(userId: string): PlayerRow {
  let snapshot = selectRow(userId);
  if (!snapshot) {
    db.query(
      `INSERT INTO player_states (user_id, is_playing, position_ms, anchor_at, volume, muted, shuffle, repeat,
                                  queue_json, queue_index, shuffle_json, session_id, updated_at)
       VALUES (?, 0, 0, ?, 0.8, 0, 0, 'off', '[]', 0, '[]', ?, ?)`,
    ).run(userId, Date.now(), crypto.randomUUID(), Date.now());
    snapshot = selectRow(userId) as PlayerRow;
  }
  return snapshot;
}

function row(userId: string): PlayerRow {
  return capStoredQueue(ensureRow(userId));
}

function parseQueue(json: string): number[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is number => typeof v === "number");
  } catch {
    return [];
  }
}

/** The `MAX_QUEUE` entries around `index`, and where `index` lands inside them. */
function windowAround<T>(items: T[], index: number): { items: T[]; index: number } {
  if (items.length <= MAX_QUEUE) return { items, index };
  const from = Math.max(0, Math.min(index, items.length - MAX_QUEUE));
  return { items: items.slice(from, from + MAX_QUEUE), index: Math.max(0, index - from) };
}

/** The row's queued entries (queue indices, in the order they play), each once and in range. */
function parseQueued(snapshot: Pick<PlayerRow, "queued_json">, length: number): number[] {
  return [...new Set(parseQueue(snapshot.queued_json))].filter((i) => Number.isInteger(i) && i >= 0 && i < length);
}

/**
 * `order` with the `queued` entries right after `current`, in the order given, and the others
 * as they were: what plays next is what the user queued. A `current` not in the order puts
 * them in front of everything.
 */
function queuedNext(order: readonly number[], current: number, queued: readonly number[]): number[] {
  if (queued.length === 0) return [...order];
  const taken = new Set(queued);
  const rest = order.filter((i) => !taken.has(i));
  const at = rest.indexOf(current) + 1;
  return [...rest.slice(0, at), ...queued, ...rest.slice(at)];
}

/**
 * Older builds stored queues of any length, and a 260k-track one made every state read
 * fail (and the ticker with it). Trim such a row once, to the window around the current item.
 */
function capStoredQueue(snapshot: PlayerRow): PlayerRow {
  // a JSON array of N numbers is at least 2N+1 characters, so short ones cannot be over
  if (snapshot.queue_json.length <= 2 * MAX_QUEUE + 2) return snapshot;
  const ids = parseQueue(snapshot.queue_json);
  if (ids.length <= MAX_QUEUE) return snapshot;
  const kept = windowAround(ids, snapshot.queue_index);
  const order = snapshot.shuffle ? buildShuffleOrder(kept.items.length, kept.index, snapshot.session_id) : [];
  // (rows this old never had songs queued apart from the list)
  db.query(
    `UPDATE player_states SET queue_json = ?, queue_index = ?, shuffle_json = ?, queued_json = '[]', updated_at = MAX(?, updated_at + 1)
      WHERE user_id = ?`,
  ).run(JSON.stringify(kept.items), kept.index, JSON.stringify(order), Date.now(), snapshot.user_id);
  log("player", `trimmed the queue of ${snapshot.user_id} from ${ids.length} to ${kept.items.length} tracks`);
  return selectRow(snapshot.user_id) as PlayerRow;
}

/** Library rows for a set of ids, chunked so a long queue never overflows one query. */
function lookupTracks(ids: number[]): Map<number, ExportTrack> {
  const unique = [...new Set(ids)];
  const byId = new Map<number, ExportTrack>();
  for (let i = 0; i < unique.length; i += LOOKUP_CHUNK) {
    for (const track of getTracksByIds(unique.slice(i, i + LOOKUP_CHUNK))) byId.set(track.id, track);
  }
  return byId;
}

function hash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** mulberry32: a small seeded generator, uniform enough for shuffling a queue. */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A shuffle order headed by the current item: a Fisher–Yates shuffle of the rest, seeded by
 * `seed`, so the same seed always gives the same permutation (a row repaired from its session
 * id comes out the way it was).
 *
 * This used to sort the indices by a hash of "<seed>:<index>"; FNV-1a gives neighbouring
 * indices neighbouring hashes, so the "shuffle" played the list in runs of ten (12 13 10 11
 * 16 17 14 15 …), often backwards.
 */
function buildShuffleOrder(length: number, currentIndex: number, seed: string): number[] {
  const rest: number[] = [];
  for (let i = 0; i < length; i++) if (i !== currentIndex) rest.push(i);
  const random = seededRandom(hash(seed));
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [rest[i], rest[j]] = [rest[j] as number, rest[i] as number];
  }
  return currentIndex >= 0 && currentIndex < length ? [currentIndex, ...rest] : rest;
}

function isPermutation(order: number[], length: number): boolean {
  if (order.length !== length) return false;
  const seen = new Uint8Array(length);
  for (const i of order) {
    if (!Number.isInteger(i) || i < 0 || i >= length || seen[i]) return false;
    seen[i] = 1;
  }
  return true;
}

/**
 * Queue indices in the order they play: the queue itself, or the stored shuffle permutation.
 *
 * Every queue edit keeps the permutation in step, so it is only rebuilt here for a row an
 * older build left inconsistent. Rebuilding on every mismatch is what used to make "play
 * next" not play next and replay tracks that had already played.
 */
function playOrder(snapshot: PlayerRow, length = parseQueue(snapshot.queue_json).length): number[] {
  if (!snapshot.shuffle || length === 0) return Array.from({ length }, (_, i) => i);
  const perm = parseQueue(snapshot.shuffle_json);
  if (isPermutation(perm, length)) return perm;
  const rebuilt = buildShuffleOrder(length, snapshot.queue_index, snapshot.session_id);
  db.query("UPDATE player_states SET shuffle_json = ? WHERE user_id = ?").run(JSON.stringify(rebuilt), snapshot.user_id);
  return rebuilt;
}

function durationOf(snapshot: Pick<PlayerRow, "track_id">): number {
  if (!snapshot.track_id) return 0;
  const t = db.query("SELECT duration_ms FROM tracks WHERE id = ?").get(snapshot.track_id) as
    | { duration_ms: number }
    | null;
  return t?.duration_ms ?? 0;
}

type Clock = Pick<ClockRow, "is_playing" | "position_ms" | "anchor_at">;

/** Where the clock is, not clamped to the track: the ticker has to see it run past the end. */
function clockAt(snapshot: Clock, at: number): number {
  if (!snapshot.is_playing) return snapshot.position_ms;
  return snapshot.position_ms + Math.max(0, at - snapshot.anchor_at);
}

/** The position clients are told: the clock, never past the end of the track. */
function positionAt(snapshot: Clock, duration: number, at: number): number {
  const pos = clockAt(snapshot, at);
  return Math.min(duration || pos, pos);
}

function currentPosition(snapshot: PlayerRow, at = Date.now()): number {
  return positionAt(snapshot, durationOf(snapshot), at);
}

// ---------------------------------------------------------------- listeners

/**
 * What subscribers receive: a full state on every committed change, or a clock heartbeat.
 * The heartbeat leaves the queue out: with a thousand-track queue a full frame is most of a
 * megabyte, which every five seconds is more than a phone on mobile data should carry.
 */
export type PlayerFrame =
  | { kind: "state"; state: PlayerState }
  | { kind: "clock"; clock: ClockFrame }
  | { kind: "devices"; devices: DeviceInfo[] }
  /** the account's friends or friend requests changed: reload GET /api/friends */
  | { kind: "friends" }
  /** something happened to a gift sent to or by the account: reload GET /api/gifts */
  | { kind: "gifts"; event: GiftEvent };
type Listener = (frame: PlayerFrame) => void;
/** One set of subscribers per account. */
const listeners = new Map<string, Set<Listener>>();
/** When each account last had a frame fanned out, so the heartbeat only fills silences. */
const lastFrameAt = new Map<string, number>();

/**
 * Add a subscriber. The returned function is idempotent: an SSE stream can be torn down by
 * both its abort signal and its cancel hook, and a reconnect may land between the two.
 */
export function subscribe(userId: string, listener: Listener, device: DeviceInfo | null = null): () => void {
  let set = listeners.get(userId);
  if (!set) {
    set = new Set();
    listeners.set(userId, set);
  }
  const bucket = set;
  bucket.add(listener);
  const leave = device ? deviceJoined(userId, device) : null;
  let left = false;
  return () => {
    if (!left) {
      left = true;
      leave?.();
    }
    if (!bucket.delete(listener)) return;
    // only drop the map entry if it is still this bucket, never a newer one
    if (bucket.size === 0 && listeners.get(userId) === bucket) listeners.delete(userId);
  };
}

// ---------------------------------------------------------------- devices

interface Presence {
  name: string;
  /** open event streams (a reconnect can overlap the stream it replaces) */
  streams: number;
  /** when the last stream closed; meaningless while streams > 0 */
  leftAt: number;
}

/** Per account: the devices with the player open, and those that left within the grace. */
const presence = new Map<string, Map<string, Presence>>();

/** Device ids and names come from the client: keep them short and printable. */
export function cleanDevice(id: unknown, name: unknown): DeviceInfo | null {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) return null;
  const label = typeof name === "string" ? name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60) : "";
  return { id, name: label || "Unknown device" };
}

/** The devices connected right now (an open stream), in the order they joined. */
export function connectedDevices(userId: string): DeviceInfo[] {
  const devices: DeviceInfo[] = [];
  for (const [id, entry] of presence.get(userId) ?? []) if (entry.streams > 0) devices.push({ id, name: entry.name });
  return devices;
}

/** Connected now, or within DEVICE_GRACE_MS. */
function isAround(userId: string, deviceId: string, now = Date.now()): boolean {
  const entry = presence.get(userId)?.get(deviceId);
  if (!entry) return false;
  return entry.streams > 0 || now - entry.leftAt < DEVICE_GRACE_MS;
}

/** An event stream open right now. */
function isConnected(userId: string, deviceId: string): boolean {
  return (presence.get(userId)?.get(deviceId)?.streams ?? 0) > 0;
}

function deviceJoined(userId: string, device: DeviceInfo): () => void {
  let devices = presence.get(userId);
  if (!devices) {
    devices = new Map();
    presence.set(userId, devices);
  }
  const entry = devices.get(device.id) ?? { name: device.name, streams: 0, leftAt: 0 };
  const changed = entry.streams === 0 || entry.name !== device.name;
  entry.name = device.name;
  entry.streams++;
  devices.set(device.id, entry);
  if (changed) fanOutDevices(userId);
  return () => {
    entry.streams = Math.max(0, entry.streams - 1);
    if (entry.streams > 0) return;
    entry.leftAt = Date.now();
    fanOutDevices(userId);
    // forget it once the grace is over (unless it came back meanwhile)
    setTimeout(() => {
      if (entry.streams === 0 && presence.get(userId)?.get(device.id) === entry) {
        presence.get(userId)?.delete(device.id);
        if (presence.get(userId)?.size === 0) presence.delete(userId);
      }
    }, DEVICE_GRACE_MS + 1000).unref?.();
  };
}

function fanOutDevices(userId: string): void {
  if (!listeners.has(userId)) return;
  // not a state change: the heartbeat's silence timer is left alone
  const frame: PlayerFrame = { kind: "devices", devices: connectedDevices(userId) };
  for (const listener of listeners.get(userId) ?? []) {
    try {
      listener(frame);
    } catch {
      /* a broken client must not break the others */
    }
  }
}

/** Test hook: forget every device. */
export function resetPresence(): void {
  presence.clear();
  away.clear();
  pausedAway.clear();
}

/** Accounts "playing" on a device that has no event stream open: which, and since when. */
const away = new Map<string, { deviceId: string; since: number }>();
/** Accounts whose music pauseIfAway stopped, with the `updated_at` it left: any change since ends it. */
const pausedAway = new Map<string, number>();

/** The device that plays was heard from, event stream or not (iOS may freeze one in the background). */
function signOfLife(userId: string, deviceId: string): void {
  away.delete(userId);
  const entry = presence.get(userId)?.get(deviceId);
  if (entry && entry.streams === 0) entry.leftAt = Date.now();
}

function isPausedAway(snapshot: Pick<PlayerRow, "user_id" | "updated_at" | "is_playing">): boolean {
  return snapshot.is_playing === 0 && pausedAway.get(snapshot.user_id) === snapshot.updated_at;
}

/**
 * The device that plays is gone (its app closed, its battery empty, out of reach): once it has
 * been for DEVICE_GRACE_MS, pause where it left. The clock used to run on, through the whole
 * queue and into autoplay, counting plays nobody heard. A song that ended within the grace
 * leaves the next one at its beginning.
 *
 * It may be playing all the same — a phone in a tunnel, on songs it holds. The state says why
 * it is paused (`pausedAway`), so such a device goes on and says so (PUT /sync) instead of
 * falling silent. A caller that never named a device is no one to miss: its clock runs on.
 */
function pauseIfAway(snapshot: ClockRow, duration: number, now: number): boolean {
  const userId = snapshot.user_id;
  const holder = snapshot.active_device_id;
  if (!holder || isConnected(userId, holder)) {
    away.delete(userId);
    return false;
  }
  let gone = away.get(userId);
  if (gone?.deviceId !== holder) {
    gone = { deviceId: holder, since: Math.min(now, presence.get(userId)?.get(holder)?.leftAt || now) };
    away.set(userId, gone);
  }
  if (now - gone.since < DEVICE_GRACE_MS) return false;
  away.delete(userId);
  // a song that started since (or a seek) has its anchor after `since`: it stays where it began
  const positionMs = positionAt(snapshot, duration, gone.since);
  log("player", `the device playing for ${userId} is gone, pausing`);
  tx(() => {
    const after = write(userId, { is_playing: 0, position_ms: positionMs, anchor_at: now });
    pausedAway.set(userId, after.updated_at);
  });
  fanOut(userId, { kind: "state", state: getState(userId) });
  return true;
}

/**
 * A device asked for playback (play, play a list, resume): it becomes the active device
 * unless another one is using it — Spotify's rule, where a phone opened next to a playing
 * laptop is a remote control for the laptop. "Using it" means: playing, and connected (or
 * within the grace — a phone switching networks keeps the music); or paused less than
 * IDLE_TAKEOVER_MS ago with its event stream open right now. A paused phone closes its stream
 * when it goes to the background (iOS suspends it moments later, and a suspended page cannot
 * start the music): play pressed elsewhere then plays there, instead of on a phone in a
 * pocket that never hears it. An unknown caller (an older client, a script) never claims.
 */
function claimFor(userId: string, caller: DeviceInfo | null, before: PlayerRow): void {
  if (!caller) return;
  const now = Date.now();
  const holder = before.active_device_id;
  if (holder && holder !== caller.id) {
    const inUse =
      before.is_playing === 1
        ? isAround(userId, holder, now)
        : isConnected(userId, holder) && now - before.anchor_at < IDLE_TAKEOVER_MS;
    if (inUse) return;
  }
  signOfLife(userId, caller.id);
  write(userId, { active_device_id: caller.id, active_device_name: caller.name });
}

/**
 * Whether a report about the audio (PUT /sync, PUT /finished) may move the player: it comes
 * from the device that plays — or from one that does not say (an older client), or while no
 * device plays (none named, or the one named is gone). Any other device has not heard yet
 * that playback moved away from it (a phone waking up, a stream that dropped): its position
 * would drag the clock about, its track change would skip what the active device plays, and
 * its "playing" would take playback back. Its answer — the state, naming the device that does
 * play — is what silences it.
 */
function fromActiveDevice(userId: string, snapshot: PlayerRow, caller: DeviceInfo | null): boolean {
  const holder = snapshot.active_device_id;
  return !caller || !holder || caller.id === holder || !isAround(userId, holder);
}

function fanOut(userId: string, frame: PlayerFrame): void {
  lastFrameAt.set(userId, Date.now());
  for (const listener of listeners.get(userId) ?? []) {
    try {
      listener(frame);
    } catch {
      /* a broken client must not break the others */
    }
  }
}

/** Tell each account's open clients that its friends or friend requests changed. */
export function notifyFriends(...userIds: string[]): void {
  // not fanOut: this says nothing about playback, so it must not hold back the clock heartbeat
  for (const userId of new Set(userIds)) {
    for (const listener of listeners.get(userId) ?? []) {
      try {
        listener({ kind: "friends" });
      } catch {
        /* a broken client must not break the others */
      }
    }
  }
}

/** Tell one account's open clients what happened to a gift involving it (see GiftEvent). */
export function notifyGifts(userId: string, event: GiftEvent): void {
  // not fanOut either: nothing to do with playback
  for (const listener of listeners.get(userId) ?? []) {
    try {
      listener({ kind: "gifts", event });
    } catch {
      /* a broken client must not break the others */
    }
  }
}

/** Send every subscriber of the account its full state. */
export function broadcast(userId: string): PlayerState {
  const state = getState(userId);
  fanOut(userId, { kind: "state", state });
  return state;
}

/**
 * Run one mutation atomically, then fan the result out.
 *
 * A failure part-way rolls back instead of persisting half a transition (an error after
 * `is_playing` was set used to leave a row every later tick crashed on). A mutation that
 * changed nothing leaves `updated_at` alone and is answered without a broadcast.
 */
function commit(userId: string, mutate: () => void): PlayerState {
  const before = selectRow(userId)?.updated_at ?? -1;
  tx(() => {
    mutate();
    keepQueuedNext(userId);
    topUp(userId);
  });
  const state = getState(userId);
  if (state.updatedAt !== before) fanOut(userId, { kind: "state", state });
  return state;
}

// ---------------------------------------------------------------- public API

export function getState(userId: string): PlayerState {
  const snapshot = row(userId);
  // one clock reading: while playing, positionMs is the position at this instant and
  // positionUpdatedAt is this instant, so clients extrapolate from a consistent pair
  const now = Date.now();
  const ids = parseQueue(snapshot.queue_json);
  const byId = lookupTracks(snapshot.track_id ? [...ids, snapshot.track_id] : ids);
  const queue: QueueItem[] = [];
  ids.forEach((id, index) => {
    const track = byId.get(id);
    if (track) queue.push({ index, track });
  });
  const current = snapshot.track_id ? (byId.get(snapshot.track_id) ?? null) : null;
  const isPlaying = snapshot.is_playing === 1 && !!current;
  const durationMs = current?.durationMs ?? 0;
  // entries whose track left the library are not in `queue`, so they are not in the order either
  const order = playOrder(snapshot, ids.length).filter((index) => byId.has(ids[index] as number));
  const queued = current ? parseQueued(snapshot, ids.length).filter((index) => byId.has(ids[index] as number)) : [];
  return {
    track: current,
    isPlaying,
    positionMs: isPlaying
      ? positionAt(snapshot, durationMs, now)
      : Math.min(snapshot.position_ms, durationMs || snapshot.position_ms),
    positionUpdatedAt: isPlaying ? now : snapshot.anchor_at,
    durationMs,
    volume: snapshot.volume,
    muted: snapshot.muted === 1,
    shuffle: snapshot.shuffle === 1,
    repeat: snapshot.repeat,
    autoplay: snapshot.autoplay === 1,
    context: snapshot.context,
    queue,
    queueIndex: snapshot.queue_index,
    playOrder: order,
    // -1 with nothing loaded, so "Up Next" (everything after it) is the whole order
    playOrderIndex: current ? order.indexOf(snapshot.queue_index) : -1,
    queued,
    updatedAt: snapshot.updated_at,
    pausedAway: isPausedAway(snapshot),
    // one that ran out while paused is over (tick() clears it)
    sleepAt: snapshot.sleep_at !== null && (isPlaying || snapshot.sleep_at > now) ? snapshot.sleep_at : null,
    sleepAfterTrack: snapshot.sleep_after_track === 1,
    sessionId: snapshot.session_id,
    activeDevice: snapshot.active_device_id
      ? { id: snapshot.active_device_id, name: snapshot.active_device_name || "Another device" }
      : null,
    devices: connectedDevices(userId),
  };
}

type RowUpdate = Partial<{
  track_id: number | null;
  is_playing: number;
  position_ms: number;
  anchor_at: number;
  volume: number;
  muted: number;
  shuffle: number;
  repeat: RepeatMode;
  context: string | null;
  queue_json: string;
  queue_index: number;
  shuffle_json: string;
  session_id: string;
  active_device_id: string | null;
  active_device_name: string | null;
  autoplay: number;
  queued_json: string;
  sleep_at: number | null;
  sleep_after_track: number;
}>;

/**
 * Update one account's player state.
 *
 * The row is created first if it does not exist: an UPDATE against a missing row affects
 * zero rows and the write would vanish, leaving the account on the defaults. Fields that
 * already hold the new value are skipped, so `updated_at` only moves on a real change, and
 * it never goes backwards (a wall-clock step back must not make clients drop fresh frames).
 */
function write(userId: string, update: RowUpdate): PlayerRow {
  const before = row(userId) as unknown as Record<string, unknown>;
  const changed = Object.entries(update).filter(([field, value]) => value !== undefined && before[field] !== value);
  if (changed.length === 0) return before as unknown as PlayerRow;
  const assignments = changed.map(([field]) => `${field} = ?`).join(", ");
  db.query(`UPDATE player_states SET ${assignments}, updated_at = MAX(?, updated_at + 1) WHERE user_id = ?`).run(
    ...changed.map(([, value]) => value as number | string | null),
    Date.now(),
    userId,
  );
  return selectRow(userId) as PlayerRow;
}

/** The library row for a queue entry, if its audio is actually on disk. */
function playable(trackId: number | undefined): ExportTrack | null {
  if (trackId === undefined) return null;
  const track = getTracksByIds([trackId])[0];
  if (track && existsSync(track.filePath)) return track;
  log("player", `missing file for track ${trackId}, skipping`);
  return null;
}

/**
 * Walk the play order from position `start` in direction `step` and load the first entry
 * that can play, at position 0. `wrap` lets the walk go round the end of the order (repeat
 * all); without it the walk stops at the edge. Returns false, loading nothing, when no
 * entry qualifies.
 */
function activateFrom(
  userId: string,
  start: number,
  { step = 1, wrap = false, keepPlaying = true }: { step?: 1 | -1; wrap?: boolean; keepPlaying?: boolean } = {},
): boolean {
  const snapshot = row(userId);
  const ids = parseQueue(snapshot.queue_json);
  const order = playOrder(snapshot, ids.length);
  const n = order.length;
  for (let k = 0; k < n; k++) {
    let pos = start + k * step;
    if (pos < 0 || pos >= n) {
      if (!wrap) break;
      pos = ((pos % n) + n) % n;
    }
    const index = order[pos] as number;
    const track = playable(ids[index]);
    if (!track) continue;
    write(userId, {
      track_id: track.id,
      queue_index: index,
      position_ms: 0,
      anchor_at: Date.now(),
      is_playing: keepPlaying ? 1 : 0,
    });
    recordPlay(userId, track.id);
    return true;
  }
  return false;
}

/**
 * Nothing (more) can play: keep the queue but unload the track, so no client keeps showing
 * or playing the old one. The queue points at the top of the play order, which is where
 * pressing play starts again.
 */
function stop(userId: string): void {
  const snapshot = row(userId);
  const order = playOrder(snapshot);
  write(userId, { track_id: null, is_playing: 0, position_ms: 0, anchor_at: Date.now(), queue_index: order[0] ?? 0 });
}

/** The queue ran out with repeat off, or the sleep timer: hold the last track at its end. */
function holdAtEnd(userId: string): void {
  const snapshot = row(userId);
  write(userId, { is_playing: 0, position_ms: durationOf(snapshot), anchor_at: Date.now() });
}

function orderPosition(snapshot: PlayerRow): number {
  return playOrder(snapshot).indexOf(snapshot.queue_index);
}

/**
 * The current item reached its end on its own. The ticker and PUT /finished both come
 * through here, so the server clock noticing the end and a client reporting it apply the
 * same rules: repeat one restarts the item, repeat all advances and wraps, repeat off
 * advances or stops at the end of the queue. `resume` is a play pressed on a finished track,
 * which goes round to the top of the play order instead of stopping.
 */
function finishCurrent(userId: string, resume = false): void {
  const snapshot = row(userId);
  // the sleep timer's "end of this song"; play then goes on with the next one
  if (snapshot.sleep_after_track && !resume) {
    write(userId, { sleep_after_track: 0 });
    holdAtEnd(userId);
    return;
  }
  if (snapshot.repeat === "one") {
    write(userId, { position_ms: 0, anchor_at: Date.now(), is_playing: 1 });
    return;
  }
  const wrap = snapshot.repeat === "all" || resume;
  if (activateFrom(userId, orderPosition(snapshot) + 1, { wrap })) return;
  if (wrap) stop(userId);
  else holdAtEnd(userId);
}

interface PlayTracksOptions {
  /** the entry to start on; left out, the first — or under shuffle, a random one */
  startIndex?: number;
  /** the ids are already in play order (the queue drawer's jump): shuffle keeps them so */
  keepOrder?: boolean;
  /**
   * How many of the ids right after the start are songs the user queued (the queue drawer's
   * jump, a device handing back its queue): they stay queued, next. Left out, the songs the
   * account has queued come along instead, right after the start — as in Spotify, starting
   * another list does not throw away what was queued.
   */
  queued?: number;
}

/** Replace the queue and start playing. */
function playTracks(
  userId: string,
  trackIds: number[],
  context: string | null,
  { startIndex, keepOrder = false, queued }: PlayTracksOptions = {},
): void {
  const snapshot = row(userId);
  const requested = trackIds.filter((id) => Number.isFinite(id));
  // "Play" on a list with shuffle on must not always open on its first song; a client that
  // already picked the song to start with (the Shuffle button) says so with startIndex
  const random = snapshot.shuffle === 1 && !keepOrder;
  const chosen = Math.max(0, Math.min(startIndex ?? (random ? Math.floor(Math.random() * requested.length) : 0), requested.length - 1));
  const entries = requested.map((id, i) => ({ id, queued: queued !== undefined && i > chosen && i <= chosen + queued }));
  if (queued === undefined && entries.length > 0) {
    const ids = parseQueue(snapshot.queue_json);
    const carried = snapshot.track_id === null ? [] : parseQueued(snapshot, ids.length).map((i) => ids[i] as number);
    entries.splice(chosen + 1, 0, ...carried.map((id) => ({ id, queued: true })));
  }
  const slice = windowAround(entries, chosen);
  // Only ids the library knows go in: an unknown one is not in `queue` and would leave a
  // hole in its indices. The start moves to the first kept entry at or after the chosen one.
  const known = lookupTracks(slice.items.map((entry) => entry.id));
  const kept: typeof entries = [];
  let start = -1;
  slice.items.forEach((entry, i) => {
    if (!known.has(entry.id)) return;
    if (start < 0 && i >= slice.index) start = kept.length;
    kept.push(entry);
  });
  if (start < 0) start = Math.max(0, kept.length - 1);
  const ids = kept.map((entry) => entry.id);
  // right after the start in the list, so unshuffled they are next as they are
  const queuedIndices = kept.flatMap((entry, i) => (entry.queued && i > start ? [i] : []));

  const sessionId = crypto.randomUUID();
  let order: number[] = [];
  if (snapshot.shuffle && ids.length > 0) {
    order = keepOrder
      ? [start, ...ids.map((_, i) => i).filter((i) => i !== start)]
      : buildShuffleOrder(ids.length, start, sessionId);
    order = queuedNext(order, start, queuedIndices);
  }
  write(userId, {
    queue_json: JSON.stringify(ids),
    queue_index: ids.length > 0 ? start : 0,
    context,
    session_id: sessionId,
    shuffle_json: JSON.stringify(order),
    queued_json: JSON.stringify(queuedIndices),
  });
  if (ids.length === 0) {
    write(userId, { track_id: null, is_playing: 0, position_ms: 0, anchor_at: Date.now() });
    return;
  }
  // the chosen track heads a fresh shuffle order; unshuffled it sits at its own index
  if (!activateFrom(userId, snapshot.shuffle ? 0 : start, { wrap: snapshot.repeat === "all" })) stop(userId);
}

/** Play with no new context: resume, or start over when there is nothing left to resume. */
function resume(userId: string): void {
  const snapshot = row(userId);
  const ids = parseQueue(snapshot.queue_json);
  if (ids.length === 0) return;
  const current = snapshot.track_id ? getTracksByIds([snapshot.track_id])[0] : undefined;
  if (!current) {
    // nothing loaded (or the loaded track left the library): start where the queue points
    if (!activateFrom(userId, Math.max(0, orderPosition(snapshot)), { wrap: true })) stop(userId);
    return;
  }
  // Already playing: a second client pressing play must not re-anchor the clock, which
  // used to throw away the elapsed time and rewind everyone to the last anchor.
  if (snapshot.is_playing) return;
  const duration = current.durationMs;
  if (duration > 0 && snapshot.position_ms >= duration - END_SLACK_MS) {
    // Paused on the very end, usually because the queue ran out with repeat off. Resuming
    // there would play nothing and stop again on the next tick; play means "go again".
    finishCurrent(userId, true);
    return;
  }
  write(userId, { is_playing: 1, anchor_at: Date.now() });
}

export interface PlayOptions {
  trackId?: number;
  trackIds?: number[];
  context?: string | null;
  /** see PlayTracksOptions */
  startIndex?: number;
  keepOrder?: boolean;
  queued?: number;
  /**
   * Turn shuffle on or off first, in the same change: the Shuffle button used to need a
   * round trip of its own before the play, and the state in between went out to every device.
   */
  shuffle?: boolean;
}

export function play(userId: string, options: PlayOptions = {}, caller: DeviceInfo | null = null): PlayerState {
  return commit(userId, () => {
    claimFor(userId, caller, row(userId));
    const { context = null, startIndex, keepOrder, queued } = options;
    const list = options.trackIds && options.trackIds.length > 0 ? options.trackIds : null;
    if (options.shuffle !== undefined) {
      // a new queue gets its own order in playTracks; only a resume needs one built here
      if (list || options.trackId !== undefined) write(userId, { shuffle: options.shuffle ? 1 : 0 });
      else setShuffleNow(userId, options.shuffle);
    }
    if (list) {
      playTracks(userId, list, context, { startIndex, keepOrder, queued });
    } else if (options.trackId !== undefined) {
      playTracks(userId, [options.trackId], context);
    } else {
      resume(userId);
    }
  });
}

export interface PauseOptions {
  /**
   * Where the caller's audio is. The clock runs ahead of what is heard (it started before the
   * first bytes arrived), so a pause on the clock's word made the device that plays jump
   * forward by that much on resume. Taken only from the device that plays (or when none is known).
   */
  positionMs?: number;
  caller?: DeviceInfo | null;
}

function pauseNow(userId: string, { positionMs, caller = null }: PauseOptions = {}): void {
  const snapshot = row(userId);
  if (!snapshot.is_playing) return;
  const now = Date.now();
  const duration = durationOf(snapshot);
  const fromPlayer = !snapshot.active_device_id || (caller !== null && caller.id === snapshot.active_device_id);
  const at =
    positionMs !== undefined && fromPlayer
      ? Math.max(0, Math.min(Math.trunc(positionMs), duration || Number.MAX_SAFE_INTEGER))
      : positionAt(snapshot, duration, now);
  write(userId, { is_playing: 0, position_ms: at, anchor_at: now });
}

export function pause(userId: string, options: PauseOptions = {}): PlayerState {
  return commit(userId, () => pauseNow(userId, options));
}

export function toggle(userId: string, caller: DeviceInfo | null = null, positionMs?: number): PlayerState {
  return row(userId).is_playing === 1 ? pause(userId, { positionMs, caller }) : play(userId, {}, caller);
}

export interface TransferOptions {
  /** also resume a paused player */
  play?: boolean;
  /**
   * Where the caller's audio is, when the caller is the device that plays (as for a pause):
   * the new device goes on from what was heard there, not from the clock that ran ahead of it.
   */
  positionMs?: number;
  caller?: DeviceInfo | null;
}

/**
 * Move playback to a device ("Listen here", or picking one from the device list): it becomes
 * the active device and the others fall silent, from the same position — the clock does not
 * stop. `play` also resumes a paused player. The target must be the caller or a connected device.
 */
export function transfer(userId: string, target: DeviceInfo, { play: resumeToo = false, positionMs, caller = null }: TransferOptions = {}): PlayerState {
  return commit(userId, () => {
    const snapshot = row(userId);
    if (positionMs !== undefined && caller && snapshot.track_id && caller.id === snapshot.active_device_id && target.id !== caller.id) {
      const duration = durationOf(snapshot);
      const at = Math.max(0, Math.min(Math.trunc(positionMs), duration || Number.MAX_SAFE_INTEGER));
      write(userId, { position_ms: at, anchor_at: Date.now() });
    }
    write(userId, { active_device_id: target.id, active_device_name: target.name });
    if (resumeToo) resume(userId);
  });
}

/** The name a connected device of this account goes by, if it is connected (or within the grace). */
export function knownDevice(userId: string, deviceId: string): DeviceInfo | null {
  const entry = presence.get(userId)?.get(deviceId);
  if (!entry || !isAround(userId, deviceId)) return null;
  return { id: deviceId, name: entry.name };
}

function seekTo(userId: string, positionMs: number): void {
  const snapshot = row(userId);
  if (!snapshot.track_id) return;
  const duration = durationOf(snapshot);
  const clamped = Math.max(0, Math.min(Math.trunc(positionMs), duration || Number.MAX_SAFE_INTEGER));
  write(userId, { position_ms: clamped, anchor_at: Date.now() });
}

export function seek(userId: string, positionMs: number): PlayerState {
  return commit(userId, () => seekTo(userId, positionMs));
}

/** Advance through the play order. `manual` (a skip) ignores repeat-one; false is a natural end. */
export function next(userId: string, manual = true): PlayerState {
  return commit(userId, () => {
    const snapshot = row(userId);
    if (parseQueue(snapshot.queue_json).length === 0) return;
    if (!manual) {
      finishCurrent(userId);
      return;
    }
    const pos = orderPosition(snapshot);
    // with nothing loaded, the queue already points at the next thing to play
    const from = snapshot.track_id ? pos + 1 : Math.max(0, pos);
    const wrap = snapshot.repeat === "all";
    if (activateFrom(userId, from, { wrap })) return;
    if (wrap || !snapshot.track_id) stop(userId);
    else holdAtEnd(userId);
  });
}

/**
 * A client says the current track ended naturally (PUT /api/player/finished).
 *
 * Idempotent: a report about an item that is no longer current — the ticker, or another
 * client, already moved on — changes nothing. Reports while paused are ignored for the same
 * reason (the end was already applied, or someone paused meanwhile), and so are reports from
 * a device that is not the one playing (fromActiveDevice).
 */
export function finished(userId: string, trackId: number, queueIndex: number, caller: DeviceInfo | null = null): PlayerState {
  return commit(userId, () => {
    const snapshot = row(userId);
    if (!fromActiveDevice(userId, snapshot, caller)) return;
    if (snapshot.track_id !== trackId || snapshot.queue_index !== queueIndex) return;
    if (caller && caller.id === snapshot.active_device_id) {
      signOfLife(userId, caller.id);
      // paused because it was taken for gone: it played the song to its end all the same
      if (isPausedAway(snapshot)) return finishCurrent(userId);
    }
    if (!snapshot.is_playing) return;
    // Same item but its clock is in the first half: repeat one (or repeat all on a one-item
    // queue) already restarted it, and this report is about the playthrough before. A
    // client's audio lags the server clock, never leads it by half a track.
    const duration = durationOf(snapshot);
    if (duration > 0 && currentPosition(snapshot) < duration / 2) return;
    finishCurrent(userId);
  });
}

/** PUT /api/player/sync: where a device's audio actually is. */
export interface SyncReport {
  /** the session the device's queue came from */
  sessionId: string;
  trackId: number;
  queueIndex: number;
  positionMs: number;
  isPlaying: boolean;
  /**
   * Only apply this report if the state is still the one with this updatedAt: a plain position
   * correction must not undo a command someone gave meanwhile (a play right after a pause).
   */
  ifUpdatedAt?: number;
}

/**
 * A device says which queue item its audio is on, how far in, and whether it plays.
 *
 * Three uses, one rule: the server clock follows the device. The audible device re-anchors
 * the clock it ran ahead of while the first bytes were in flight (same item, new position);
 * a device that moved on to the next item by itself confirms it; and a device that played on
 * without a connection hands back the item and position it got to. The report must be about
 * this queue — same session, and the item it names at that index — or it is refused with a
 * 409 and the device takes the server's state instead. A play is recorded only when the item
 * changes, so re-anchoring the same item many times counts it once.
 */
export function sync(userId: string, report: SyncReport, caller: DeviceInfo | null = null): PlayerState {
  return commit(userId, () => {
    const snapshot = row(userId);
    if (report.ifUpdatedAt !== undefined && snapshot.updated_at !== report.ifUpdatedAt) return;
    // a device handing back what it played offline while another one played claims first (transfer)
    if (!fromActiveDevice(userId, snapshot, caller)) return;
    if (caller && caller.id === snapshot.active_device_id) signOfLife(userId, caller.id);
    if (snapshot.session_id !== report.sessionId) {
      fail(409, "session_changed", "the queue was replaced since this device loaded it");
    }
    if (parseQueue(snapshot.queue_json)[report.queueIndex] !== report.trackId) {
      fail(409, "queue_changed", "the queue no longer holds that track at that index");
    }
    const track = playable(report.trackId);
    if (!track) fail(409, "track_unavailable", "that track's audio is not on the server");
    const duration = track.durationMs;
    const sameItem = snapshot.track_id === track.id && snapshot.queue_index === report.queueIndex;
    write(userId, {
      track_id: track.id,
      queue_index: report.queueIndex,
      position_ms: Math.max(0, Math.min(Math.trunc(report.positionMs), duration || Number.MAX_SAFE_INTEGER)),
      anchor_at: Date.now(),
      is_playing: report.isPlaying ? 1 : 0,
    });
    if (!sameItem) recordPlay(userId, track.id);
    // stopped at the end of its song, out of reach of the server: what the sleep timer was set to
    if (snapshot.sleep_after_track && !report.isPlaying && duration > 0 && report.positionMs >= duration - END_SLACK_MS) {
      write(userId, { sleep_after_track: 0 });
    }
    // the device whose audio this is plays it (a hand-back after playing offline included)
    if (report.isPlaying && caller) write(userId, { active_device_id: caller.id, active_device_name: caller.name });
  });
}

/**
 * Back through the play order. `skip` (a swipe across the player, which shows the previous
 * song sliding in) always goes to the previous song; the button restarts the current one
 * unless it is near its beginning.
 */
export function previous(userId: string, { skip = false }: { skip?: boolean } = {}): PlayerState {
  return commit(userId, () => {
    const snapshot = row(userId);
    if (parseQueue(snapshot.queue_json).length === 0) return;
    // Spotify-like: restart the track unless we are near the beginning
    if (!skip && snapshot.track_id && currentPosition(snapshot) > 3000) {
      seekTo(userId, 0);
      return;
    }
    const pos = orderPosition(snapshot);
    if (activateFrom(userId, pos - 1, { step: -1, wrap: snapshot.repeat === "all" })) return;
    seekTo(userId, 0);
  });
}

export function setVolume(userId: string, volume: number): PlayerState {
  const v = Math.max(0, Math.min(1, volume));
  return commit(userId, () => {
    write(userId, { volume: v, muted: v === 0 ? 1 : 0 });
  });
}

export function setMuted(userId: string, muted: boolean): PlayerState {
  return commit(userId, () => {
    write(userId, { muted: muted ? 1 : 0 });
  });
}

/**
 * Shuffle on or off. Either way the songs the user queued stay next, in their order: on, the
 * rest is dealt after them; off, the list goes back to its own order with them moved in right
 * after the current song (shuffled, where they sit in the list did not matter).
 */
function setShuffleNow(userId: string, enabled: boolean): void {
  const snapshot = row(userId);
  // a second "on" (another client, a double tap) must not reshuffle what is coming up
  if ((snapshot.shuffle === 1) === enabled) return;
  const ids = parseQueue(snapshot.queue_json);
  const current = snapshot.queue_index;
  const queued = snapshot.track_id === null ? [] : parseQueued(snapshot, ids.length);
  if (enabled) {
    // a fresh order every time it is turned on, as people expect from the button; it is
    // stored, so it stays put until shuffle is turned off again or the queue is replaced
    const seed = `${snapshot.session_id}:${crypto.randomUUID()}`;
    const order = queuedNext(buildShuffleOrder(ids.length, current, seed), current, queued);
    write(userId, { shuffle: 1, shuffle_json: JSON.stringify(order) });
    return;
  }
  const order = queuedNext(ids.map((_, i) => i), current, queued);
  const moved = new Map(order.map((index, k) => [index, k]));
  write(userId, {
    shuffle: 0,
    shuffle_json: "[]",
    queue_json: JSON.stringify(order.map((index) => ids[index] as number)),
    queue_index: moved.get(current) ?? current,
    queued_json: JSON.stringify(queued.map((index) => moved.get(index) as number)),
  });
}

export function setShuffle(userId: string, enabled: boolean): PlayerState {
  return commit(userId, () => setShuffleNow(userId, enabled));
}

export function setRepeat(userId: string, mode: RepeatMode): PlayerState {
  return commit(userId, () => {
    write(userId, { repeat: mode });
  });
}

/**
 * "Add to queue" and "Play next": songs the user queued, in the order given. They play next,
 * ahead of the rest of the list (Spotify's "Next in queue"): "Add to queue" after the songs
 * queued before them, "Play next" in front of those. Shuffle, autoplay and sorting leave them
 * there (keepQueuedNext). Ids the library does not know are passed over (a track deleted
 * meanwhile); none known is a 404.
 */
export function queueAdd(userId: string, trackIds: number | readonly number[], next_ = false): PlayerState {
  const requested = typeof trackIds === "number" ? [trackIds] : [...trackIds];
  return commit(userId, () => {
    const known = lookupTracks(requested);
    const added = requested.filter((id) => known.has(id));
    if (added.length === 0) fail(404, "not_found", "track not found");
    if (parseQueue(row(userId).queue_json).length + added.length > MAX_QUEUE) {
      fail(400, "queue_full", `the queue holds at most ${MAX_QUEUE} tracks`);
    }
    insertTracks(userId, added, next_ ? "next" : "queue");
  });
}

/**
 * Where insertTracks puts songs in the play order: in front of the queued songs (`next`), after
 * them (`queue`) — both queued themselves — or after everything (`end`: autoplay's picks).
 */
type Placement = "next" | "queue" | "end";

/**
 * queueAdd without the checks: `added` are known ids that fit under MAX_QUEUE. Unshuffled the
 * list is the play order, so they go into the list where they play; under shuffle they go at
 * the end of the list and into the permutation where they play. Into an empty queue they are
 * the queue, the first loaded (paused) and the others queued after it; with nothing loaded they
 * go in front of where play starts, the same way — what was queued is what play starts with.
 */
function insertTracks(userId: string, added: number[], place: Placement): void {
  const snapshot = row(userId);
  const ids = parseQueue(snapshot.queue_json);
  const order = playOrder(snapshot, ids.length);
  const loaded = snapshot.track_id !== null && ids.length > 0;
  const queued = loaded ? parseQueued(snapshot, ids.length) : [];
  // where play starts (nothing loaded), or the current item
  const at = Math.max(0, order.indexOf(snapshot.queue_index));
  const slot =
    place === "end" || ids.length === 0
      ? order.length
      : !loaded
        ? at
        : at + 1 + (place === "queue" ? queued.length : 0);
  const insertAt = snapshot.shuffle ? ids.length : slot;
  const count = added.length;
  const shift = (i: number) => (i >= insertAt ? i + count : i);
  const inserted = added.map((_, k) => insertAt + k);
  const shifted = order.map(shift);
  const nextOrder = [...shifted.slice(0, slot), ...inserted, ...shifted.slice(slot)];
  const kept = queued.map(shift);
  const nextQueued =
    place === "end" ? kept : !loaded ? inserted.slice(1) : place === "next" ? [...inserted, ...kept] : [...kept, ...inserted];
  write(userId, {
    queue_json: JSON.stringify([...ids.slice(0, insertAt), ...added, ...ids.slice(insertAt)]),
    // the current track keeps pointing at the same song after the insert
    queue_index: ids.length === 0 ? 0 : shift(snapshot.queue_index),
    shuffle_json: snapshot.shuffle ? JSON.stringify(nextOrder) : snapshot.shuffle_json,
    queued_json: JSON.stringify(nextQueued),
  });
  if (!loaded && !activateFrom(userId, ids.length === 0 ? 0 : at, { keepPlaying: false })) stop(userId);
}

/**
 * The songs the user queued play next: right after the current item in the play order, in the
 * order they were queued. Runs after every change (commit), so every way of moving on keeps it:
 *
 * - a queued entry that has started is no longer queued, and nor is one playback moved past
 *   (a jump further down, a device that could not play it): they are behind the current item;
 * - when the current item moves back (previous, a jump to an earlier song), the queued ones
 *   follow it: under shuffle in the permutation, otherwise in the list — only entries after the
 *   current one move, so its index stays and a device playing it is not disturbed;
 * - with nothing loaded nothing is queued: songs queued then are loaded at once (insertTracks),
 *   so nothing being loaded means none of them could play.
 */
function keepQueuedNext(userId: string): void {
  const snapshot = row(userId);
  if (snapshot.queued_json === "[]") return;
  const ids = parseQueue(snapshot.queue_json);
  if (snapshot.track_id === null || ids.length === 0) {
    write(userId, { queued_json: "[]" });
    return;
  }
  const order = playOrder(snapshot, ids.length);
  const position = new Map(order.map((index, k) => [index, k]));
  const at = position.get(snapshot.queue_index) ?? -1;
  const queued = parseQueued(snapshot, ids.length).filter((index) => (position.get(index) ?? -1) > at);
  if (queued.every((index, k) => order[at + 1 + k] === index)) {
    write(userId, { queued_json: JSON.stringify(queued) });
    return;
  }
  const next = queuedNext(order, snapshot.queue_index, queued);
  if (snapshot.shuffle) {
    write(userId, { shuffle_json: JSON.stringify(next), queued_json: JSON.stringify(queued) });
    return;
  }
  // unshuffled the play order is the list: entry next[k] goes to index k
  const moved = new Map(next.map((index, k) => [index, k]));
  write(userId, {
    queue_json: JSON.stringify(next.map((index) => ids[index] as number)),
    queue_index: moved.get(snapshot.queue_index) as number,
    queued_json: JSON.stringify(queued.map((index) => moved.get(index) as number)),
  });
}

/**
 * Autoplay (see autoplay.ts): the last song in the play order has started, so line up more.
 * Runs after every change (commit), and does nothing unless the current item is the last one
 * with repeat off — repeat all goes round instead, and with nothing loaded there is nothing
 * to carry on from.
 */
function topUp(userId: string): void {
  const snapshot = row(userId);
  if (!snapshot.autoplay || snapshot.repeat !== "off" || snapshot.track_id === null) return;
  const ids = parseQueue(snapshot.queue_json);
  const order = playOrder(snapshot, ids.length);
  if (ids.length === 0 || order.indexOf(snapshot.queue_index) !== order.length - 1) return;
  const count = Math.min(AUTOPLAY_BATCH, MAX_QUEUE - ids.length);
  if (count <= 0) return;
  const known = lookupTracks(pickAutoplay({ userId, count, exclude: new Set(ids) }));
  const picked = [...known.keys()].slice(0, count);
  if (picked.length === 0) return;
  insertTracks(userId, picked, "end");
}

/** The longest sleep timer: a day. */
export const MAX_SLEEP_MINUTES = 24 * 60;

/** Pause by itself in so many minutes, or when the current song ends; null turns the timer off. */
export function setSleep(userId: string, timer: { minutes: number } | { afterTrack: true } | null): PlayerState {
  return commit(userId, () => {
    write(userId, {
      sleep_at: timer && "minutes" in timer ? Date.now() + timer.minutes * 60_000 : null,
      sleep_after_track: timer && "afterTrack" in timer ? 1 : 0,
    });
  });
}

export function setAutoplay(userId: string, enabled: boolean): PlayerState {
  return commit(userId, () => {
    write(userId, { autoplay: enabled ? 1 : 0 });
  });
}

/**
 * Remove one queue slot. Removing the current item behaves like skipping it: what follows
 * it in the play order takes over (keeping the play/pause state), wrapping under repeat
 * all; with nothing after it the player stops rather than falling back to the previous track.
 */
export function queueRemove(userId: string, index: number): PlayerState {
  return commit(userId, () => {
    const snapshot = row(userId);
    const ids = parseQueue(snapshot.queue_json);
    if (!Number.isInteger(index) || index < 0 || index >= ids.length) return;
    if (ids.length === 1) {
      clearQueue(userId);
      return;
    }
    const order = playOrder(snapshot, ids.length);
    const pos = order.indexOf(index);
    const shift = (i: number) => (i > index ? i - 1 : i);
    const newOrder = order.filter((i) => i !== index).map(shift);
    const updated = [...ids.slice(0, index), ...ids.slice(index + 1)];
    const shuffleJson = snapshot.shuffle ? JSON.stringify(newOrder) : snapshot.shuffle_json;
    const queuedJson = JSON.stringify(parseQueued(snapshot, ids.length).filter((i) => i !== index).map(shift));
    const wasCurrent = index === snapshot.queue_index;
    if (!wasCurrent) {
      write(userId, {
        queue_json: JSON.stringify(updated),
        queue_index: shift(snapshot.queue_index),
        shuffle_json: shuffleJson,
        queued_json: queuedJson,
      });
      return;
    }
    // the entry after the removed one now sits at the removed one's play-order position
    const successor = newOrder[pos] ?? newOrder[0] ?? 0;
    write(userId, { queue_json: JSON.stringify(updated), queue_index: successor, shuffle_json: shuffleJson, queued_json: queuedJson });
    if (snapshot.track_id === null) return;
    const wrap = snapshot.repeat === "all";
    if (!activateFrom(userId, pos, { wrap, keepPlaying: snapshot.is_playing === 1 })) stop(userId);
  });
}

/**
 * Empty the queue. `keepCurrent` (the queue drawer's "Clear") keeps the item that is loaded as
 * the only entry, playing on from where it is — what is heard does not change; with nothing
 * loaded it empties the queue all the same.
 */
function clearQueue(userId: string, keepCurrent = false): void {
  const snapshot = row(userId);
  if (keepCurrent && snapshot.track_id !== null) {
    write(userId, {
      queue_json: JSON.stringify([snapshot.track_id]),
      queue_index: 0,
      shuffle_json: snapshot.shuffle ? "[0]" : "[]",
      queued_json: "[]",
    });
    return;
  }
  write(userId, {
    queue_json: "[]",
    queue_index: 0,
    shuffle_json: "[]",
    queued_json: "[]",
    track_id: null,
    is_playing: 0,
    position_ms: 0,
    anchor_at: Date.now(),
  });
}

export function queueClear(userId: string, { keepCurrent = false }: { keepCurrent?: boolean } = {}): PlayerState {
  return commit(userId, () => clearQueue(userId, keepCurrent));
}

export interface QueueMove {
  /** the entry to move (QueueItem.index) */
  index: number;
  /** the entry it goes in front of in the play order (QueueItem.index); null: after all of them */
  before: number | null;
  /** the track the caller sees at `index`: a queue that changed meanwhile is refused (409) */
  trackId?: number;
  /** right after the queued songs it could be either: whether it is one of them (left out: what it was) */
  queued?: boolean;
}

/**
 * Move an upcoming entry to another place among the upcoming ones (a drag in the queue
 * drawer). Under shuffle the permutation changes and the list stays; otherwise the list is
 * reordered. The current item and everything before it stay put, so nothing that plays is
 * disturbed. With nothing loaded, "upcoming" starts at the entry play starts on, and an entry
 * moved in front of it becomes that entry.
 *
 * The songs the user queued are the first of the upcoming ones: an entry dropped in front of
 * one of them is queued from then on, one dropped further down the list is not, and one dropped
 * right where the two meet stays what it was, unless `queued` says (the app's Undo puts back a
 * song that was not queued by queueing it first).
 */
export function queueMove(userId: string, { index, before, trackId, queued: asQueued }: QueueMove): PlayerState {
  return commit(userId, () => {
    const snapshot = row(userId);
    const ids = parseQueue(snapshot.queue_json);
    const inRange = (i: number) => Number.isInteger(i) && i >= 0 && i < ids.length;
    if (!inRange(index) || (before !== null && !inRange(before))) {
      fail(409, "queue_changed", "the queue has no entry at that index");
    }
    if (trackId !== undefined && ids[index] !== trackId) {
      fail(409, "queue_changed", "the queue no longer holds that track at that index");
    }
    const order = playOrder(snapshot, ids.length);
    const current = Math.max(0, order.indexOf(snapshot.queue_index));
    const first = snapshot.track_id === null ? current : current + 1;
    const from = order.indexOf(index);
    const to = before === null ? order.length : order.indexOf(before);
    if (from < first || to < first) fail(400, "invalid_field", "only upcoming entries can be moved");
    const stays = to === from || to === from + 1;
    if (stays && asQueued === undefined) return;
    const moved = order.filter((i) => i !== index);
    moved.splice(stays ? from : to > from ? to - 1 : to, 0, index);
    const queued = new Set(snapshot.track_id === null ? [] : parseQueued(snapshot, ids.length));
    // the other queued ones come first: among them it is queued, further down it is not
    const others = queued.size - (queued.has(index) ? 1 : 0);
    const place = moved.indexOf(index) - first;
    const joins = snapshot.track_id !== null && (place < others || (place === others && (asQueued ?? queued.has(index))));
    const nowQueued = moved.filter((i) => (i === index ? joins : queued.has(i)));
    if (snapshot.shuffle) {
      write(userId, { shuffle_json: JSON.stringify(moved), queue_index: moved[current] as number, queued_json: JSON.stringify(nowQueued) });
    } else {
      // unshuffled the play order is the list: the list takes the new order, the current item
      // (or, stopped, the entry play starts on) keeps its position
      const at = new Map(moved.map((i, k) => [i, k]));
      write(userId, {
        queue_json: JSON.stringify(moved.map((i) => ids[i] as number)),
        queue_index: current,
        queued_json: JSON.stringify(nowQueued.map((i) => at.get(i) as number)),
      });
    }
  });
}

/**
 * Sort the upcoming entries (the queue drawer's "Sort"): by a track field, or turned round
 * ("reverse"). Like queueMove, only what comes after the current item changes — under shuffle
 * the permutation, otherwise the list — so nothing that plays is disturbed. `desc` defaults to
 * the key's own starting direction (newest first for the date added). Entries whose track left
 * the library keep to the end. The songs the user queued are sorted among themselves and stay
 * first: a sort does not put the rest of the list ahead of them.
 */
export function queueSort(userId: string, by: TrackSortKey | "reverse", desc?: boolean): PlayerState {
  return commit(userId, () => {
    const snapshot = row(userId);
    const ids = parseQueue(snapshot.queue_json);
    const order = playOrder(snapshot, ids.length);
    const current = Math.max(0, order.indexOf(snapshot.queue_index));
    const first = snapshot.track_id === null ? current : current + 1;
    const upcoming = order.slice(first);
    if (upcoming.length < 2) return;
    const sort = (part: number[]): number[] => {
      if (by === "reverse") return [...part].reverse();
      const byId = lookupTracks(part.map((i) => ids[i] as number));
      const known = part.filter((i) => byId.has(ids[i] as number));
      const tracks = known.map((i) => byId.get(ids[i] as number) as ExportTrack);
      const sorted = sortedIndices(tracks, { by, desc: desc ?? defaultDesc(by) }).map((k) => known[k] as number);
      return [...sorted, ...part.filter((i) => !byId.has(ids[i] as number))];
    };
    // the queued ones are the first upcoming entries (keepQueuedNext)
    const queuedCount = snapshot.track_id === null ? 0 : parseQueued(snapshot, ids.length).length;
    const queued = sort(upcoming.slice(0, queuedCount));
    const next = [...order.slice(0, first), ...queued, ...sort(upcoming.slice(queuedCount))];
    if (next.every((i, k) => i === order[k])) return;
    if (snapshot.shuffle) {
      write(userId, { shuffle_json: JSON.stringify(next), queue_index: next[current] as number, queued_json: JSON.stringify(queued) });
    } else {
      write(userId, {
        queue_json: JSON.stringify(next.map((i) => ids[i] as number)),
        queue_index: current,
        queued_json: JSON.stringify(queued.map((_, k) => first + k)),
      });
    }
  });
}

/** Jump straight to a queue slot. */
export function playIndex(userId: string, index: number): PlayerState {
  return commit(userId, () => {
    const snapshot = row(userId);
    const ids = parseQueue(snapshot.queue_json);
    if (ids.length === 0) return;
    const target = Math.max(0, Math.min(Math.trunc(index), ids.length - 1));
    const pos = playOrder(snapshot, ids.length).indexOf(target);
    if (!activateFrom(userId, pos, { wrap: snapshot.repeat === "all" })) stop(userId);
  });
}

// ---------------------------------------------------------------- clock

let timer: ReturnType<typeof setInterval> | null = null;
/** The last error logged per account, so a persistently broken row logs once, not every second. */
const lastTickError = new Map<string, string>();

/**
 * The heartbeat for one account, from the clock columns alone. Same reading as getState:
 * while playing, `positionMs` is the position at `positionUpdatedAt`, which is `at`.
 */
function clockFrame(snapshot: ClockRow, duration: number, at: number): ClockFrame {
  const isPlaying = snapshot.is_playing === 1 && snapshot.track_id !== null;
  return {
    updatedAt: snapshot.updated_at,
    trackId: snapshot.track_id,
    queueIndex: snapshot.queue_index,
    isPlaying,
    positionMs: positionAt(snapshot, duration, at),
    positionUpdatedAt: isPlaying ? at : snapshot.anchor_at,
    durationMs: duration,
  };
}

function tickAccount(snapshot: ClockRow, now: number): void {
  const duration = durationOf(snapshot);
  if (duration <= 0) return;
  if (snapshot.sleep_at !== null && now >= snapshot.sleep_at) {
    log("player", `sleep timer for ${snapshot.user_id}: pausing`);
    commit(snapshot.user_id, () => {
      write(snapshot.user_id, { sleep_at: null });
      pauseNow(snapshot.user_id);
    });
    return;
  }
  if (pauseIfAway(snapshot, duration, now)) return;
  // The raw clock, past the end: a device playing the track reports its real end (PUT
  // /finished) well before this, so this only ends tracks nobody is listening to.
  if (clockAt(snapshot, now) >= duration + END_GRACE_MS) {
    log("player", `track ${snapshot.track_id} finished`);
    commit(snapshot.user_id, () => finishCurrent(snapshot.user_id));
    return;
  }
  // heartbeat so clients can correct drift; it carries the unchanged updatedAt
  if (listeners.has(snapshot.user_id) && now - (lastFrameAt.get(snapshot.user_id) ?? 0) >= HEARTBEAT_MS) {
    fanOut(snapshot.user_id, { kind: "clock", clock: clockFrame(snapshot, duration, now) });
  }
}

/** One pass of the clock over every account that is playing. */
export function tick(now = Date.now()): void {
  let playing: ClockRow[];
  try {
    playing = db
      .query(
        `SELECT user_id, track_id, is_playing, position_ms, anchor_at, queue_index, updated_at, active_device_id, sleep_at
           FROM player_states WHERE is_playing = 1 AND track_id IS NOT NULL`,
      )
      .all() as ClockRow[];
    // a timer that ran out with the music paused has nothing left to do, and must not stop the next play
    db.query("UPDATE player_states SET sleep_at = NULL WHERE sleep_at <= ? AND (is_playing = 0 OR track_id IS NULL)").run(now);
  } catch (err) {
    log("player", "ticker could not read player states:", (err as Error).message);
    return;
  }
  // paused since: whoever plays next starts afresh
  const still = new Set(playing.map((snapshot) => snapshot.user_id));
  for (const userId of away.keys()) if (!still.has(userId)) away.delete(userId);
  for (const snapshot of playing) {
    // One account's broken state must not take down the process, and everyone's playback
    // with it; a throw here used to crash the server and crash-loop it on every restart.
    try {
      tickAccount(snapshot, now);
      lastTickError.delete(snapshot.user_id);
    } catch (err) {
      const message = (err as Error)?.stack ?? String(err);
      if (lastTickError.get(snapshot.user_id) !== message) {
        lastTickError.set(snapshot.user_id, message);
        log("player", `ticker failed for ${snapshot.user_id}:`, message);
      }
    }
  }
}

/** One ticker drives every account that is currently playing. */
export function startTicker(): void {
  if (timer) return;
  timer = setInterval(() => tick(), TICK_MS);
}

export function stopTicker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
