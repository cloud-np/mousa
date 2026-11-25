/**
 * What an account listens to, as genres: the "taste" that orders Home and Discover (a metal
 * listener sees metal first and pop last) and the genres on the Rewind page.
 *
 * Songs carry no genre of their own (YouTube has none to give), so genres belong to artists:
 * MusicBrainz's community tags for the artist ("thrash metal", "heavy metal", "hard rock" …),
 * looked up once per artist in the background and kept in `artist_genres`. The free-form tags
 * are folded into a short list of broad genres (GENRES) that playlists and YouTube Music's
 * "Moods & genres" tiles can be matched against by their names.
 *
 * Nothing here ever blocks a request on the network: a profile is built from what is already
 * known, and the artists still unknown are queued for the next one.
 */
import { VERSION } from "./config.ts";
import { db } from "./db.ts";
import { log } from "./util.ts";

// ---------------------------------------------------------------- the genres

export interface Genre {
  id: string;
  label: string;
  /** Lower-case words and phrases that name it — in tags, playlist titles and mood tiles. */
  words: string[];
}

/**
 * Broad genres. Order matters only for ties. Words are matched as whole words (so "rap" is not
 * found in "trapped", and "pop" not in "popular").
 */
export const GENRES: Genre[] = [
  {
    id: "metal",
    label: "Metal",
    words: ["metal", "metalcore", "deathcore", "djent", "thrash", "grindcore", "doom", "sludge", "nwobhm", "headbang", "headbangers"],
  },
  { id: "rock", label: "Rock", words: ["rock", "grunge", "shoegaze", "post-rock", "stoner", "garage rock", "rock classics", "psychedelic"] },
  { id: "punk", label: "Punk", words: ["punk", "hardcore", "post-hardcore", "emo", "ska", "pop punk", "skate punk"] },
  { id: "hiphop", label: "Hip-hop", words: ["hip hop", "hip-hop", "hiphop", "rap", "trap", "drill", "grime", "boom bap", "rapcaviar", "most necessary"] },
  {
    id: "electronic",
    label: "Electronic",
    words: ["electronic", "electronica", "edm", "house", "techno", "trance", "dubstep", "drum and bass", "dnb", "electro", "synthwave", "idm", "dance", "club", "mint", "dance & electronic"],
  },
  {
    id: "pop",
    label: "Pop",
    // the charts are pop, whatever they are called
    words: ["pop", "dance-pop", "synthpop", "top hits", "today's top hits", "top 50", "top songs", "viral", "pop rising", "happy hits", "teen pop"],
  },
  { id: "rnb", label: "R&B & soul", words: ["r&b", "rnb", "soul", "neo soul", "neo-soul", "motown", "funk", "disco"] },
  { id: "latin", label: "Latin", words: ["latin", "latino", "reggaeton", "salsa", "bachata", "cumbia", "viva latino", "latin pop"] },
  { id: "kpop", label: "K-pop", words: ["k-pop", "kpop", "j-pop", "jpop", "k-pop on"] },
  { id: "jazz", label: "Jazz", words: ["jazz", "swing", "bebop", "bossa nova", "big band"] },
  { id: "classical", label: "Classical", words: ["classical", "orchestra", "orchestral", "baroque", "symphony", "opera", "romantic era", "classical essentials", "peaceful piano"] },
  { id: "country", label: "Country", words: ["country", "americana", "bluegrass", "hot country"] },
  { id: "folk", label: "Folk & acoustic", words: ["folk", "acoustic", "singer-songwriter", "singer songwriter"] },
  { id: "blues", label: "Blues", words: ["blues"] },
  { id: "reggae", label: "Reggae", words: ["reggae", "dancehall", "dub", "caribbean"] },
  { id: "greek", label: "Greek", words: ["greek", "laiko", "laïko", "rebetiko", "rembetiko", "entechno", "έντεχνο", "λαϊκό", "ρεμπέτικο", "ελληνικά", "ελληνική", "ελληνικό"] },
  { id: "indie", label: "Indie & alternative", words: ["indie", "alternative", "alt-rock", "alternative rock", "indie rock", "indie pop", "fresh finds"] },
  { id: "chill", label: "Chill", words: ["chill", "lofi", "lo-fi", "ambient", "downtempo", "chillout", "chill hits", "chill vibes", "sleep", "focus", "deep focus", "relax"] },
  { id: "soundtrack", label: "Soundtracks", words: ["soundtrack", "soundtracks", "film score", "score", "video game music", "musicals"] },
];

const BY_ID = new Map(GENRES.map((g) => [g.id, g]));

