/**
 * Server-side player state — one queue, one position, per account.
 *
 * Every account owns its own queue, position, volume, shuffle order and repeat mode, so
 * two people (or one person signed in on a phone and in a car) never fight over a single
 * global transport. The audio itself is still played by whichever client is active; the
 * server owns the ordering, the queue and the position clock.
 */
import { existsSync } from "node:fs";
import { db } from "./db.ts";
import { getTracksByIds, recordPlay } from "./library.ts";
import { log } from "./util.ts";
import type { ExportTrack } from "./db.ts";
import type { PlayerState, QueueItem, RepeatMode } from "./types.ts";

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
}

const TICK_MS = 1000;

function ensureRow(userId: string): PlayerRow {
  let snapshot = db.query("SELECT * FROM player_states WHERE user_id = ?").get(userId) as PlayerRow | null;
  if (!snapshot) {
    db.query(
      `INSERT INTO player_states (user_id, is_playing, position_ms, anchor_at, volume, muted, shuffle, repeat,
                                  queue_json, queue_index, shuffle_json, session_id, updated_at)
       VALUES (?, 0, 0, ?, 0.8, 0, 0, 'off', '[]', 0, '[]', ?, ?)`,
    ).run(userId, Date.now(), crypto.randomUUID(), Date.now());
    snapshot = db.query("SELECT * FROM player_states WHERE user_id = ?").get(userId) as PlayerRow;
  }
  return snapshot;
}

function row(userId: string): PlayerRow {
  const existing = db.query("SELECT * FROM player_states WHERE user_id = ?").get(userId) as PlayerRow | null;
  return existing ?? ensureRow(userId);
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

function queueIds(userId: string): number[] {
  return parseQueue(row(userId).queue_json);
}

/** Stable per-session shuffle order: same permutation until the session changes. */
function hash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function buildShuffleOrder(length: number, currentIndex: number, sessionId: string): number[] {
  const rest = Array.from({ length }, (_, i) => i).filter((i) => i !== currentIndex);
  rest.sort((a, b) => hash(`${sessionId}:${a}`) - hash(`${sessionId}:${b}`));
  return currentIndex >= 0 && currentIndex < length ? [currentIndex, ...rest] : rest;
}

function playOrder(snapshot: PlayerRow): number[] {
  const length = parseQueue(snapshot.queue_json).length;
  if (!snapshot.shuffle || length === 0) return Array.from({ length }, (_, i) => i);
  let perm = parseQueue(snapshot.shuffle_json);
  if (perm.length !== length) {
    perm = buildShuffleOrder(length, snapshot.queue_index, snapshot.session_id);
    db.query("UPDATE player_states SET shuffle_json = ? WHERE user_id = ?").run(
      JSON.stringify(perm),
      snapshot.user_id,
    );
  }
  return perm;
}

function durationOf(snapshot: PlayerRow): number {
  if (!snapshot.track_id) return 0;
  const t = db.query("SELECT duration_ms FROM tracks WHERE id = ?").get(snapshot.track_id) as
    | { duration_ms: number }
    | null;
  return t?.duration_ms ?? 0;
}

function currentPosition(snapshot: PlayerRow, at = Date.now()): number {
  const duration = durationOf(snapshot);
  if (!snapshot.is_playing) return Math.min(snapshot.position_ms, duration || snapshot.position_ms);
  const elapsed = Math.max(0, at - snapshot.anchor_at);
  const pos = snapshot.position_ms + elapsed;
  return Math.min(duration || pos, pos);
}

// ---------------------------------------------------------------- listeners

type Listener = (state: PlayerState) => void;
/** One set of subscribers per account. */
const listeners = new Map<string, Set<Listener>>();

export function subscribe(userId: string, listener: Listener): () => void {
  let set = listeners.get(userId);
  if (!set) {
    set = new Set();
    listeners.set(userId, set);
  }
  const bucket = set;
  bucket.add(listener);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0) listeners.delete(userId);
  };
}

