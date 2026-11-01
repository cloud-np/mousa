/**
 * Download queue, playlist targets, account linking, and the token / origin gates.
 *
 * Runs against a throwaway data dir and a fake yt-dlp (a shell script that writes a few
 * bytes where yt-dlp would put the audio), so nothing touches a real library or the
 * network.
 *
 *   MOUSA_DATA_DIR=… MOUSA_MUSIC_DIR=… bun test server/test
 *
 * Server modules read their configuration at import time, and `bun test` shares one module
 * registry between test files. If another file already loaded them with a different
 * config, this file re-runs itself in a fresh `bun test` process instead — otherwise the
 * downloads below would go to whatever yt-dlp the first file configured.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SERVER_TOKEN = "dltest-server-token";
const PORT = 18823;

// another test file may have pointed MOUSA_DATA_DIR at a folder nothing created yet
const base = process.env.MOUSA_DATA_DIR ?? tmpdir();
mkdirSync(base, { recursive: true });
const root = mkdtempSync(join(base, "mousa-dltest-"));
const dataDir = join(root, "data");
const musicDir = join(root, "music");
const fakeYtdlp = join(root, "bin", "yt-dlp");
/** While this file exists the fake yt-dlp waits, so a test can act on a running job. */
const holdFile = join(root, "hold");

mkdirSync(join(root, "bin"), { recursive: true });
writeFileSync(
  fakeYtdlp,
  `#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "2099.01.01-fake"; exit 0; fi
PATHS=""; URL=""
while [ $# -gt 0 ]; do
  case "$1" in --paths) PATHS="$2"; shift 2;; *) URL="$1"; shift;; esac
done
ID="\${URL##*v=}"
echo "PROG|10|100|NA|1.0MiB/s|00:01"
for _ in $(seq 1 600); do [ -e "${holdFile}" ] || break; sleep 0.05; done
case "$ID" in fail*) echo "ERROR: [youtube] $ID: fake failure" >&2; exit 1;; esac
printf 'not really audio' > "$PATHS/$ID.m4a"
printf '{"id":"%s","title":"Fake %s","track":"Fake %s","artist":"Fake Artist","channel":"Fake Artist - Topic","duration":1}' "$ID" "$ID" "$ID" > "$PATHS/$ID.info.json"
echo "[ExtractAudio] Destination: $PATHS/$ID.m4a"
`,
);
chmodSync(fakeYtdlp, 0o755);

const isChild = process.env.MOUSA_DLTEST_CHILD === "1";
const testEnv = {
  MOUSA_DATA_DIR: dataDir,
  MOUSA_MUSIC_DIR: musicDir,
  MOUSA_YTDLP: fakeYtdlp,
  MOUSA_TOKEN: SERVER_TOKEN,
  MOUSA_PORT: String(PORT),
  MOUSA_DOWNLOADS: "2",
};
// test files share one process, and the server modules read their config once, on first
// import: configured here, the server token and fake yt-dlp would reach every file loaded
// after this one (whose requests then get a 401). The suite always runs in a process of its own.
if (!isChild) {
  test("download suite (in a fresh process with its own config)", async () => {
    const proc = Bun.spawn({
      cmd: [process.execPath, "test", import.meta.path],
      env: { ...process.env, MOUSA_DLTEST_CHILD: "1", MOUSA_DATA_DIR: root, MOUSA_MUSIC_DIR: musicDir },
      stdout: "inherit",
      stderr: "inherit",
    });
    const code = await proc.exited;
    rmSync(root, { recursive: true, force: true });
    expect(code).toBe(0);
  }, 180_000);
} else {
  Object.assign(process.env, testEnv);
  const config = await import("../src/config.ts");
  if (config.YTDLP !== fakeYtdlp || config.DATA_DIR !== dataDir || config.TOKEN !== SERVER_TOKEN) {
    throw new Error("server modules were loaded before the test could configure them");
  }
  await suite();
}