export function genreLabel(id: string): string {
  return BY_ID.get(id)?.label ?? id;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// whole words, Unicode-aware (Greek included): no letter or digit on either side
const MATCHERS: { id: string; re: RegExp }[] = GENRES.map((g) => ({
  id: g.id,
  re: new RegExp(`(?<![\\p{L}\\p{N}])(?:${g.words.map(escapeRegex).join("|")})(?![\\p{L}\\p{N}])`, "iu"),
}));

/** The genres a piece of text names: a tag, a playlist's title and blurb, a mood tile. */
export function genresIn(text: string): string[] {
  if (!text) return [];
  return MATCHERS.filter((m) => m.re.test(text)).map((m) => m.id);
}

/**
 * Fold an artist's tags (with their vote counts) into genre shares that sum to 1. A tag that
 * names two genres ("pop punk") counts for both.
 */
export function foldTags(tags: { name: string; count: number }[]): Record<string, number> {
  const out: Record<string, number> = {};
  let total = 0;
  for (const tag of tags) {
    const votes = Math.max(1, Number(tag.count) || 0);
    const ids = genresIn(tag.name);
    for (const id of ids) {
      out[id] = (out[id] ?? 0) + votes / ids.length;
      total += votes / ids.length;
    }
  }
  if (total === 0) return {};
  for (const id of Object.keys(out)) out[id] = (out[id] as number) / total;
  return out;
}

// ---------------------------------------------------------------- the artist cache

/** The cache key of an artist: case and surrounding space do not make a different one. */
export function artistKey(name: string): string {
  return name.trim().toLowerCase();
}

/** Known genres of artists (missing: not looked up yet; `{}`: looked up, nothing known). */
export function knownGenres(artists: string[]): Map<string, Record<string, number>> {
  const out = new Map<string, Record<string, number>>();
  const keys = [...new Set(artists.map(artistKey).filter(Boolean))];
  const query = db.query("SELECT artist_key, genres_json FROM artist_genres WHERE artist_key = ?");
  for (const key of keys) {
    const row = query.get(key) as { artist_key: string; genres_json: string } | null;
    if (!row) continue;
    try {
      out.set(key, JSON.parse(row.genres_json) as Record<string, number>);
    } catch {
      out.set(key, {});
    }
  }
  return out;
}

/** Store what is known of an artist (tests, and the lookup below). */
export function rememberGenres(artist: string, genres: Record<string, number>, source = "musicbrainz"): void {
  db.query(
    `INSERT INTO artist_genres (artist_key, genres_json, source, fetched_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(artist_key) DO UPDATE SET genres_json = excluded.genres_json, source = excluded.source, fetched_at = excluded.fetched_at`,
  ).run(artistKey(artist), JSON.stringify(genres), source, Date.now());
}

// ---------------------------------------------------------------- MusicBrainz lookups

/** Off with MOUSA_GENRE_LOOKUP=0 (and in the tests): the profile then uses what is cached. */
const LOOKUPS_ON = process.env.MOUSA_GENRE_LOOKUP !== "0";
/** MusicBrainz allows one request a second per client. */
const LOOKUP_GAP_MS = 1_100;
/** An artist MusicBrainz knew nothing about is asked about again after this long. */
const RETRY_EMPTY_MS = 30 * 86_400_000;
const QUEUE_MAX = 500;

const queue: string[] = [];
const queued = new Set<string>();
let running = false;

/** Ask MusicBrainz for these artists, in the background, one a second. Never throws. */
export function queueGenreLookups(artists: string[]): void {
  if (!LOOKUPS_ON) return;
  const known = knownGenres(artists);
  const stale = db.query("SELECT fetched_at, genres_json FROM artist_genres WHERE artist_key = ?");
  for (const name of artists) {
    const key = artistKey(name);
    if (!key || queued.has(key) || queue.length >= QUEUE_MAX) continue;
    if (known.has(key)) {
      const row = stale.get(key) as { fetched_at: number; genres_json: string } | null;
      const empty = row?.genres_json === "{}";
      if (!empty || !row || Date.now() - row.fetched_at < RETRY_EMPTY_MS) continue;
    }
    queued.add(key);
    queue.push(name.trim());
  }
  if (!running && queue.length > 0) void drain();
}

async function drain(): Promise<void> {
  running = true;
  try {
    while (queue.length > 0) {
      const name = queue.shift() as string;
      try {
        const genres = await lookupArtist(name);
        // null: the network failed — leave it unknown, a later profile queues it again
        if (genres !== null) rememberGenres(name, genres);
      } catch (err) {
        log("genres", `lookup of "${name}" failed:`, (err as Error).message);
      } finally {
        queued.delete(artistKey(name));
      }
      await new Promise((resolve) => setTimeout(resolve, LOOKUP_GAP_MS));
    }
  } finally {
    running = false;
  }
}

/** The artist's genre shares from MusicBrainz's tags; `{}` when it has none; null when unreachable. */
async function lookupArtist(name: string): Promise<Record<string, number> | null> {
  const query = `artist:"${name.replace(/["\\]/g, " ")}"`;
  const url = `https://musicbrainz.org/ws/2/artist/?query=${encodeURIComponent(query)}&fmt=json&limit=3`;
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { "User-Agent": `mousa/${VERSION} (self-hosted music player)`, Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return null;
  }
  // rate limited or down: try again another time
  if (res.status === 503 || res.status >= 500) return null;
  if (!res.ok) return {};
  const body = (await res.json().catch(() => null)) as {
    artists?: { name?: string; score?: number; tags?: { name: string; count: number }[] }[];
  } | null;
  const wanted = artistKey(name);
  // the best match that is really this artist (MusicBrainz scores fuzzy matches high too)
  const hit = (body?.artists ?? []).find((a) => (a.score ?? 0) >= 90 && artistKey(a.name ?? "") === wanted) ??
    (body?.artists ?? []).find((a) => (a.score ?? 0) >= 98);
  if (!hit?.tags?.length) return {};
  return foldTags(hit.tags);
}

// ---------------------------------------------------------------- an account's taste

export interface TasteGenre {
  id: string;
  label: string;
  /** Share of the account's known listening, 0…1. */
  share: number;
}

export interface Taste {
  genres: TasteGenre[];
  /** How much of the listening the genres are known for, 0…1: low means "still learning". */
  coverage: number;
  /** Enough is known to put some things first and others last. */
  confident: boolean;
}

const EMPTY_TASTE: Taste = { genres: [], coverage: 0, confident: false };

/**
 * The account's genres, weighted by what it plays (a play counts fully, a song merely in its
 * library a little — so a new account with a big import still has a taste). Unknown artists are
 * queued for a lookup; the next profile knows more.
 */
export function tasteOf(userId: string): Taste {
  const played = db
    .query(
      `SELECT t.artist AS artist, SUM(p.play_count) AS weight
         FROM user_track_plays p JOIN tracks t ON t.id = p.track_id
        WHERE p.user_id = ? AND t.artist <> ''
        GROUP BY t.artist COLLATE NOCASE ORDER BY weight DESC LIMIT 200`,
    )
    .all(userId) as { artist: string; weight: number }[];
  const owned = db
    .query(
      `SELECT t.artist AS artist, COUNT(*) * 0.25 AS weight
         FROM library_tracks lt JOIN tracks t ON t.id = lt.track_id
        WHERE lt.user_id = ? AND t.artist <> '' AND t.missing = 0
        GROUP BY t.artist COLLATE NOCASE ORDER BY weight DESC LIMIT 200`,
    )
    .all(userId) as { artist: string; weight: number }[];
  const weights = new Map<string, { name: string; weight: number }>();
  for (const row of [...played, ...owned]) {
    const key = artistKey(row.artist);
    const entry = weights.get(key) ?? { name: row.artist, weight: 0 };
    entry.weight += row.weight;
    weights.set(key, entry);
  }
  if (weights.size === 0) return EMPTY_TASTE;

  const ranked = [...weights.values()].sort((a, b) => b.weight - a.weight);
  const known = knownGenres(ranked.map((a) => a.name));
  queueGenreLookups(ranked.slice(0, 60).filter((a) => !known.has(artistKey(a.name))).map((a) => a.name));

  const sums: Record<string, number> = {};
  let total = 0;
  let covered = 0;
  for (const artist of ranked) {
    total += artist.weight;
    const genres = known.get(artistKey(artist.name));
    if (!genres || Object.keys(genres).length === 0) continue;
    covered += artist.weight;
    for (const [id, share] of Object.entries(genres)) sums[id] = (sums[id] ?? 0) + share * artist.weight;
  }
  if (covered === 0) return { genres: [], coverage: 0, confident: false };
  const genres = Object.entries(sums)
    .map(([id, sum]) => ({ id, label: genreLabel(id), share: sum / covered }))
    .filter((g) => g.share >= 0.02)
    .sort((a, b) => b.share - a.share);
  const coverage = covered / total;
  return { genres, coverage, confident: coverage >= 0.3 && covered >= 3 };
}

/**
 * How well a playlist, shelf or tile fits a taste, from its words: positive for the genres the
 * account plays, negative for a named genre it does not play at all (pop, for a metal fan),
 * 0 when it names no genre (a mood, "Fresh Finds") or nothing is known yet.
 */
export function tasteScore(text: string, taste: Taste): number {
  if (taste.genres.length === 0) return 0;
  const named = genresIn(text);
  if (named.length === 0) return 0;
  const share = new Map(taste.genres.map((g) => [g.id, g.share]));
  const best = Math.max(...named.map((id) => share.get(id) ?? 0));
  if (best > 0) return best;
  return taste.confident ? -0.5 : -0.1;
}

/** Sort things by how well they fit, keeping the given order among equals. */
export function byTaste<T>(items: T[], textOf: (item: T) => string, taste: Taste): T[] {
  if (taste.genres.length === 0) return items;
  return items
    .map((item, index) => ({ item, index, score: tasteScore(textOf(item), taste) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((x) => x.item);
}
