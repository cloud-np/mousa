/**
 * Library scanning against a fake Lidarr folder: read-only roots, the `missing` flag (a
 * scan never deletes a row), re-linking upgraded or renamed files, tags that OGG/OPUS keep
 * on the stream, track/disc order, cover art, the scan queue and query-string hardening.
 *
 * Server modules read their env (data dir, music dir, library roots) once, at import, and
 * `bun test` shares one module registry between test files — so the scenarios below run in
 * a child `bun test` of this file with its own env and throwaway folders, created under
 * MOUSA_DATA_DIR (or the system temp dir) and removed afterwards.
 *
 *   MOUSA_DATA_DIR=… MOUSA_MUSIC_DIR=… bun test server/test/library.test.ts   (needs ffmpeg)
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Database } from "bun:sqlite";

const CHILD = process.env.MOUSA_LIBRARY_TEST_ROOT;
const HAVE_FFMPEG = !!Bun.which("ffmpeg") && !!Bun.which("ffprobe");

// ---------------------------------------------------------------- fixtures

function ffmpeg(...args: string[]): void {
  const proc = Bun.spawnSync(["ffmpeg", "-v", "error", "-y", ...args], { stdout: "ignore", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`ffmpeg ${args.join(" ")}: ${proc.stderr.toString()}`);
}

interface Tags {
  title: string;
  artist?: string;
  album?: string;
  album_artist?: string;
  track?: string;
  disc?: string;
  comment?: string;
}

/** A 2-second tagged tone; `art` embeds a picture the way taggers do (attached_pic). */
function tone(out: string, codec: string[], tags: Tags, art?: string, seconds = 2): void {
  mkdirSync(dirname(out), { recursive: true });
  const meta = Object.entries(tags).flatMap(([k, v]) => ["-metadata", `${k}=${v}`]);
  const freq = String(200 + ((out.length * 37) % 600));
  const input = ["-f", "lavfi", "-i", `sine=frequency=${freq}:duration=${seconds}`];
  if (art) ffmpeg(...input, "-i", art, "-map", "0:a", "-map", "1:v", ...codec, "-c:v", "mjpeg", "-disposition:v", "attached_pic", ...meta, out);
  else ffmpeg(...input, "-map", "0:a", ...codec, ...meta, out);
}

const FLAC = ["-c:a", "flac"];
const MP3 = ["-c:a", "libmp3lame", "-b:a", "64k", "-id3v2_version", "3"];
const M4A = ["-c:a", "aac", "-b:a", "64k"];
const OPUS = ["-c:a", "libopus", "-b:a", "32k"];

/** Every file below `dir` with size + mtime, to prove a read-only root was not touched. */
function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else out.push(`${full} ${st.size} ${st.mtimeMs}`);
    }
  };
  walk(dir);
  return out;
}

// ---------------------------------------------------------------- scenarios

