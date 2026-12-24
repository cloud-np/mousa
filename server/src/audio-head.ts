/**
 * What comes before the music in a song's file: the tags, the cover, the index.
 *
 * It decides how soon a song streamed over a phone's link is heard. An m4a's embedded cover is a
 * picture stream to Chrome (Android's too), which has no decoder for it at that point and reads
 * on for 2 MB trying to make sense of it before it plays a note: seven seconds on a 2.5 Mbit/s
 * link, against less than one for the same file without the cover. The clients never show that
 * picture (they ask for /api/tracks/:id/cover), so a stream for playing goes out with it hidden:
 * the box that holds the tags renamed to `free`, which every player skips. Four bytes change, no
 * offset moves, and the file on disk is not touched.
 */
import { closeSync, openSync, readSync } from "node:fs";

export interface AudioHead {
  /** where the music starts in the file */
  musicAt: number;
  /** m4a: where the type of the box with the tags stands ("udta"), if there is one */
  tagsAt: number | null;
}

/** What `tagsAt` is overwritten with on the way out. */
export const HIDDEN_BOX = new TextEncoder().encode("free");

const cache = new Map<string, AudioHead | null>();
const CACHE_MAX = 5000;

/**
 * The head of the file at `path`; null when it is not one this knows (its layout, then, says
 * nothing about how much a player needs). `version` names the file's contents (its ETag).
 */
export function audioHead(path: string, version: string): AudioHead | null {
  const known = cache.get(version);
  if (known !== undefined) return known;
  let head: AudioHead | null = null;
  try {
    const fd = openSync(path, "r");
    try {
      const at = (offset: number, length: number): Buffer | null => {
        const buffer = Buffer.alloc(length);
        return readSync(fd, buffer, 0, length, offset) === length ? buffer : null;
      };
      head = at(0, 4)?.toString("latin1") === "fLaC" ? flacHead(at) : mp4Head(at);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null; // not readable just now: nothing to remember
  }
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(version, head);
  return head;
}

type ReadAt = (offset: number, length: number) => Buffer | null;

function flacHead(at: ReadAt): AudioHead | null {
  let offset = 4;
  for (let block = 0; block < 200; block++) {
    const header = at(offset, 4);
    if (!header) return null;
    offset += 4 + header.readUIntBE(1, 3);
    if (header[0]! & 0x80) return { musicAt: offset, tagsAt: null };
  }
  return null;
}

/** One audio track with its index (moov) in front of the music (mdat), or null. */
function mp4Head(at: ReadAt): AudioHead | null {
  let offset = 0;
  let index: { tagsAt: number | null } | null = null;
  for (let box = 0; box < 50; box++) {
    const { type, size } = boxAt(at, offset) ?? {};
    if (!type || !size) return null;
    if (box === 0 && type !== "ftyp") return null;
    if (type === "mdat") return index && { musicAt: offset, tagsAt: index.tagsAt };
    if (type === "moov") {
      index = { tagsAt: null };
      let tracks = 0;
      for (let inner = offset + 8; inner < offset + size; ) {
        const child = boxAt(at, inner);
        if (!child?.size) return null;
        if (child.type === "trak" && ++tracks > 1) return null;
        if (child.type === "udta") index.tagsAt = inner + 4;
        inner += child.size;
      }
    }
    offset += size;
  }
  return null;
}

/** The box at `offset` (`size` 0: up to the end of the file, only ever an mdat). */
function boxAt(at: ReadAt, offset: number): { type: string; size: number } | null {
  const header = at(offset, 16) ?? at(offset, 8);
  if (!header) return null;
  const type = header.toString("latin1", 4, 8);
  let size = header.readUInt32BE(0);
  if (size === 1 && header.length === 16) size = Number(header.readBigUInt64BE(8));
  if (size === 0 && type === "mdat") size = Number.MAX_SAFE_INTEGER;
  return size < 8 ? null : { type, size };
}