export function broadcast(userId: string): PlayerState {
  const state = getState(userId);
  for (const listener of listeners.get(userId) ?? []) {
    try {
      listener(state);
    } catch {
      /* a broken client must not break the others */
    }
  }
  return state;
}

// ---------------------------------------------------------------- public API

export function getState(userId: string): PlayerState {
  const snapshot = row(userId);
  const ids = parseQueue(snapshot.queue_json);
  const tracks = getTracksByIds(ids);
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const queue: QueueItem[] = ids
    .map((id, index) => ({ index, track: byId.get(id) as ExportTrack }))
    .filter((item) => !!item.track);
  const current = snapshot.track_id
    ? (byId.get(snapshot.track_id) ?? getTracksByIds([snapshot.track_id])[0] ?? null)
    : null;
  const durationMs = current?.durationMs ?? 0;
  return {
    track: current,
    isPlaying: snapshot.is_playing === 1 && !!current,
    positionMs: currentPosition(snapshot),
    positionUpdatedAt: snapshot.is_playing ? Date.now() : snapshot.anchor_at,
    durationMs,
    volume: snapshot.volume,
    muted: snapshot.muted === 1,
    shuffle: snapshot.shuffle === 1,
    repeat: snapshot.repeat,
    context: snapshot.context,
    queue,
    queueIndex: snapshot.queue_index,
    updatedAt: snapshot.updated_at,
    sessionId: snapshot.session_id,
  };
}

/**
 * Update one account's player state.
 *
 * The row is created first if it does not exist: an UPDATE against a missing row affects
 * zero rows and the write would vanish, leaving the account on the defaults.
 */
function write(
  userId: string,
  update: Partial<{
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
  }>,
): PlayerRow {
  ensureRow(userId);
  const fields = Object.keys(update);
  if (fields.length === 0) return row(userId);
  const assignments = fields.map((f) => `${f} = ?`).join(", ");
  const values = fields.map((f) => (update as Record<string, number | string | null>)[f] as number | string | null);
  db.query(`UPDATE player_states SET ${assignments}, updated_at = ? WHERE user_id = ?`).run(
    ...values,
    Date.now(),
    userId,
  );
  return row(userId);
}

/** Point the player at a queue index, load the track and start playback. */
function activate(userId: string, index: number, keepPlaying = true): boolean {
  const ids = queueIds(userId);
  if (ids.length === 0) return false;
  let target = index;

  // skip entries whose audio vanished from disk
  for (let attempts = 0; attempts < ids.length; attempts++) {
    if (target < 0 || target >= ids.length) break;
    const track = getTracksByIds([ids[target] as number])[0];
    if (track && existsSync(track.filePath)) {
      const snapshot = row(userId);
      write(userId, {
        track_id: track.id,
        queue_index: target,
        position_ms: 0,
        anchor_at: Date.now(),
        is_playing: keepPlaying ? 1 : 0,
        shuffle_json: snapshot.shuffle_json,
      });
      recordPlay(userId, track.id);
      return true;
    }
    log("player", `missing file for track ${ids[target]}, skipping`);
    target++;
  }
  return false;
}

/** Replace the queue and start playing. */
function playTracks(userId: string, trackIds: number[], context: string | null, startIndex = 0): void {
  ensureRow(userId);
  const ids = trackIds.filter((id) => Number.isFinite(id));
  const sessionId = crypto.randomUUID();
  const shuffleEnabled = row(userId).shuffle === 1;
  const start = Math.max(0, Math.min(startIndex, Math.max(0, ids.length - 1)));
  db.query(
    `UPDATE player_states
        SET queue_json = ?, queue_index = ?, context = ?, session_id = ?, shuffle_json = '[]', updated_at = ?
      WHERE user_id = ?`,
  ).run(JSON.stringify(ids), start, context, sessionId, Date.now(), userId);

  if (shuffleEnabled && ids.length > 0) {
    const order = buildShuffleOrder(ids.length, start, sessionId);
    db.query("UPDATE player_states SET shuffle_json = ? WHERE user_id = ?").run(JSON.stringify(order), userId);
  }
  if (ids.length === 0) {
    write(userId, { track_id: null, is_playing: 0, position_ms: 0, anchor_at: Date.now() });
    return;
  }
  activate(userId, start, true);
}