async function suite(): Promise<void> {
  const { db } = await import("../src/db.ts");
  const authModule = await import("../src/auth.ts");
  await authModule.ensureAuthTables();
  const downloads = await import("../src/downloads.ts");
  const playlists = await import("../src/playlists.ts");
  const library = await import("../src/library.ts");
  const { handleApi } = await import("../src/api.ts");

  const BASE = `http://localhost:${PORT}`;
  let seq = 0;

  /** An 11-character video id that is unique within this run. */
  const vid = (prefix = "v") => `${prefix}${String(++seq).padStart(11 - prefix.length, "0")}`;

  /** A library track backed by a file in the temp music dir. */
  function libraryTrack(videoId = vid("t")): number {
    const filePath = join(musicDir, `${videoId}.m4a`);
    writeFileSync(filePath, "x");
    return library.upsertTrack({
      videoId,
      title: `Track ${videoId}`,
      rawTitle: `Track ${videoId}`,
      artist: "Test",
      album: null,
      durationMs: 1000,
      filePath,
      fileName: `${videoId}.m4a`,
      fileSize: 1,
      mime: "audio/mp4",
      thumbnailUrl: null,
      coverPath: null,
      channel: null,
      source: "youtube",
    }).id;
  }

  function order(playlistId: number): number[] {
    return playlists.getPlaylistTracks(playlistId).map((t) => t.id);
  }

  async function call(
    method: string,
    path: string,
    options: { body?: unknown; token?: string | null; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    const token = options.token === undefined ? SERVER_TOKEN : options.token;
    if (token) headers.Authorization = `Bearer ${token}`;
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const req = new Request(`${BASE}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const res = await handleApi(req, new URL(req.url));
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  function job(id: number) {
    return db.query("SELECT * FROM downloads WHERE id = ?").get(id) as { status: string; error: string | null; track_id: number | null };
  }

  async function waitFor<T>(what: string, probe: () => T | null | undefined | false, timeoutMs = 15_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = probe();
      if (value) return value;
      await Bun.sleep(50);
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  const hold = () => writeFileSync(holdFile, "");
  const release = () => rmSync(holdFile, { force: true });

  beforeAll(() => downloads.startDownloader());
  afterAll(() => {
    release();
    downloads.stopDownloader();
    // the data dir stays: later test files in this process may share these modules
  });

  describe("playlist positions", () => {
    test("a skipped duplicate shifts nothing, and position is an index into the current order", () => {
      const [a, b, c, d] = [libraryTrack(), libraryTrack(), libraryTrack(), libraryTrack()];
      const pl = playlists.createPlaylist("pos-user", { name: "positions", trackIds: [a, b, c] as number[] });
      expect(order(pl.id)).toEqual([a, b, c] as number[]);

      // re-adding a track that is already there must not open a hole at 0
      expect(playlists.addTracksToPlaylist("pos-user", pl.id, [a as number], 0)).toEqual({ added: 0, skipped: 1 });
      const positions = db.query("SELECT position FROM playlist_tracks WHERE playlist_id = ? ORDER BY position").all(pl.id);
      expect(positions).toEqual([{ position: 0 }, { position: 1 }, { position: 2 }]);

      expect(playlists.addTracksToPlaylist("pos-user", pl.id, [d as number], 1)).toEqual({ added: 1, skipped: 0 });
      expect(order(pl.id)).toEqual([a, d, b, c] as number[]);
    });

    test("gaps left by older versions do not misplace an insert", () => {
      const ids = [libraryTrack(), libraryTrack(), libraryTrack()];
      const pl = playlists.createPlaylist("pos-user", { name: "gappy", trackIds: ids });
      ids.forEach((id, i) =>
        db.query("UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND track_id = ?").run(i * 10 + 5, pl.id, id),
      );
      const extra = libraryTrack();
      playlists.addTracksToPlaylist("pos-user", pl.id, [extra], 1);
      expect(order(pl.id)).toEqual([ids[0], extra, ids[1], ids[2]] as number[]);
    });

    test("duplicates within one call, unknown ids and out-of-range positions", () => {
      const [a, b] = [libraryTrack(), libraryTrack()];
      const pl = playlists.createPlaylist("pos-user", { name: "edges", trackIds: [a] });
      expect(playlists.addTracksToPlaylist("pos-user", pl.id, [b, b, 999_999], 50)).toEqual({ added: 1, skipped: 2 });
      expect(order(pl.id)).toEqual([a, b]);
      const c = libraryTrack();
      playlists.addTracksToPlaylist("pos-user", pl.id, [c], -3);
      expect(order(pl.id)).toEqual([c, a, b]);
      // someone else's playlist is not touched
      expect(playlists.addTracksToPlaylist("intruder", pl.id, [libraryTrack()])).toEqual({ added: 0, skipped: 0 });
    });
  });

  describe("download queue", () => {
    test("two playlists that share a queued song both receive it", async () => {
      const first = playlists.createPlaylist("dl-a", { name: "first import" });
      const second = playlists.createPlaylist("dl-b", { name: "second import" });
      const existing = libraryTrack();
      playlists.addTracksToPlaylist("dl-b", second.id, [existing]);
      const videoId = vid("s");

      hold();
      const [jobA] = downloads.enqueueDownloads([{ videoId, playlistId: first.id, position: 0, userId: "dl-a" }]);
      await waitFor("job to start", () => job(jobA!.id).status === "running");
      // queued again (while running) for a second playlist, at the front
      const [jobB] = downloads.enqueueDownloads([{ videoId, playlistId: second.id, position: 0, userId: "dl-b" }]);
      expect(jobB!.id).toBe(jobA!.id);
      release();

      const done = await waitFor("job to finish", () => (job(jobA!.id).status === "done" ? job(jobA!.id) : null));
      expect(order(first.id)).toEqual([done.track_id as number]);
      expect(order(second.id)).toEqual([done.track_id as number, existing]);
    });

    test("the songs a playing playlist waits for go ahead of older jobs", async () => {
      const playing = playlists.createPlaylist("dl-play", { name: "playing" });
      const other = playlists.createPlaylist("dl-play", { name: "other" });
      // an import into the playing playlist: its matched tracks are queued with no target
      db.query(
        `INSERT INTO import_jobs (user_id, playlist_id, name, source, via, source_key, status, batch_size, created_at, updated_at)
         VALUES ('dl-play', ?, 'import', 'pasted', 'pasted', 'dl-play', 'done', 5, 0, 0)`,
      ).run(playing.id);
      const importId = (db.query("SELECT last_insert_rowid() AS id").get() as { id: number }).id;
      const imported = vid("p");
      db.query("INSERT INTO import_job_tracks (job_id, position, title, status, video_id) VALUES (?, 0, 'imported', 'matched', ?)").run(
        importId,
        imported,
      );

      hold();
      const busy = downloads.enqueueDownloads([{ videoId: vid("b") }, { videoId: vid("b") }]);
      await waitFor("both workers to be busy", () => busy.every((b) => job(b.id).status === "running"));
      const older = downloads.enqueueDownloads([
        { videoId: vid("o"), playlistId: other.id, userId: "dl-play" },
        { videoId: vid("o"), playlistId: other.id, userId: "dl-play" },
      ]);
      const wanted = downloads.enqueueDownloads([{ videoId: vid("p"), playlistId: playing.id, userId: "dl-play" }, { videoId: imported }]);
      db.query("INSERT INTO player_states (user_id, is_playing, context, session_id, updated_at) VALUES ('dl-play', 1, ?, 's', 0)").run(
        `playlist:${playing.id}`,
      );
      try {
        release();
        const all = [...older, ...wanted];
        await waitFor("the queue to drain", () => all.every((j) => job(j.id).status === "done"));
        const started = (jobs: typeof all) =>
          jobs.map((j) => (db.query("SELECT started_at FROM downloads WHERE id = ?").get(j.id) as { started_at: number }).started_at);
        expect(Math.max(...started(wanted))).toBeLessThanOrEqual(Math.min(...started(older)));
      } finally {
        db.query("DELETE FROM player_states WHERE user_id = 'dl-play'").run();
      }
    });

    test("POST /api/downloads honours playlistId, for library tracks and new downloads", async () => {
      // the server token is the shared local bucket
      const created = await call("POST", "/api/playlists", { body: { name: "via api" } });
      expect(created.status).toBe(201);
      const playlistId = created.body.id as number;

      const have = libraryTrack();
      const haveVideo = library.getTrack(have)!.videoId as string;
      const linked = await call("POST", "/api/downloads", { body: { videoIds: [haveVideo], playlistId } });
      expect(linked.status).toBe(200);
      expect(linked.body.jobs).toEqual([]);
      expect(order(playlistId)).toEqual([have]);

      const fresh = vid("n");
      const queued = await call("POST", "/api/downloads", { body: { videoIds: [{ videoId: fresh, title: "New" }], playlistId } });
      expect(queued.status).toBe(200);
      const id = queued.body.jobs[0].id as number;
      const done = await waitFor("api job to finish", () => (job(id).status === "done" ? job(id) : null));
      expect(order(playlistId)).toEqual([have, done.track_id as number]);

      // a playlist the caller does not own is refused instead of silently ignored
      const foreign = playlists.createPlaylist("someone-else", { name: "not yours" });
      const refused = await call("POST", "/api/downloads", { body: { videoIds: [vid("f")], playlistId: foreign.id } });
      expect(refused.status).toBe(404);
    });

    test("garbage video ids and malformed escapes are 400s, not 500s or yt-dlp runs", async () => {
      for (const bad of ["; rm -rf /", "short", "x".repeat(40), 42]) {
        const res = await call("POST", "/api/downloads", { body: { videoIds: [bad] } });
        expect(res.status).toBe(400);
      }
      const objectForm = await call("POST", "/api/downloads", { body: { videoIds: [{ videoId: "../../etc" }] } });
      expect(objectForm.status).toBe(400);
      const escape = await call("GET", "/api/tracks/%E0%A4%A");
      expect(escape.status).toBe(400);
      expect(escape.body.error.code).toBe("invalid_path");
    });

    test("a missing yt-dlp fails the job readably, holds the queue, and the pump survives", async () => {
      const away = `${fakeYtdlp}.away`;
      renameSync(fakeYtdlp, away);
      try {
        // the cached probe still says "available", so the pump will try to spawn it
        const [broken, sibling] = downloads.enqueueDownloads([{ videoId: vid("m") }, { videoId: vid("m") }]);
        const failed = await waitFor("job to fail", () => (job(broken!.id).status === "error" ? job(broken!.id) : null));
        expect(failed.error).toContain("yt-dlp was not found");
        // the first failure is enough to know: the job queued beside it is held, not failed
        expect(job(sibling!.id).status).toBe("queued");

        const health = await call("GET", "/api/health", { token: null });
        expect(health.body.ytdlpAvailable).toBe(false);
        expect(health.body.ytdlpError).toContain("MOUSA_YTDLP");

        const refused = await call("POST", "/api/downloads", { body: { videoIds: [vid("r")] } });
        expect(refused.status).toBe(503);
        expect(refused.body.error.code).toBe("ytdlp_unavailable");

        // anything queued meanwhile (an import, say) waits instead of failing too
        const [held] = downloads.enqueueDownloads([{ videoId: vid("h") }]);
        await Bun.sleep(1500);
        expect(job(held!.id).status).toBe("queued");

        renameSync(away, fakeYtdlp);
        expect((await downloads.checkYtdlp()).available).toBe(true);
        await waitFor("held jobs to finish", () => job(held!.id).status === "done" && job(sibling!.id).status === "done");
      } finally {
        if (existsSync(away)) renameSync(away, fakeYtdlp);
      }
    });

    test("a failing download is recorded as an error", async () => {
      const [bad] = downloads.enqueueDownloads([{ videoId: "failxxxxxxx" }]);
      const failed = await waitFor("job to fail", () => (job(bad!.id).status === "error" ? job(bad!.id) : null));
      expect(failed.error).toContain("fake failure");
    });
  });

  describe("linking a guest to an account", () => {
    function setQueue(userId: string, queue: number[]): void {
      db.query(
        `INSERT INTO player_states (user_id, queue_json, session_id, updated_at) VALUES (?, ?, 's', 0)
         ON CONFLICT(user_id) DO UPDATE SET queue_json = excluded.queue_json`,
      ).run(userId, JSON.stringify(queue));
    }
    const queueOf = (userId: string) =>
      (db.query("SELECT queue_json FROM player_states WHERE user_id = ?").get(userId) as { queue_json: string } | null)?.queue_json;

    test("an in-flight import and the guest's queue follow the guest into the account", async () => {
      const t = libraryTrack();
      const pl = playlists.createPlaylist("guest-1", { name: "guest import" });
      setQueue("guest-1", [t]);
      // the account has opened the app before: a player row with an empty queue
      setQueue("account-1", []);

      hold();
      const [pending] = downloads.enqueueDownloads([{ videoId: vid("g"), playlistId: pl.id, position: 0, userId: "guest-1" }]);
      authModule.transferOwnership("guest-1", "account-1");

      expect(playlists.getPlaylist("account-1", pl.id)).not.toBeNull();
      expect((db.query("SELECT user_id FROM downloads WHERE id = ?").get(pending!.id) as { user_id: string }).user_id).toBe("account-1");
      expect(queueOf("account-1")).toBe(JSON.stringify([t]));
      expect(queueOf("guest-1")).toBeUndefined();

      release();
      const done = await waitFor("linked job to finish", () => (job(pending!.id).status === "done" ? job(pending!.id) : null));
      expect(order(pl.id)).toEqual([done.track_id as number]);
    });

    test("an account that already has a queue keeps it", () => {
      const [a, b] = [libraryTrack(), libraryTrack()];
      setQueue("guest-2", [a]);
      setQueue("account-2", [b]);
      authModule.transferOwnership("guest-2", "account-2");
      expect(queueOf("account-2")).toBe(JSON.stringify([b]));
      expect(queueOf("guest-2")).toBeUndefined();
    });
  });

  describe("server token and device tokens", () => {
    let accountId = "";
    let deviceToken = "";

    beforeAll(async () => {
      // sign-up is closed: accounts are made server-side, as MOUSA_SEED_USERS / seed:user do
      const user = await authModule.createPasswordAccount(
        { email: `dl-${Date.now()}@example.com`, password: "password12345", name: "Device Owner" },
        { operator: true },
      );
      accountId = user.id;
      playlists.createPlaylist(accountId, { name: "account playlist" });
      deviceToken = authModule.createDeviceToken(accountId, "car");
    });

    test("no token, or a wrong one, is refused", async () => {
      expect((await call("GET", "/api/playlists", { token: null })).status).toBe(401);
      expect((await call("GET", "/api/playlists", { token: "nope" })).status).toBe(401);
    });

    test("the server token is the shared local bucket, not the oldest account", async () => {
      const mine = await call("GET", "/api/playlists");
      expect(mine.status).toBe(200);
      expect(mine.body.playlists.map((p: { name: string }) => p.name)).not.toContain("account playlist");

      const me = await call("GET", "/api/me");
      expect(me.body.user).toBeNull();
      expect(me.body.tokenAccess).toBe(true);

      // and so it cannot mint or list that account's device tokens
      expect((await call("POST", "/api/device-tokens", { body: { label: "x" } })).status).toBe(403);
      expect((await call("GET", "/api/device-tokens")).status).toBe(403);
    });

    test("a device token passes the gate, in both forms, as its own account", async () => {
      const header = await call("GET", "/api/playlists", { token: deviceToken });
      expect(header.status).toBe(200);
      expect(header.body.playlists.map((p: { name: string }) => p.name)).toEqual(["account playlist"]);

      const query = await call("GET", `/api/playlists?token=${encodeURIComponent(deviceToken)}`, { token: null });
      expect(query.status).toBe(200);
      expect(query.body.playlists).toHaveLength(1);

      const me = await call("GET", "/api/me", { token: deviceToken });
      expect(me.body.user.id).toBe(accountId);

      const listed = await call("GET", "/api/device-tokens", { token: deviceToken });
      expect(listed.status).toBe(200);
      const handle = listed.body.tokens[0].id as string;
      expect((await call("DELETE", `/api/device-tokens/${handle}`, { token: deviceToken })).status).toBe(200);
      expect((await call("GET", "/api/playlists", { token: deviceToken })).status).toBe(401);
    });
  });

  describe("sign-in origins", () => {
    async function authCall(path: string, headers: Record<string, string>, body: unknown) {
      const res = await authModule.auth.handler(
        new Request(`${BASE}/api/auth/${path}`, {
          method: "POST",
          // a cookie makes better-auth enforce the origin check, as it does in a browser
          headers: { "Content-Type": "application/json", Cookie: "theme=dark", ...headers },
          body: JSON.stringify(body),
        }),
      );
      return { status: res.status, cookies: res.headers.getSetCookie(), body: (await res.json()) as any };
    }
    const email = `origin-${Date.now()}@example.com`;
    const credentials = { email, password: "password12345" };

    beforeAll(async () => {
      await authModule.createPasswordAccount({ ...credentials, name: "Origin Test" }, { operator: true });
    });

    test("a MagicDNS name over plain http signs in, with a cookie that is not Secure", async () => {
      const res = await authCall("sign-in/email", { Host: "cloudserver:18823", Origin: "http://cloudserver:18823" }, credentials);
      expect(res.status).toBe(200);
      const session = res.cookies.find((c) => c.startsWith("better-auth.session_token="));
      expect(session).toBeDefined();
      expect(session).not.toMatch(/;\s*Secure/i);
    });

    test("sign-up is closed, from a trusted origin too", async () => {
      const res = await authCall(
        "sign-up/email",
        { Host: "cloudserver:18823", Origin: "http://cloudserver:18823" },
        { email: `signup-${Date.now()}@example.com`, password: "password12345", name: "Nobody" },
      );
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("EMAIL_PASSWORD_SIGN_UP_DISABLED");
      expect(res.cookies.some((c) => c.startsWith("better-auth.session_token="))).toBe(false);
    });

    test("tailscale serve (https -> http://127.0.0.1) signs in, with a Secure cookie", async () => {
      const host = "cloudserver.amberjack-teeth.ts.net";
      for (const forwardedFor of [host, "127.0.0.1:18823"]) {
        const res = await authCall(
          "sign-in/email",
          { Host: forwardedFor, "X-Forwarded-Host": host, "X-Forwarded-Proto": "https", Origin: `https://${host}` },
          credentials,
        );
        expect(res.status).toBe(200);
        expect(res.cookies.find((c) => c.startsWith("better-auth.session_token="))).toMatch(/;\s*Secure/i);
      }
    });

    test("tailnet IPs and *.ts.net names over http are trusted when same-origin", async () => {
      for (const origin of ["http://100.101.102.103:18823", "http://cloudserver.tailnet.ts.net:18823"]) {
        const res = await authCall("sign-in/email", { Host: new URL(origin).host, Origin: origin }, credentials);
        expect(res.status).toBe(200);
      }
    });

    test("a public domain (DNS rebinding) or another site is refused, naming MOUSA_EXTRA_ORIGINS", async () => {
      const rebound = await authCall(
        "sign-in/email",
        { Host: "evil.example.com:18823", Origin: "http://evil.example.com:18823" },
        credentials,
      );
      expect(rebound.status).toBe(403);
      expect(rebound.body.message).toContain("MOUSA_EXTRA_ORIGINS");

      const crossSite = await authCall("sign-in/email", { Host: "cloudserver:18823", Origin: "http://otherbox:18823" }, credentials);
      expect(crossSite.status).toBe(403);
    });
  });
}
