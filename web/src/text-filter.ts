/**
 * Filters typed over lists the app already holds (the search inside a playlist, the "Find a
 * playlist" field of a context menu): every word has to appear somewhere, ignoring case and
 * accents — "beyonce halo" finds "Halo" by Beyoncé.
 */

/** Lower case, accents dropped. */
export function foldText(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/** The words of what was typed, folded; none for a blank query (everything matches). */
export function filterWords(query: string): string[] {
  return foldText(query).split(/\s+/).filter(Boolean);
}

export function textMatches(text: string, words: readonly string[]): boolean {
  if (words.length === 0) return true;
  const folded = foldText(text);
  return words.every((word) => folded.includes(word));
}

/** Folded "title artist album", once per track object: a 2,000-song playlist is filtered on every key. */
const haystacks = new WeakMap<object, string>();

/** Whether every word is in the track's title, artist or album. */
export function trackMatches(track: { title: string; artist?: string | null; album?: string | null }, words: readonly string[]): boolean {
  if (words.length === 0) return true;
  let haystack = haystacks.get(track);
  if (haystack === undefined) {
    haystack = foldText(`${track.title}\n${track.artist ?? ""}\n${track.album ?? ""}`);
    haystacks.set(track, haystack);
  }
  return words.every((word) => (haystack as string).includes(word));
}
