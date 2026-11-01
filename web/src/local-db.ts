/**
 * The device's own storage: downloaded audio and per-account snapshots of what the app last
 * saw (library, playlists, player), so it opens and plays with the server out of reach.
 *
 * IndexedDB, three object stores:
 *  - `audio_meta`  {id, version, size, mime, savedAt, unwantedSince} — small, read whole at boot
 *  - `audio_blobs` {id, blob} — the files themselves, read one at a time
 *  - `snapshots`   {key, value, savedAt} — keys are `${accountId}:${name}`
 *
 * Audio is keyed by library track id and shared by every account on the device (a track is
 * the same file whoever plays it). Nothing here imports app modules, and every call degrades
 * to "nothing stored" when IndexedDB is unavailable (private mode, blocked storage).
 */

export interface AudioMeta {
  id: number;
  /** `${fileSize}` as the server reported it; a different size means a new file. */
  version: string;
  size: number;
  mime: string;
  savedAt: number;
  /** When the track was found to be in no playlist (the 72 h grace starts); null otherwise. */
  unwantedSince: number | null;
  /**
   * When a play of the track last started on this device. Rows saved before this field existed
   * lack it (read as null); it is an extra property of the stored object, so no schema change.
   */
  lastPlayedAt?: number | null;
}

const DB_NAME = "mousa";
const DB_VERSION = 1;
const META = "audio_meta";
const BLOBS = "audio_blobs";
const SNAPSHOTS = "snapshots";

/**
 * How long an open request is waited for. WebKit can leave indexedDB.open() unanswered for
 * good, and the app's start reads its snapshots from here: it must go on without them rather
 * than never load, online or not.
 */
const OPEN_TIMEOUT_MS = 2_000;
/** After an open that failed outright, the next attempt waits this long (no request per call). */
const RETRY_AFTER_ERROR_MS = 30_000;

/** The open connection, once there is one. */
let connection: IDBDatabase | null = null;
/** The open request in flight: every call meanwhile waits on it rather than opening another. */
let opening: Promise<IDBDatabase | null> | null = null;
let failedAt = 0;

function adopt(db: IDBDatabase): void {
  // another tab upgrading the schema: let it, and reopen on next use
  db.onversionchange = () => {
    db.close();
    if (connection === db) connection = null;
  };
  // closed under us (Safari drops the connection of a long-backgrounded page, or site
  // data was cleared): open a fresh one on next use instead of failing until a reload
  db.onclose = () => {
    if (connection === db) connection = null;
  };
  connection = db;
}

/**
 * The database, or null when it cannot be had right now. An open request that does not
 * settle within OPEN_TIMEOUT_MS answers null to everyone waiting on it and is given up: the
 * next call starts a new one (should the old one succeed after all, its connection is used).
 */
function open(): Promise<IDBDatabase | null> {
  if (connection) return Promise.resolve(connection);
  if (opening) return opening;
  if (typeof indexedDB === "undefined" || Date.now() - failedAt < RETRY_AFTER_ERROR_MS) return Promise.resolve(null);
  let request: IDBOpenDBRequest;
  try {
    request = indexedDB.open(DB_NAME, DB_VERSION);
  } catch {
    failedAt = Date.now();
    return Promise.resolve(null);
  }
  const attempt = new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    // only from events and the timer, never synchronously: `attempt` is assigned by then
    const settle = (db: IDBDatabase | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (opening === attempt) opening = null;
      resolve(db);
    };
    const timer = setTimeout(() => {
      console.warn("[mousa] IndexedDB did not open in time: going on without it for now");
      settle(null);
    }, OPEN_TIMEOUT_MS);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: "id" });
      if (!db.objectStoreNames.contains(BLOBS)) db.createObjectStore(BLOBS, { keyPath: "id" });
      if (!db.objectStoreNames.contains(SNAPSHOTS)) db.createObjectStore(SNAPSHOTS, { keyPath: "key" });
    };
    request.onsuccess = () => {
      const db = request.result;
      // a later attempt got there first (this one had timed out): one connection is enough
      if (connection && connection !== db) {
        db.close();
        settle(connection);
        return;
      }
      adopt(db);
      settle(db);
    };
    request.onerror = () => {
      console.warn("[mousa] IndexedDB unavailable:", request.error?.message);
      failedAt = Date.now();
      settle(null);
    };
    // another tab holds an older version open: success follows once it lets go, or the
    // timeout answers meanwhile
    request.onblocked = () => undefined;
  });
  opening = attempt;
  return attempt;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