async function scenarios(root: string): Promise<void> {
  // the bunfig preload (setup.ts) runs in this child too and repoints both folders at its
  // own scratch dir, so claim them again before any server module reads them
  process.env.MOUSA_DATA_DIR = join(root, "data");
  process.env.MOUSA_MUSIC_DIR = join(root, "music");
  const MUSIC = join(root, "music");
  const LIDARR = join(root, "lidarr");
  const SOAD_ROOT = join(root, "soad");
  // the homeserver layout: one flat artist folder, five albums, Lidarr renaming off
  const SOAD = join(SOAD_ROOT, "System of a Down");
  const ART = join(root, "art");
  mkdirSync(ART, { recursive: true });
  for (const color of ["red", "blue", "green"]) {
    ffmpeg("-f", "lavfi", "-i", `color=c=${color}:s=64x64`, "-frames:v", "1", join(ART, `${color}.jpg`));
  }
  const red = join(ART, "red.jpg");
  const blue = join(ART, "blue.jpg");
  const green = join(ART, "green.jpg");
  const soad = (album: string, track: string, disc: string | null, extra: Partial<Tags> = {}): Tags => ({
    title: "",
    artist: "System of a Down",
    album,
    track,
    ...(disc ? { disc } : {}),
    ...extra,
  });

  // created out of order on purpose: "added" order must not become play order
  tone(join(SOAD, "10 - Forest.flac"), FLAC, { ...soad("Toxicity", "10/14", "1/1"), title: "Forest" }, red);
  tone(join(SOAD, "03 - Deer Dance.flac"), FLAC, { ...soad("Toxicity", "3/14", "1/1"), title: "Deer Dance" }, red);
  tone(join(SOAD, "01 - Prison Song.flac"), FLAC, { ...soad("Toxicity", "1/14", "1/1"), title: "Prison Song" }, red);
  tone(join(SOAD, "09 - System Of A Down - Vicinity Of Obscenity.flac"), FLAC, { ...soad("Hypnotize", "9", "1"), title: "Vicinity of Obscenity" }, blue);
  tone(join(SOAD, "01 - Attack.flac"), FLAC, { ...soad("Hypnotize", "01", "1"), title: "Attack" });
  tone(join(SOAD, "02 - B.Y.O.B..flac"), FLAC, { ...soad("Mezmerize", "2", null), title: "B.Y.O.B." });
  tone(join(SOAD, "01 - Soldier Side - Intro.flac"), FLAC, { ...soad("Mezmerize", "1", null), title: "Soldier Side - Intro" });
  tone(join(SOAD, "02 -Innervision.flac"), FLAC, { ...soad("Steal This Album!", "2/16", "1/1"), title: "Innervision" });
  tone(join(SOAD, "01 - Chic 'N' Stu.flac"), FLAC, { ...soad("Steal This Album!", "1/16", "1/1"), title: "Chic 'N' Stu" });
  tone(join(SOAD, "02 - Know.flac"), FLAC, { ...soad("System Of A Down", "2", null), title: "Know" }, green);
  tone(join(SOAD, "01 - Suite-Pee.flac"), FLAC, { ...soad("System Of A Down", "1", null), title: "Suite-Pee" }, green);

  // a standard Lidarr tree: OPUS (tags on the stream) with folder.jpg, a two-disc album
  // with the cover above its "CD 01/" folders, an mp3 album with embedded art, and a
  // format browsers cannot play
  const opusDir = join(LIDARR, "Opus Artist", "Opus Album (2020)");
  tone(join(opusDir, "Opus Artist - Opus Album - 01 - Opus First.opus"), OPUS, { title: "Opus First", artist: "Opus Artist", album: "Opus Album", track: "1/2" });
  copyFileSync(green, join(opusDir, "folder.jpg"));
  const double = join(LIDARR, "Test Artist", "Double Album (2016)");
  tone(join(double, "CD 02", "Test Artist - Double Album - 01 - Disc Two One.flac"), FLAC, { title: "Disc Two One", artist: "Test Artist", album: "Double Album", track: "1", disc: "2/2" });
  tone(join(double, "CD 01", "Test Artist - Double Album - 01 - Disc One One.flac"), FLAC, { title: "Disc One One", artist: "Test Artist", album: "Double Album", track: "1", disc: "1/2" });
  copyFileSync(red, join(double, "Cover.JPG"));
  const beta = join(LIDARR, "Test Artist", "Album Beta (2014)");
  tone(join(beta, "Test Artist - Album Beta - 01 - Beta One.mp3"), MP3, { title: "Beta One", artist: "Test Artist", album: "Album Beta", track: "1/2", disc: "1/1" }, blue);
  tone(join(beta, "Test Artist - Album Beta - 02 - Song [Explicit].mp3"), MP3, { title: "Song [Explicit]", artist: "Test Artist", album: "Album Beta", track: "2/2", disc: "1/1" }, blue);
  mkdirSync(join(LIDARR, "Odd"), { recursive: true });
  writeFileSync(join(LIDARR, "Odd", "Odd - 01 - Wavpack.wv"), "not really wavpack");

  // MUSIC_DIR: bracket words that used to pass for YouTube ids, and yt-dlp's comment tag
  tone(join(MUSIC, "Artist A - Song One [Explicit].m4a"), M4A, { title: "Song One", artist: "Artist A" });
  tone(join(MUSIC, "Artist B - Song Two [Explicit].m4a"), M4A, { title: "Song Two", artist: "Artist B" });
  tone(join(MUSIC, "Daft Punk - Instant Crush [Remastered].m4a"), M4A, {
    title: "Instant Crush",
    artist: "Daft Punk",
    comment: "https://www.youtube.com/watch?v=a5uQMwRMHcs",
  });

  const before = [...snapshot(LIDARR), ...snapshot(SOAD_ROOT)];

  const lib = await import("../src/library.ts");
  const { db } = await import("../src/db.ts");
  const { COVERS_DIR } = await import("../src/config.ts");
  const playlists = await import("../src/playlists.ts");
  const player = await import("../src/player.ts");
  const { ensureAuthTables } = await import("../src/auth.ts");
  const { handleApi } = await import("../src/api.ts");
  const USER = "library-test";

  const all = () => lib.listTracks({ limit: 2000 }).tracks;
  const byTitle = (title: string) => {
    const row = db.query("SELECT id FROM tracks WHERE title = ?").get(title) as { id: number } | null;
    if (!row) throw new Error(`no track titled ${title}`);
    return lib.getTrack(row.id)!;
  };

  describe("filename and tag parsing", () => {
    test("only real 11-character YouTube ids are taken from filenames", () => {
      expect(lib.parseFileName("Daft Punk - Instant Crush [khnokW3Mw24].m4a").videoId).toBe("khnokW3Mw24");
      for (const word of ["Explicit", "Acoustic", "Remastered", "Soundtracks"]) {
        expect(lib.parseFileName(`Some - Song [${word}].flac`).videoId).toBeNull();
      }
    });

    test("track numbers and Lidarr names", () => {
      expect(lib.parseFileName("01 - Prison Song.flac")).toMatchObject({ title: "Prison Song", trackNumber: 1 });
      expect(lib.parseFileName("02 -Innervision.flac")).toMatchObject({ title: "Innervision", trackNumber: 2 });
      expect(lib.parseFileName("09 - System Of A Down - Vicinity Of Obscenity.flac")).toMatchObject({
        artist: "System Of A Down",
        title: "Vicinity Of Obscenity",
        trackNumber: 9,
      });
      expect(lib.parseFileName("Test Artist - Album Alpha - 10 - Zeta.flac")).toMatchObject({
        artist: "Test Artist",
        album: "Album Alpha",
        trackNumber: 10,
        title: "Zeta",
      });
      for (const [raw, n] of [["9", 9], ["09", 9], ["9/12", 9], ["1/1", 1], ["", null], ["A1", null]] as const) {
        expect(lib.parseTagNumber(raw)).toBe(n);
      }
    });
  });

  describe("first scan", () => {
    test("scans MUSIC_DIR and every read-only root, counting unplayable formats", async () => {
      const report = await lib.scanLibrary();
      expect(report.files).toBe(19);
      expect(report.added).toBe(19);
      expect(report.unsupported).toEqual({ ".wv": 1 });
      expect(report.skippedRoots).toEqual([]);
    });

    test("nothing in a read-only root is created, changed or deleted", () => {
      expect([...snapshot(LIDARR), ...snapshot(SOAD_ROOT)]).toEqual(before);
    });

    test("the flat folder yields five albums, each in disc/track order", () => {
      const tracks = lib.listTracks({ sort: "album", q: "System of a Down", limit: 100 }).tracks;
      expect(tracks.map((t) => `${t.album}|${t.discNumber ?? "-"}|${t.trackNumber}|${t.title}`)).toEqual([
        "Hypnotize|1|1|Attack",
        "Hypnotize|1|9|Vicinity of Obscenity",
        "Mezmerize|-|1|Soldier Side - Intro",
        "Mezmerize|-|2|B.Y.O.B.",
        "Steal This Album!|1|1|Chic 'N' Stu",
        "Steal This Album!|1|2|Innervision",
        "System Of A Down|-|1|Suite-Pee",
        "System Of A Down|-|2|Know",
        "Toxicity|1|1|Prison Song",
        "Toxicity|1|3|Deer Dance",
        "Toxicity|1|10|Forest",
      ]);
      expect(tracks.every((t) => t.readOnly && !t.missing && t.videoId === null)).toBe(true);
    });

    test("a search matches every word, wherever it is, whatever its case and accents", () => {
      const titles = (q: string) => lib.listTracks({ q }).tracks.map((t) => t.title);
      expect(titles("toxicity FOREST down")).toEqual(["Forest"]);
      expect(titles("fórest")).toEqual(["Forest"]);
      expect(titles("forest hypnotize")).toEqual([]);
      expect(lib.listTracks({ q: "toxicity", limit: 1 })).toMatchObject({ total: 3, tracks: [{}] });
      // not a pattern
      expect(titles("%")).toEqual([]);
    });

    test("disc 1 plays before disc 2", () => {
      const tracks = lib.listTracks({ sort: "album", q: "Double Album" }).tracks;
      expect(tracks.map((t) => t.title)).toEqual(["Disc One One", "Disc Two One"]);
    });

    test("OPUS tags are read from the audio stream", () => {
      expect(byTitle("Opus First")).toMatchObject({ artist: "Opus Artist", album: "Opus Album", trackNumber: 1 });
    });

    test("cover art: embedded (one file per album), album-mates, folder images", () => {
      const prison = byTitle("Prison Song");
      const forest = byTitle("Forest");
      expect(prison.coverPath?.startsWith(COVERS_DIR)).toBe(true);
      expect(prison.coverPath).toBe(forest.coverPath);
      expect(prison.artUrl).toBe(`/api/tracks/${prison.id}/cover`);
      // Attack embeds nothing; Vicinity, on the same album, does
      expect(byTitle("Attack").coverPath).toBe(byTitle("Vicinity of Obscenity").coverPath);
      expect(byTitle("Attack").coverPath).not.toBeNull();
      expect(byTitle("Innervision").coverPath).toBeNull();
      expect(byTitle("Opus First").coverPath).toBe(join(opusDir, "folder.jpg"));
      expect(byTitle("Disc Two One").coverPath).toBe(join(double, "Cover.JPG"));
      const extracted = readdirSync(COVERS_DIR).filter((f) => f.startsWith("art-"));
      expect(extracted.length).toBe(3); // red, blue, green
    });

    test("bracket words are not video ids, so both [Explicit] files are kept", () => {
      expect(byTitle("Song One")).toMatchObject({ videoId: null, thumbnailUrl: null, readOnly: false });
      expect(byTitle("Song Two")).toMatchObject({ videoId: null, readOnly: false });
      expect(byTitle("Instant Crush").videoId).toBe("a5uQMwRMHcs");
    });

    test("an unchanged rescan re-reads nothing", async () => {
      const report = await lib.scanLibrary();
      expect(report).toMatchObject({ added: 0, updated: 0, removed: 0, relinked: 0 });
    });
  });

  describe("files that go away never take playlists with them", () => {
    let ids: number[] = [];
    let playlistId = 0;

    test("a folder moved away: rows kept and flagged missing, playlist and queue intact", async () => {
      ids = ["Prison Song", "Deer Dance", "Forest", "Opus First", "Song One"].map((t) => byTitle(t).id);
      playlistId = playlists.createPlaylist(USER, { name: "Road trip", trackIds: ids }).id;
      player.play(USER, { trackIds: ids, startIndex: 0 });
      player.pause(USER);
      const totalBefore = lib.listTracks().total;

      renameSync(SOAD, join(SOAD_ROOT, ".System of a Down (moved)"));
      tone(join(SOAD_ROOT, "Placeholder", "keeps the root non-empty.flac"), FLAC, { title: "Placeholder", artist: "Nobody" });
      const report = await lib.scanLibrary();
      expect(report.removed).toBe(11);
      expect(report.missing).toBe(11);

      const listed = playlists.getPlaylistTracks(playlistId);
      expect(listed.map((t) => t.id)).toEqual(ids);
      expect(listed.map((t) => t.missing)).toEqual([true, true, true, false, false]);
      expect(player.getState(USER).queue.map((q) => q.track.id)).toEqual(ids);
      expect(lib.listTracks().total).toBe(totalBefore - 11 + 1);
      expect(lib.stats(USER).tracks).toBe(totalBefore - 11 + 1);
      expect(lib.artists(USER).some((a) => a.name === "System of a Down")).toBe(false);
      expect(lib.getTrack(ids[0]!)?.missing).toBe(true);
    });

    test("moved back: the same ids, no longer missing", async () => {
      renameSync(join(SOAD_ROOT, ".System of a Down (moved)"), SOAD);
      const report = await lib.scanLibrary();
      expect(report.restored).toBe(11);
      expect(report.missing).toBe(0);
      expect(report.added).toBe(0);
      expect(playlists.getPlaylistTracks(playlistId).map((t) => [t.id, t.missing])).toEqual(ids.map((id) => [id, false]));
    });

    test("an unmounted root is skipped whole, not flagged missing", async () => {
      renameSync(SOAD_ROOT, `${SOAD_ROOT}.unmounted`);
      const report = await lib.scanLibrary();
      expect(report.skippedRoots).toEqual([resolve(SOAD_ROOT)]);
      expect(report.removed).toBe(0);
      expect(byTitle("Prison Song").missing).toBe(false);
      renameSync(`${SOAD_ROOT}.unmounted`, SOAD_ROOT);
    });

    test("mp3 -> flac upgrade keeps the row (same id, new file)", async () => {
      const old = byTitle("Beta One");
      const mp3 = join(beta, "Test Artist - Album Beta - 01 - Beta One.mp3");
      ffmpeg("-i", mp3, "-map", "0", "-c:a", "flac", "-c:v", "copy", "-map_metadata", "0", mp3.replace(/\.mp3$/, ".flac"));
      rmSync(mp3);
      const report = await lib.scanLibrary();
      expect(report).toMatchObject({ relinked: 1, added: 0, removed: 0 });
      const now = lib.getTrack(old.id)!;
      expect(now).toMatchObject({ mime: "audio/flac", missing: false, trackNumber: 1 });
      expect(now.fileName.endsWith(".flac")).toBe(true);
    });

    test("an upgrade that straddles two scans is re-linked from the missing row", async () => {
      const old = byTitle("Song [Explicit]");
      const mp3 = join(beta, "Test Artist - Album Beta - 02 - Song [Explicit].mp3");
      const staged = join(root, "staged.flac");
      ffmpeg("-i", mp3, "-map", "0:a", "-c:a", "flac", "-map_metadata", "0", staged);
      rmSync(mp3);
      expect((await lib.scanLibrary()).removed).toBe(1);
      renameSync(staged, mp3.replace(/\.mp3$/, ".flac"));
      expect((await lib.scanLibrary()).relinked).toBe(1);
      expect(lib.getTrack(old.id)).toMatchObject({ missing: false, mime: "audio/flac" });
    });

    test("a Lidarr rename keeps the row", async () => {
      const old = byTitle("Deer Dance");
      renameSync(join(SOAD, "03 - Deer Dance.flac"), join(SOAD, "System of a Down - Toxicity - 03 - Deer Dance.flac"));
      expect((await lib.scanLibrary()).relinked).toBe(1);
      expect(lib.getTrack(old.id)?.fileName).toBe("System of a Down - Toxicity - 03 - Deer Dance.flac");
      expect(playlists.getPlaylistTracks(playlistId).map((t) => t.id)).toEqual(ids);
    });

    test("a re-download revives a missing YouTube track under the same id", async () => {
      const first = join(MUSIC, "Rick Astley - Never Gonna Give You Up [dQw4w9WgXcQ].m4a");
      tone(first, M4A, { title: "Never Gonna Give You Up", artist: "Rick Astley" });
      const input = {
        videoId: "dQw4w9WgXcQ",
        title: "Never Gonna Give You Up",
        rawTitle: "Rick Astley - Never Gonna Give You Up (Official Video)",
        artist: "Rick Astley",
        album: null,
        durationMs: 2000,
        filePath: first,
        fileName: "x.m4a",
        fileSize: statSync(first).size,
        mime: "audio/mp4",
        thumbnailUrl: null,
        coverPath: null,
        channel: "Rick Astley",
      };
      const track = lib.upsertTrack(input);
      rmSync(first);
      // gone even before a scan flags it (MUSIC_DIR may now be empty, and empty roots are skipped)
      expect(lib.getTrackByVideoId("dQw4w9WgXcQ")).toBeNull();
      await lib.scanLibrary();
      expect(lib.getTrack(track.id)?.missing).toBe(true);
      expect(lib.getTrackByVideoId("dQw4w9WgXcQ")).toBeNull(); // so the downloader fetches it again
      const second = first.replace(".m4a", " (2).m4a");
      tone(second, M4A, { title: "Never Gonna Give You Up", artist: "Rick Astley" });
      const again = lib.upsertTrack({ ...input, filePath: second, fileSize: statSync(second).size });
      expect(again.id).toBe(track.id);
      expect(again).toMatchObject({ missing: false, filePath: second, title: "Never Gonna Give You Up" });
    });
  });

  describe("changes on disk", () => {
    test("a download the scan saw first still gets the downloader's metadata", async () => {
      const file = join(MUSIC, "Daft Punk - Get Lucky [5NV6Rdv1a3I].m4a");
      tone(file, M4A, { title: "Daft Punk - Get Lucky (Official Audio)", artist: "Daft Punk", comment: "https://www.youtube.com/watch?v=5NV6Rdv1a3I" });
      await lib.scanLibrary();
      const scanned = lib.getTrackByVideoId("5NV6Rdv1a3I")!;
      expect(scanned.source).toBe("local");
      const track = lib.upsertTrack({
        videoId: "5NV6Rdv1a3I",
        title: "Get Lucky",
        rawTitle: "Daft Punk - Get Lucky (Official Audio)",
        artist: "Daft Punk",
        album: "Random Access Memories",
        durationMs: 2000,
        filePath: file,
        fileName: "Daft Punk - Get Lucky [5NV6Rdv1a3I].m4a",
        fileSize: statSync(file).size,
        mime: "audio/mp4",
        thumbnailUrl: null,
        coverPath: null,
        channel: "Daft Punk - Topic",
      });
      expect(track).toMatchObject({ id: scanned.id, title: "Get Lucky", album: "Random Access Memories", source: "youtube" });
    });

    test("a retagged file is re-read (size or mtime changed)", async () => {
      const file = join(SOAD, "02 - Know.flac");
      const id = byTitle("Know").id;
      const tmp = join(root, "retag.flac");
      ffmpeg("-i", file, "-map", "0", "-c", "copy", "-map_metadata", "0", "-metadata", "title=Know (retagged)", tmp);
      renameSync(tmp, file);
      const report = await lib.scanLibrary();
      expect(report.updated).toBe(1);
      expect(lib.getTrack(id)?.title).toBe("Know (retagged)");
    });

    test("a scan requested mid-scan is queued once, not dropped", async () => {
      const first = lib.scanLibrary();
      // the running scan has already walked the folders: this file is only seen by the re-run
      tone(join(SOAD, "04 - Late Import.flac"), FLAC, { ...soad("Toxicity", "4/14", "1/1"), title: "Late Import" });
      const second = lib.scanLibrary();
      const third = lib.scanLibrary();
      expect(third).toBe(second);
      expect(lib.currentScanState()).toMatchObject({ scanning: true, queued: true });
      expect((await first).added).toBe(0);
      expect((await second).added).toBe(1);
      expect(lib.currentScanState()).toMatchObject({ scanning: false, queued: false });
      expect(byTitle("Late Import").trackNumber).toBe(4);
    });
  });

  describe("queries", () => {
    test("getTracksByIds handles more ids than SQLite allows parameters", () => {
      const existing = all().map((t) => t.id);
      const ids = Array.from({ length: 2500 }, (_, i) => existing[i % existing.length]! + (i % 3 === 0 ? 100_000 : 0));
      const found = lib.getTracksByIds(ids);
      expect(found.map((t) => t.id)).toEqual(ids.filter((id) => id < 100_000));
    });

    test("bad paging values fall back instead of reaching SQLite", () => {
      expect(lib.listTracks({ limit: Number.NaN }).tracks.length).toBe(lib.listTracks().total);
      expect(lib.listTracks({ limit: 1.5 }).tracks.length).toBe(1);
      expect(lib.listTracks({ limit: 3, offset: 2.5 }).tracks[0]?.id).toBe(lib.listTracks({ limit: 3, offset: 2 }).tracks[0]?.id);
      expect(() => lib.recentlyPlayed(USER, 2.5)).not.toThrow();
    });

    test("read-only tracks cannot be deleted, and their file stays", () => {
      const track = byTitle("Opus First");
      expect(lib.deleteTrack(track.id, true)).toBe("read_only");
      expect(existsSync(track.filePath)).toBe(true);
      expect(lib.getTrack(track.id)).not.toBeNull();
    });

    test("deleting a MUSIC_DIR track keeps a cover other tracks share", () => {
      const shared = byTitle("Prison Song").coverPath!;
      db.query("UPDATE tracks SET cover_path = ? WHERE title = 'Song Two'").run(shared);
      expect(lib.deleteTrack(byTitle("Song Two").id, true)).toBe("deleted");
      expect(existsSync(shared)).toBe(true);
    });
  });

  describe("the HTTP surface", () => {
    beforeAll(() => ensureAuthTables());
    const call = async (method: string, path: string) => {
      const url = new URL(`http://localhost${path}`);
      const res = await handleApi(new Request(url, { method }), url);
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };

    test("non-numeric or fractional paging never 500s", async () => {
      for (const path of ["/api/tracks?limit=abc", "/api/tracks?limit=1.5", "/api/tracks?offset=2.5", "/api/recent?limit=2.5"]) {
        expect((await call("GET", path)).status).toBe(200);
      }
      expect((await call("GET", "/api/tracks?limit=1.5")).body.tracks.length).toBe(1);
      expect((await call("GET", "/api/tracks/abc")).status).toBe(404);
    });

    test("sort=album and the Track fields", async () => {
      const { body } = await call("GET", "/api/tracks?sort=album&q=Toxicity");
      expect(body.tracks.map((t: { trackNumber: number }) => t.trackNumber)).toEqual([1, 3, 4, 10]);
      expect(body.tracks[0]).toMatchObject({ discNumber: 1, readOnly: true, missing: false });
    });

    test("DELETE of a read-only track is 409 read_only", async () => {
      const { status, body } = await call("DELETE", `/api/tracks/${byTitle("Forest").id}?files=true`);
      expect(status).toBe(409);
      expect(body.error.code).toBe("read_only");
    });

    test("?async=1 answers 202 at once", async () => {
      const { status, body } = await call("POST", "/api/library/scan?async=1");
      expect(status).toBe(202);
      expect(body.scan.scanning).toBe(true);
      await lib.scanLibrary(); // let it (and its queued re-run) finish
    });
  });

  describe("schema", () => {
    test("an existing database gains the new columns and keeps its rows (twice, idempotently)", async () => {
      const dataDir = join(root, "old-data");
      mkdirSync(dataDir, { recursive: true });
      const old = new Database(join(dataDir, "mousa.db"));
      old.exec(`CREATE TABLE tracks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT, title TEXT NOT NULL, raw_title TEXT,
        artist TEXT NOT NULL DEFAULT '', album TEXT, duration_ms INTEGER NOT NULL DEFAULT 0,
        file_path TEXT NOT NULL UNIQUE, file_name TEXT NOT NULL, file_size INTEGER NOT NULL DEFAULT 0,
        mime TEXT NOT NULL DEFAULT 'audio/mp4', thumbnail_url TEXT, cover_path TEXT, channel TEXT,
        source TEXT NOT NULL DEFAULT 'youtube', added_at INTEGER NOT NULL,
        play_count INTEGER NOT NULL DEFAULT 0, last_played_at INTEGER)`);
      old.exec("INSERT INTO tracks (title, file_path, file_name, added_at) VALUES ('Kept', '/x/kept.m4a', 'kept.m4a', 1)");
      old.close();
      for (let run = 0; run < 2; run++) {
        const proc = Bun.spawnSync([process.execPath, "-e", `await import(${JSON.stringify(resolve(import.meta.dir, "../src/db.ts"))})`], {
          env: { ...process.env, MOUSA_DATA_DIR: dataDir, MOUSA_MUSIC_DIR: join(root, "old-music") },
          stderr: "pipe",
        });
        expect(proc.exitCode).toBe(0);
      }
      const migrated = new Database(join(dataDir, "mousa.db"));
      const columns = (migrated.query("PRAGMA table_info(tracks)").all() as { name: string }[]).map((c) => c.name);
      expect(columns).toEqual(expect.arrayContaining(["album_artist", "track_number", "disc_number", "file_mtime", "missing"]));
      expect(migrated.query("SELECT title, missing FROM tracks").all()).toEqual([{ title: "Kept", missing: 0 }]);
      migrated.close();
    });
  });
}

// ---------------------------------------------------------------- entry

// last, so the helpers above are initialised before the scenarios run
if (!CHILD) {
  test.skipIf(!HAVE_FFMPEG)("library scan scenarios (isolated process)", async () => {
    const base = process.env.MOUSA_DATA_DIR ?? tmpdir();
    mkdirSync(base, { recursive: true });
    const root = mkdtempSync(join(base, "library-test-"));
    try {
      const proc = Bun.spawn([process.execPath, "test", import.meta.path], {
        env: {
          ...process.env,
          MOUSA_LIBRARY_TEST_ROOT: root,
          MOUSA_DATA_DIR: join(root, "data"),
          MOUSA_MUSIC_DIR: join(root, "music"),
          MOUSA_LIBRARY_DIRS: `${join(root, "lidarr")},${join(root, "soad")}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      if (code !== 0) console.error(out + err);
      expect(code).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
} else {
  await scenarios(CHILD);
}
