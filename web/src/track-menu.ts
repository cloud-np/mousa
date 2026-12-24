/** The song context menu's entries, kept apart from menu.ts so a test can import them without the DOM. */
import type { Track } from "./api.ts";

export interface MenuItem {
  label: string;
  icon: string;
  /** the data-action main.ts runs, and its data-* attributes */
  action: string;
  data?: Record<string, string | number>;
  danger?: boolean;
  /** "Add to playlist": on wider screens the playlists open beside the menu instead */
  playlists?: boolean;
  /** a choice of several ("Sort by"): ticked when it is the one in use */
  checked?: boolean;
  /** a few words after the label, dimmed ("A–Z") */
  hint?: string;
}

export type MenuEntry = MenuItem | "separator";

export const SEPARATOR = "separator" as const;

export interface TrackPlace {
  /** the row is in this playlist's page */
  playlistId?: number;
  /** the row is this entry of the queue (QueueItem.index) */
  queueIndex?: number;
  /** the song that plays: the player bar's own menu */
  playing?: boolean;
  /** with `playing`: what the sleep timer has left ("" when it is off) */
  sleep?: string;
  /** a row of a list, which plays on from it */
  inList?: boolean;
  /** that entry is the one that plays */
  current?: boolean;
  /** the song is downloaded to this device, so it can be removed from it */
  stored?: boolean;
  /** the song waits for a download to this device (or is downloading now) */
  queued?: boolean;
}

/** What a song's menu offers, in order; pure so a test can check it. */
export function trackMenuEntries(track: Track, place: TrackPlace = {}): MenuEntry[] {
  const id = track.id;
  const entries: MenuEntry[] = [];
  if (place.queueIndex !== undefined && !place.current) {
    entries.push({ label: "Play", icon: "play", action: "jump-queue", data: { index: place.queueIndex, track: id } });
  } else if (place.queueIndex === undefined && !place.playing && !track.missing) {
    // from its place in the list, as pressing the row does
    entries.push({ label: "Play", icon: "play", action: place.inList ? "play-from-row" : "play-track", data: { id } });
  }
  entries.push(
    { label: "Play next", icon: "queue", action: "queue-next", data: { id } },
    { label: "Add to queue", icon: "queueAdd", action: "queue-add", data: { id } },
    SEPARATOR,
    { label: "Add to playlist", icon: "plus", action: "add-to-playlist", data: { id }, playlists: true },
  );
  if (place.playlistId !== undefined) {
    entries.push({ label: "Remove from this playlist", icon: "close", action: "remove-from-playlist", data: { id, playlist: place.playlistId } });
  }
  if (place.queueIndex !== undefined) {
    entries.push({ label: "Remove from queue", icon: "close", action: "remove-queue", data: { index: place.queueIndex } });
  }
  if (track.artist) entries.push(SEPARATOR, { label: `Play ${track.artist}`, icon: "person", action: "play-artist", data: { artist: track.artist } });
  if (place.playing) entries.push(SEPARATOR, { label: "Sleep timer", icon: "bedtime", action: "sleep-timer", hint: place.sleep || undefined });
  // ---- song gifts ---- always offered: the composer explains when there is nobody to send to yet
  if (!track.missing) entries.push(SEPARATOR, { label: "Send to a friend…", icon: "heart", action: "msg-compose-track", data: { track: id } });
  // this device only: the song stays in the library. Stored once, so it is downloaded (or not)
  // in every playlist that holds it
  if (place.stored) entries.push(SEPARATOR, { label: "Remove download", icon: "cloudOff", action: "remove-download", data: { id } });
  else if (place.queued) entries.push(SEPARATOR, { label: "Cancel download", icon: "close", action: "cancel-download", data: { id } });
  else if (!track.missing) entries.push(SEPARATOR, { label: "Download", icon: "download", action: "download-track", data: { id } });
  // an external (read-only) library's tracks can be played, never deleted here
  if (!track.readOnly) entries.push(SEPARATOR, { label: "Delete from library", icon: "trash", action: "delete-track", data: { id }, danger: true });
  return entries;
}