export const localDb = {
  /** Whether IndexedDB works here at all. */
  async available(): Promise<boolean> {
    return (await open()) !== null;
  },

  /** Every stored track's metadata (no blobs). */
  async audioMeta(): Promise<AudioMeta[]> {
    const db = await open();
    if (!db) return [];
    try {
      return await result(db.transaction(META, "readonly").objectStore(META).getAll() as IDBRequest<AudioMeta[]>);
    } catch {
      return [];
    }
  },

  /** One stored file, or null. The Blob is backed by the browser's storage, not memory. */
  async audioBlob(id: number): Promise<Blob | null> {
    const db = await open();
    if (!db) return null;
    try {
      const row = await result(db.transaction(BLOBS, "readonly").objectStore(BLOBS).get(id) as IDBRequest<{ id: number; blob: Blob } | undefined>);
      return row?.blob ?? null;
    } catch {
      return null;
    }
  },

  /**
   * Store a downloaded file and its metadata in one transaction, so a crash can never leave
   * metadata without bytes. Rejects (QuotaExceededError included) when it cannot be stored.
   */
  async putAudio(meta: AudioMeta, blob: Blob): Promise<void> {
    const db = await open();
    if (!db) throw new Error("IndexedDB unavailable");
    const tx = db.transaction([META, BLOBS], "readwrite");
    tx.objectStore(BLOBS).put({ id: meta.id, blob });
    tx.objectStore(META).put(meta);
    await done(tx);
  },

  /** Update metadata only (e.g. unwantedSince). */
  async putAudioMeta(meta: AudioMeta): Promise<void> {
    const db = await open();
    if (!db) return;
    const tx = db.transaction(META, "readwrite");
    tx.objectStore(META).put(meta);
    await done(tx).catch(() => undefined);
  },

  async deleteAudio(id: number): Promise<void> {
    const db = await open();
    if (!db) return;
    const tx = db.transaction([META, BLOBS], "readwrite");
    tx.objectStore(BLOBS).delete(id);
    tx.objectStore(META).delete(id);
    await done(tx).catch(() => undefined);
  },

  async clearAudio(): Promise<void> {
    const db = await open();
    if (!db) return;
    const tx = db.transaction([META, BLOBS], "readwrite");
    tx.objectStore(BLOBS).clear();
    tx.objectStore(META).clear();
    await done(tx).catch(() => undefined);
  },

  /** A snapshot for this account (`name` like "player", "home", "playlist:12"), or null. */
  async getSnapshot<T>(accountId: string, name: string): Promise<T | null> {
    const db = await open();
    if (!db) return null;
    try {
      const row = await result(
        db.transaction(SNAPSHOTS, "readonly").objectStore(SNAPSHOTS).get(`${accountId}:${name}`) as IDBRequest<
          { key: string; value: T; savedAt: number } | undefined
        >,
      );
      return row?.value ?? null;
    } catch {
      return null;
    }
  },

  /** Best effort: a snapshot that cannot be written is simply not there next time. */
  async putSnapshot(accountId: string, name: string, value: unknown): Promise<void> {
    const db = await open();
    if (!db) return;
    try {
      const tx = db.transaction(SNAPSHOTS, "readwrite");
      tx.objectStore(SNAPSHOTS).put({ key: `${accountId}:${name}`, value, savedAt: Date.now() });
      await done(tx);
    } catch (err) {
      console.warn(`[mousa] could not save the ${name} snapshot:`, (err as Error).message);
    }
  },

  /** Drop every snapshot of one account (signing out). Audio is kept: it is not personal. */
  async deleteSnapshots(accountId: string): Promise<void> {
    const db = await open();
    if (!db) return;
    try {
      const tx = db.transaction(SNAPSHOTS, "readwrite");
      const store = tx.objectStore(SNAPSHOTS);
      const range = IDBKeyRange.bound(`${accountId}:`, `${accountId}:￿`);
      store.delete(range);
      await done(tx);
    } catch {
      /* nothing to do */
    }
  },
};