export interface PlayOptions {
  trackId?: number;
  trackIds?: number[];
  context?: string | null;
  startIndex?: number;
}

export function play(userId: string, options: PlayOptions = {}): PlayerState {
  if (options.trackIds && options.trackIds.length > 0) {
    playTracks(userId, options.trackIds, options.context ?? null, options.startIndex ?? 0);
    return broadcast(userId);
  }
  if (options.trackId !== undefined) {
    playTracks(userId, [options.trackId], options.context ?? null, options.startIndex ?? 0);
    return broadcast(userId);
  }
  // resume
  const snapshot = row(userId);
  if (!snapshot.track_id && queueIds(userId).length > 0) {
    activate(userId, 0, true);
    return broadcast(userId);
  }
  write(userId, { is_playing: 1, anchor_at: Date.now() });
  return broadcast(userId);
}

export function pause(userId: string): PlayerState {
  const snapshot = row(userId);
  write(userId, { is_playing: 0, position_ms: currentPosition(snapshot), anchor_at: Date.now() });
  return broadcast(userId);
}

export function toggle(userId: string): PlayerState {
  return row(userId).is_playing === 1 ? pause(userId) : play(userId);
}

export function seek(userId: string, positionMs: number): PlayerState {
  const snapshot = row(userId);
  const duration = durationOf(snapshot);
  const clamped = Math.max(0, Math.min(Math.trunc(positionMs), duration || Number.MAX_SAFE_INTEGER));
  write(userId, { position_ms: clamped, anchor_at: Date.now() });
  return broadcast(userId);
}

/** Advance through the play order. `manual` ignores repeat-one. */
export function next(userId: string, manual = true): PlayerState {
  const snapshot = row(userId);
  const ids = parseQueue(snapshot.queue_json);
  if (ids.length === 0) return broadcast(userId);

  if (!manual && snapshot.repeat === "one") {
    write(userId, { position_ms: 0, anchor_at: Date.now() });
    return broadcast(userId);
  }

  const order = playOrder(snapshot);
  const nextPos = order.indexOf(snapshot.queue_index) + 1;

  if (nextPos < order.length) {
    activate(userId, order[nextPos] as number, true);
    return broadcast(userId);
  }
  if (snapshot.repeat === "all") {
    activate(userId, order[0] as number, true);
    return broadcast(userId);
  }
  // end of queue
  const duration = durationOf(snapshot);
  write(userId, { is_playing: 0, position_ms: duration, anchor_at: Date.now() });
  return broadcast(userId);
}

export function previous(userId: string): PlayerState {
  const snapshot = row(userId);
  // Spotify-like: restart the track unless we are near the beginning
  if (currentPosition(snapshot) > 3000) return seek(userId, 0);
  const order = playOrder(snapshot);
  const prevPos = order.indexOf(snapshot.queue_index) - 1;
  if (prevPos >= 0) {
    activate(userId, order[prevPos] as number, true);
    return broadcast(userId);
  }
  if (snapshot.repeat === "all") {
    activate(userId, order[order.length - 1] as number, true);
    return broadcast(userId);
  }
  return seek(userId, 0);
}

export function setVolume(userId: string, volume: number): PlayerState {
  const v = Math.max(0, Math.min(1, volume));
  write(userId, { volume: v, muted: v === 0 ? 1 : 0 });
  return broadcast(userId);
}

export function setMuted(userId: string, muted: boolean): PlayerState {
  write(userId, { muted: muted ? 1 : 0 });
  return broadcast(userId);
}

export function setShuffle(userId: string, enabled: boolean): PlayerState {
  const snapshot = row(userId);
  const length = parseQueue(snapshot.queue_json).length;
  const order = enabled ? buildShuffleOrder(length, snapshot.queue_index, snapshot.session_id) : [];
  write(userId, { shuffle: enabled ? 1 : 0, shuffle_json: JSON.stringify(order) });
  return broadcast(userId);
}

export function setRepeat(userId: string, mode: RepeatMode): PlayerState {
  write(userId, { repeat: mode });
  return broadcast(userId);
}

export function queueAdd(userId: string, trackId: number, next_ = false): PlayerState {
  const snapshot = row(userId);
  const ids = parseQueue(snapshot.queue_json);
  const insertAt = ids.length === 0 ? 0 : next_ ? Math.min(snapshot.queue_index + 1, ids.length) : ids.length;
  const updated = [...ids.slice(0, insertAt), trackId, ...ids.slice(insertAt)];
  const wasEmpty = ids.length === 0;
  // the current track keeps pointing at the same song after the insert
  const newIndex = wasEmpty || insertAt > snapshot.queue_index ? snapshot.queue_index : snapshot.queue_index + 1;
  write(userId, { queue_json: JSON.stringify(updated), queue_index: newIndex });
  if (wasEmpty || snapshot.track_id === null) activate(userId, newIndex, false);
  return broadcast(userId);
}

export function queueRemove(userId: string, index: number): PlayerState {
  const snapshot = row(userId);
  const ids = parseQueue(snapshot.queue_json);
  if (index < 0 || index >= ids.length) return broadcast(userId);
  const wasCurrent = index === snapshot.queue_index;
  const updated = [...ids.slice(0, index), ...ids.slice(index + 1)];
  let queueIndex = snapshot.queue_index;
  if (index < snapshot.queue_index) queueIndex--;
  else if (wasCurrent) queueIndex = Math.min(queueIndex, updated.length - 1);
  write(userId, { queue_json: JSON.stringify(updated), queue_index: Math.max(0, queueIndex) });
  if (wasCurrent) {
    if (updated.length === 0) {
      write(userId, { track_id: null, is_playing: 0, position_ms: 0, anchor_at: Date.now() });
    } else {
      activate(userId, Math.max(0, queueIndex), snapshot.is_playing === 1);
    }
  }
  return broadcast(userId);
}

export function queueClear(userId: string): PlayerState {
  write(userId, {
    queue_json: "[]",
    queue_index: 0,
    shuffle_json: "[]",
    track_id: null,
    is_playing: 0,
    position_ms: 0,
    anchor_at: Date.now(),
  });
  return broadcast(userId);
}

/** Jump straight to a queue slot. */
export function playIndex(userId: string, index: number): PlayerState {
  const ids = queueIds(userId);
  if (ids.length === 0) return broadcast(userId);
  activate(userId, Math.max(0, Math.min(index, ids.length - 1)), true);
  return broadcast(userId);
}

// ---------------------------------------------------------------- clock

let timer: ReturnType<typeof setInterval> | null = null;
/** Tracks the last whole second we broadcast, per account, to avoid spamming clients. */
const lastBroadcastSecond = new Map<string, number>();

/** One ticker drives every account that is currently playing. */
export function startTicker(): void {
  if (timer) return;
  timer = setInterval(() => {
    const playing = db
      .query("SELECT * FROM player_states WHERE is_playing = 1 AND track_id IS NOT NULL")
      .all() as PlayerRow[];
    for (const snapshot of playing) {
      const duration = durationOf(snapshot);
      if (duration <= 0) continue;
      const position = currentPosition(snapshot);
      if (position >= duration - 250) {
        log("player", `track ${snapshot.track_id} finished`);
        next(snapshot.user_id, false);
        continue;
      }
      // heartbeat every 5s so clients can correct drift
      const second = Math.floor(position / 1000);
      if (second % 5 === 0 && lastBroadcastSecond.get(snapshot.user_id) !== second) {
        lastBroadcastSecond.set(snapshot.user_id, second);
        broadcast(snapshot.user_id);
      }
    }
  }, TICK_MS);
}

export function stopTicker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
