# mousa

A self-hosted, Spotify-style music player for a small group. It searches **YouTube Music**,
downloads the audio with **yt-dlp**, plays your existing **Lidarr** library next to it, and
serves everything to a web app that installs on a phone like a native one. Playlists can be
copied straight from Spotify links — mousa finds the same music on YouTube and downloads it.

```
┌─────────────────────────┐  SSE /api/player/events  ┌──────────────────┐
│  Web app                │ ◀──────────────────────▶ │                  │──▶ yt-dlp ──▶ downloads folder
│  (browser or installed  │  PUT /api/player/*       │   mousa server   │──▶ YouTube Music search API
│   PWA)                  │                          │  (Bun + sqlite)  │
└─────────────────────────┘                          │  owns the queue  │◀── Lidarr library (read-only)
  └─ lock screen / Bluetooth / steering wheel        └──────────────────┘
     through the Media Session
```

The server owns playback state, so pausing on your phone pauses the laptop tab signed in to
the same account — a poor man's Spotify Connect. Exactly one device plays the audio (the
*active device*); the others are remote controls showing "Playing on <device>", and **Listen
here** or the device picker moves playback between them. No client keeps its own queue.

The web app is the main client. For the car there is an Android app in `android/`: it
makes mousa an [Android Auto](#android-app-android-auto) media app — the library on the
car screen, voice search, steering-wheel controls — and is one more device of the account
(see [Install on your phone / in the car](#install-on-your-phone--in-the-car)).

## Features

| Requested | How it works |
| --- | --- |
| Music controls | Play/pause, next/previous, seek. One device plays, the others are remote controls (Listen here / device picker moves it). Every transport action is a server call, so all clients agree — except with the server out of reach, when the device drives playback itself and hands it back on reconnect (see [Offline](#offline-downloads-on-each-device)). |
| Volume adjustment | App-level volume lives in the shared player state; every client applies it and changing it on one moves the others. |
| Playlist creation | Create, rename, delete, add/remove tracks, drag to reorder. A search field on each playlist narrows it to the songs whose title, artist or album has every word typed (case and accents ignored); a row still plays the whole playlist from that song. |
| Random play | Shuffle deals a fresh random order each time it is turned on (and for every new list), starting on a random song; the order is stored, so going back doesn't re-shuffle. |
| Queue | Server-side ordered queue, shown in the queue drawer (the player bar's queue button or <kbd>q</kbd>; on a phone, from Now Playing): what plays now, **Next in queue** (the songs you queued), **Next from** the playlist or album playing, and what has played. As in Spotify, "Add to queue" and "Play next" (a song or a whole playlist) play right after the current song, ahead of the rest of the list — shuffle, autoplay, sorting and starting another list keep them there — and then the list goes on where it was. Drag an upcoming song to another place (into the queued songs or out of them), remove, jump to one, **Clear queue** (everything but the song that plays, which plays on), and a field that finds songs in the library to add. |
| Context menus | Right-click a song — a row, a card, an entry in the queue, the player bar's song — a playlist or a search result for Spotify's options: play next, add to queue, add to playlist (with a "Find a playlist" field and "New playlist"), remove from the playlist or the queue, play the artist, download to this device (or cancel / remove the download), delete; for a playlist play, shuffle, play next, add to queue, download all (or stop / remove downloads), rename, delete. The ⋯ buttons open the same menu, and on a phone a long press or ⋯ opens it as a sheet. Shift + right-click (and any text field or link) keeps the browser's own menu. |
| Copy a Spotify list | Paste a playlist/album/track link → fuzzy match each track on YouTube → download. Also accepts Exportify CSV/JSON. Whole playlists (thousands of tracks) and Liked Songs import as a background job, 100 tracks at a time — see [Whole playlists](#whole-playlists). |
| Search (YouTube Music) | Real YouTube Music search via its InnerTube API (≈0.6 s), songs + videos, with a yt-dlp fallback. Typeahead suggestions come from YouTube Music's own suggestion endpoint. A result can be **played before downloading it** (the server fetches its audio into a short-lived cache, a few seconds the first time; it is not added to the library or the queue, and the player pauses for it), downloaded, or **added to a playlist** straight away (it is downloaded, and goes into the playlist once it is in the library). |
| Home | The page the app opens on, in three parts. **Yours**: *Jump back in* tiles of your recent plays, the Rewind card, *Recently added* (only songs you added yourself), your top artists, playlists and forgotten favourites. **Made for you**: shelves for your top genres (*Metal for you*), radios from what you played, and the popular playlists that fit your taste. **For everyone**: the charts and YouTube Music's own feed — the same for everybody, and last, so a metal listener does not open the app on the pop charts. Each part redraws only when it changes, so a new song does not reload the page. |
| Taste | Your genres come from what you play: each artist's genres are looked up once on MusicBrainz (in the background, one artist a second; `MOUSA_GENRE_LOOKUP=0` turns it off) and kept on the server. They order Home and Discover; until they are known, nothing is reordered. |
| Rewind | A Spotify Wrapped-style page of your own listening over the last 4 weeks, 6 months, this year or all time: minutes listened, plays, songs, artists, your top artists and songs with their play counts, top genres, when in the day and week you listen, your biggest day, longest streak and first song. Only you can see it (sharing with friends comes later). |
| Recently played | Per-account play history, newest first, shown on Home. Replaying a track moves it to the front instead of adding a duplicate. Play counts are per account too. |
| Discover | A Spotify-style page of shelves that scroll sideways: *Jump back in*, *Your top artists*, *Your playlists*, *Forgotten favourites* and a daily *Rediscover* from your own library (works offline), plus *Because you listened to …* radios, YouTube Music's home feed, new releases, charts and moods & genres. YouTube picks download (or download and play) with one tap; an album or playlist downloads whole, into a new playlist if you like. If YouTube Music is unreachable its shelves just stay away. *Popular playlists* (Spotify editorial playlists and YouTube Music's own) load apart from the rest: open one to see its songs, listen to a clip, and *Import to library* (the usual import job, keeping the source's cover). Playlists with no picture get a generated cover, and your own can take any image (*Change cover*). |
| Lidarr library | Lidarr's root folder is scanned **read-only** alongside mousa's own downloads; a Lidarr webhook triggers a rescan after every import, upgrade or rename. |
| Accounts | One email + password account per person (Google optional), made by the owner — sign-up is closed, emails are allowlisted — plus an optional server-wide token and revocable device tokens. Each account sees only the songs it added (downloaded, imported or put in a playlist) plus the Lidarr library; a song another account already has is added instantly, never downloaded twice. |
| Theme | A Theme page (sidebar, or Your Library on a phone) changes the whole colour scheme — nine presets, dark and light, or every colour by hand (pick a background, a text colour and an accent and the shades between follow) — and adds background images, faded into the colours (strength, blur, and a fade towards the bottom, at the edges, or even). Stored per account, so it follows you to every device; up to 12 images per account, scaled down in the browser before upload. |
| Phone and car | Installable PWA over HTTPS with a Spotify-style phone layout: swipe across the song (mini player or the Now Playing cover) to change track, and back closes Now Playing (it is `#now-playing` in the URL), the queue or a dialog instead of leaving the app; while music plays on the phone, back at the root goes to Home and stays there rather than closing the app (which would stop the music). The Media Session API feeds the lock screen, the notification and Bluetooth/steering-wheel buttons. |
| Offline | Nothing is downloaded to a device unless you ask: *Download all* on a playlist's page downloads every song in it, and *Download* in a song's menu (right-click, or long press on a phone) downloads just that one. Each song is stored once, so a song downloaded from one playlist is downloaded in all of them. Downloads stay until you remove them. Downloaded songs play from the device; with the server unreachable the app still opens and plays them, skipping the rest. While a song plays, the next one is fetched ahead into memory (not saved), so the change of song needs no network — with the phone locked too. |

## Requirements

Two ways to run it:

- **Docker** — how it runs on the homeserver. The image brings Bun, ffmpeg/ffprobe and
  yt-dlp, so the host needs only Docker with Compose. See
  [Deploying on the homeserver](#deploying-on-the-homeserver).
- **Directly with Bun** — for development:
  - [Bun](https://bun.sh) ≥ 1.2
  - the npm dependencies, installed with `bun install`. This is **required**, not a dev
    convenience: the server and the web bundle import `better-auth` and `@cloud-np/auth` at
    runtime. `@cloud-np/auth` comes from GitHub Packages (`.npmrc`), which needs a token with
    `read:packages` in `~/.npmrc` (`//npm.pkg.github.com/:_authToken=…`). Without
    `node_modules` the web client cannot be bundled and `/app.js` answers 500 — the server
    itself may still boot (Bun auto-installs packages for code it runs), which hides the
    problem until a browser loads the page.
  - `yt-dlp` (searching and downloading). For YouTube it also wants a JavaScript runtime;
    by default it looks for `deno` (the Docker image points it at Bun instead).
  - `ffmpeg` (audio conversion; its `ffprobe` reads metadata)

```bash
# Arch
sudo pacman -S bun yt-dlp ffmpeg deno
```

## Quick start (development)

```bash
bun install                     # required: installs better-auth + @cloud-np/auth (see Requirements)
bun run start                   # seeds a demo account, then serves on 0.0.0.0:8787
bun run start:car               # the same, plus the Android Automotive emulator and the Android app

# then open http://localhost:8787
# from another device on your LAN: http://<your-ip>:8787
```

`bun run start` is the one to use for testing: it seeds **test@mouza.local / 1234** (with a
playlist of real tracks) before booting, prints the credentials, and then runs the server in
the foreground. The seed is idempotent, so re-running it never duplicates anything. The app
opens on a sign-in page (sign-in is required by default — see [Small auth](#small-auth));
sign in with those credentials, or run with `MOUSA_REQUIRE_LOGIN=0` for the old guest mode.
Accounts listed in `MOUSA_SEED_USERS` in your `.env` are created at boot as well
([Seeding accounts](#seeding-accounts)).

`bun run start` also **deletes and recreates the database on every run**, so schema changes
apply without migrations. That means local data is throwaway — never use it for a real
instance (the Docker image runs the server directly and keeps its database). Use
`bun run start:server` for the server alone with no seeding and no reset, or `bun run dev`
to watch for changes.

If a server is already listening on the port, `start` says so and exits rather than failing
to bind with an opaque error.

The server prints the addresses it is reachable on at startup. Downloads land in
`~/Music/mousa/`; the SQLite database and cached cover art live in `~/.local/share/mousa/`.

### Try it

1. **Search** → type a song → ▶ to listen first, *Download* (or **+** to download it into a playlist). Progress shows in **Downloads**.
2. **Import** → paste `https://open.spotify.com/playlist/…` → *Find matches* →
   review the proposed YouTube matches → *Import*.
3. Press <kbd>space</kbd> to play. <kbd>/</kbd> jumps to search, <kbd>←</kbd>/<kbd>→</kbd>
   skip, <kbd>↑</kbd>/<kbd>↓</kbd> change volume, <kbd>s</kbd> shuffle, <kbd>r</kbd> repeat,
   <kbd>q</kbd> queue.

## Deploying on the homeserver

mousa runs on `cloudserver` as one container next to the media stack, and the group reaches
it at **https://music.cloud-np.eu**. nginx-proxy-manager (NPM) terminates TLS with the
`*.cloud-np.eu` wildcard certificate and forwards to the container; the DNS name points at
cloudserver's Tailscale IP (`100.81.215.90`), so only devices on the tailnet can reach it.
(`tailscale serve` is not needed.)

```
phone / laptop (Tailscale) ──https──▶ nginx-proxy-manager :443 ──proxy-hosts──▶ mousa:8787
Lidarr ──servarrnetwork──▶ http://mousa:8787/api/library/scan?async=1  (webhook)
```

The server cannot clone the private repository (it has no GitHub credentials), so code is
shipped from a laptop with [`deploy/push.sh`](deploy/push.sh). The server-side commands below
run on cloudserver as `cloud-np` (uid/gid 1000, the user the container runs as).

### 1. Prepare the server (first time only)

```bash
# on cloudserver
mkdir -p -m 700 ~/mousa && mkdir -p ~/mousa/deploy/data /mnt/storage/non-critical/media/mousa
```

Create both directories yourself before the first start: Docker creates a missing bind
mount source as root, and the container (running as 1000:1000) could then not write to it.

Then, from the laptop, put the two secret files in place, piping them over ssh so they are
never printed or stored anywhere else (`deploy/.env` and `deploy/secrets/` are gitignored,
kept out of the image, and left alone by `push.sh`):

```bash
# on the laptop, in the repository; ssh to the Tailscale IP (the bare name `cloudserver`
# can resolve to a LAN IPv6 address)
S="ssh -i ~/.ssh/cloudserver cloud-np@100.81.215.90"
$S 'umask 077; cat > ~/mousa/deploy/.env' < deploy/.env            # see "Settings" below
grep '^//npm.pkg.github.com/:_authToken=' ~/.npmrc | cut -d= -f2- | tr -d '\n' |
  $S 'umask 077; mkdir -p -m 700 ~/mousa/deploy/secrets; cat > ~/mousa/deploy/secrets/node_auth_token'
```

**Settings** (`deploy/.env` on the server, mode 600; every key is in [`.env.example`](.env.example)):

- `MOUSA_SEED_USERS=you@example.com:a-long-password,...` — sign-up is closed, so this is how
  the group's accounts come to exist (the first one becomes the admin); for people who will
  use Google, also `MOUSA_ALLOWED_EMAILS`. See [Small auth](#small-auth).
- `MOUSA_PUBLIC_URL=https://music.cloud-np.eu` — compose defaults to it already; OAuth
  redirects (Google, Spotify) are built from it and it is a trusted origin for sign-in.
- `MOUSA_TRUSTED_PROXIES=172.19.0.0/16` — compose defaults to it already: NPM connects from
  its (unpinned) address on `proxy-hosts`, and its `X-Forwarded-For` then names the browser,
  so sign-in rate limiting (3 attempts / 10 s) is per device rather than for everyone at once.
- Optional: `MOUSA_TOKEN`, `SPOTIFY_CLIENT_ID`, `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, and
  the host paths `LIDARR_MUSIC` / `MOUSA_DOWNLOADS_DIR`.

#### Building on cloudserver: the package token

The image installs the fleet's shared auth package, `@cloud-np/auth`, from GitHub Packages
(`.npmrc` maps the `@cloud-np` scope there), and GitHub Packages needs a token even to read.
It is a GitHub **classic** personal access token with only the `read:packages` scope — the
same one as in the laptop's `~/.npmrc` — stored in `~/mousa/deploy/secrets/node_auth_token`
(mode 600, directory 700) as shown above, or by hand:

```bash
mkdir -p -m 700 deploy/secrets
install -m 600 /dev/stdin deploy/secrets/node_auth_token <<< "ghp_your_token_here"
```

`deploy/secrets/` is gitignored and kept out of the build context. Compose hands the file to
the build as the BuildKit secret `node_auth_token`; the Dockerfile appends it to `.npmrc` for
the `bun install` step only and strips it in the same step, so the token never lands in an
image layer. Running mousa itself needs no token — only building does. (For a local
`bun install` outside Docker, put `//npm.pkg.github.com/:_authToken=<token>` in `~/.npmrc`.)

### 2. Ship, build and start

```bash
# on the laptop: commit first — only committed content is shipped
deploy/push.sh            # HEAD; or `deploy/push.sh <commit|tag|branch>`
```

`push.sh` streams `git archive` of the commit into `~/mousa` on cloudserver (tracked files
are replaced and files deleted from the repo are deleted there; the server's `deploy/.env`,
`deploy/secrets/` and `deploy/data/` are never touched), records the commit in
`~/mousa/.deployed-commit`, runs `docker compose -f deploy/compose.yaml up -d --build` there
and waits for the health check. `MOUSA_DEPLOY_HOST`, `MOUSA_DEPLOY_DIR`,
`MOUSA_DEPLOY_SSH_KEY` override the defaults; `MOUSA_DEPLOY_NO_BUILD=1` ships the code only.

On the server, to look at it:

```bash
cd ~/mousa
docker compose -f deploy/compose.yaml logs -f       # "seeded 1 account(s)", "admin role given to …", "ready"
curl -s http://127.0.0.1:8787/api/health            # {"ok":true,...,"ytdlpAvailable":true,...}
```

[`deploy/compose.yaml`](deploy/compose.yaml) builds the [`Dockerfile`](Dockerfile) (Bun 1.4.3
on Alpine, ffmpeg, the latest yt-dlp, production `node_modules`), runs it as `1000:1000`,
named `mousa`, with `restart: unless-stopped` and a health check on `/api/health`, and mounts:

| Host | Container | What |
| --- | --- | --- |
| `/mnt/storage/non-critical/media/music` | `/library/lidarr` (read-only) | Lidarr's root folder, scanned via `MOUSA_LIBRARY_DIRS` |
| `/mnt/storage/non-critical/media/mousa` | `/music` | mousa's own YouTube downloads — deliberately **outside** Lidarr's root folder, so Lidarr doesn't report them as unmapped files |
| `deploy/data` | `/data` | SQLite database (accounts, playlists, history), cover cache, generated session secret — **back this up** |

The host paths can be changed with `LIDARR_MUSIC` and `MOUSA_DOWNLOADS_DIR` in `deploy/.env`.
Compose reads that file for its `${...}` values and also passes it into the container, so
`MOUSA_TOKEN`, `SPOTIFY_CLIENT_ID`, `GOOGLE_CLIENT_ID` and the rest go there too. (Use
`docker compose config --no-interpolate` to inspect the file: without it compose prints the
resolved values, passwords included.)

**Networks.** The container joins two networks that already exist on cloudserver (created by
its infra, `external: true` here): `proxy-hosts`, where NPM reaches it as `mousa:8787`, and
`servarrnetwork`, where Lidarr reaches it for the webhook. Nothing is published on the LAN or
the Tailscale IP; `127.0.0.1:8787` on the host is there for debugging (`curl`) only.

### 3. HTTPS through nginx-proxy-manager

One proxy host in NPM (Hosts → Proxy Hosts; it is id 19 on cloudserver), set up like the other
`*.cloud-np.eu` hosts:

| Setting | Value |
| --- | --- |
| Domain | `music.cloud-np.eu` (DNS: Cloudflare, an A record to `100.81.215.90`, not proxied) |
| Forward | `http` → `mousa` : `8787` |
| Options | Websockets support on; Block common exploits off; cache off |
| SSL | the uploaded `*.cloud-np.eu` wildcard certificate; Force SSL, HTTP/2 on; HSTS off |

and in **Advanced → Custom Nginx Configuration**:

```nginx
proxy_buffering off;          # live player updates (SSE, /api/player/events) arrive at once
proxy_cache off;
proxy_read_timeout 3600s;     # long-lived event streams and audio
proxy_send_timeout 3600s;
client_max_body_size 25m;     # Exportify CSV uploads can be several MB
```

NPM's standard proxy settings pass `Host`, `X-Forwarded-Proto`, `X-Forwarded-For` and
`X-Real-IP`, which is what mousa needs: it marks session cookies `Secure` when
`X-Forwarded-Proto` is `https`, and with `MOUSA_TRUSTED_PROXIES` it reads the browser's address
from `X-Forwarded-For`.

HTTPS is not optional: the PWA's service worker only runs on a secure origin, and Google
sign-in only accepts an https redirect URI. Because the name is a public domain with a real
certificate, it also works for both (`https://music.cloud-np.eu/api/auth/callback/google`,
`https://music.cloud-np.eu/api/spotify/callback`).

### 4. Which address to use

- **https://music.cloud-np.eu** — for everyone, on every device, with Tailscale connected.
  Installing the app (service worker), Google sign-in and Connect Spotify need it.
- `http://127.0.0.1:8787` on cloudserver itself — debugging only (it is the only port
  published). Over plain http sign-in works, but the cookie isn't `Secure`.
- Off the tailnet the name resolves but `100.81.215.90` is unreachable, so nothing loads —
  connect Tailscale.

### 5. Updating

```bash
# on the laptop, after committing
deploy/push.sh
```

The database in `deploy/data` and both music folders are untouched by a rebuild. To go back to
an earlier version, `deploy/push.sh <older commit>`.

**yt-dlp** is baked in from its latest release when the image is built, and YouTube changes
break it every so often (searches or downloads start failing while everything else works).
Refresh it by rebuilding without the layer cache, on cloudserver:

```bash
cd ~/mousa
docker compose -f deploy/compose.yaml build --pull --no-cache
docker compose -f deploy/compose.yaml up -d
docker exec mousa yt-dlp --version
```

Alternatively set `MOUSA_YTDLP_AUTOUPDATE=1` in `deploy/.env`: the container then runs
`yt-dlp -U` every time it starts (a failed update is logged and the old version is used), so
`docker compose -f deploy/compose.yaml restart` is enough to pick up a fix. To pin a release
instead, build with `--build-arg YTDLP_VERSION=2026.08.19`. The image enables Bun as yt-dlp's
JavaScript runtime, which YouTube needs; `/api/health` reports the yt-dlp version in use.

If yt-dlp can't run at all, `POST /api/downloads` answers `503 ytdlp_unavailable`,
`/api/health` shows `"ytdlpAvailable": false` with the reason in `ytdlpError`, and jobs that
were already queued wait (rather than fail) and resume once yt-dlp is back.

### 6. Removing it

```bash
# on cloudserver
cd ~/mousa && docker compose -f deploy/compose.yaml down    # stops and removes the container
```

then delete the `music.cloud-np.eu` proxy host in NPM and the `mousa` connection in Lidarr
(Settings → Connect). `deploy/data` (the database) and the downloads folder stay until you
delete them.

## Lidarr

mousa plays Lidarr's library without touching it:

- **`MOUSA_LIBRARY_DIRS`** — comma-separated absolute paths of extra library roots, scanned
  alongside `MOUSA_MUSIC_DIR` (which stays the yt-dlp download target). Compose sets it to
  `/library/lidarr`, Lidarr's root folder mounted `:ro`.
- **Read-only.** mousa never writes, renames or deletes anything under those roots.
- **Missing, not gone.** A file that disappears is kept as *missing* rather than removed, so
  playlists survive a mount hiccup; when Lidarr upgrades or renames the file, the next scan
  re-links it to the same track.
- **Background scans.** `POST /api/library/scan?async=1` starts a scan in the background and
  answers `202`; a trigger that arrives while a scan is running is queued.

### Webhook: rescan after every import

mousa scans at startup and when asked; it doesn't watch the folder (and file-change
notifications on a mergerfs FUSE pool are unreliable anyway), so let Lidarr tell it. In
Lidarr: **Settings → Connect → + → Webhook**:

| Field | Value |
| --- | --- |
| Name | `mousa` |
| Triggers | On Release Import, On Upgrade, On Rename, On Track Retag, On Album Delete, On Artist Delete |
| URL | `http://mousa:8787/api/library/scan?async=1` — container to container over `servarrnetwork`, which both join |
| Method | `POST` |
| Headers | `Authorization` = `Bearer <device token>` — required, since sign-in is required by default (create the token while signed in: account panel → *Car access*, label it `lidarr`). `MOUSA_TOKEN` alone is refused; it works only with `MOUSA_REQUIRE_LOGIN=0`, and then only if `MOUSA_TOKEN` is set at all |

Press **Test**, then **Save**. mousa answers `202` and scans in the background; it logs a
`scan: +… ~… -…` line only when the scan found something new, changed or gone, and
`/api/health` shows the result under `scan.lastReport`. (On cloudserver this connection
exists already: Lidarr's connection id 1, using a device token of the owner's account named
`lidarr` — revoking that token in mousa stops the webhook.)

Why `mousa` and not `localhost` or the host's IP: Lidarr runs in its own container, where
`localhost` is Lidarr itself, and mousa publishes nothing on the host's LAN or Tailscale
addresses. Both containers are on `servarrnetwork`, so Docker's DNS resolves `mousa` there.
To check it from Lidarr's side: `docker exec lidarr curl -s -o /dev/null -w '%{http_code}\n'
-X POST http://mousa:8787/api/library/scan?async=1` answers `401` without the token (and
`202` with it).

### Recommended Lidarr settings and notes

- **Turn on Rename Tracks** (Settings → Media Management). With it off, every album of an
  artist lands in the one artist folder under the release's own file names; with it on,
  Lidarr's default track format gives each album its own `Album (Year)/` folder. mousa reads
  artist/album from the tags either way, and the renames reach it through the *On Rename*
  webhook and get re-linked, so playlists keep working.
- **Bitrate.** Lidarr's FLAC files (≈1 Mbps) are streamed as they are — mousa does not
  transcode. That's fine on a direct Tailscale connection, but a phone on mobile data that
  falls back to a DERP relay may stutter. `tailscale status` shows whether a peer is
  `direct` or going through a `relay`.
- **mergerfs remounts.** A bind mount does not follow a remounted FUSE filesystem; if the pool
  is remounted, restart the container (`docker compose -f deploy/compose.yaml restart`), as for
  the other containers that mount it.

## Small auth

The group is small and trusted, and the tailnet is already the outer wall. Inside it,
**everything is behind an account** by default: the web app opens on a sign-in page and
shows nothing else — no library, no player — until someone signs in, and the API refuses
every request that does not come from a real account (`401 sign_in_required`). Only the web
shell and its static files, `/api/health`, `/api/me`, better-auth's own `/api/auth/*`
(sign-in, sign-out, session) and the Spotify OAuth callback are open. No guest accounts are
created. The layers:

1. **Accounts** (required) — one account per person (an email address or a username, plus a
   password) so playlists, queue, volume, play history and the library are per person. Accounts use
   the fleet's shared Better Auth setup, [`@cloud-np/auth`](#accounts-shared-auth-closed-sign-up),
   with **sign-up closed** and an **email allowlist**: there is no *Create account*, and
   the owner creates each account with [`MOUSA_SEED_USERS` or `bun run seed:user`](#seeding-accounts).
   Sign in on the https address. See [Accounts](#accounts) for the details. To see who has an account:
   `docker exec mousa bun server/scripts/seed-test-user.ts --list`
   (`--remove <email>` deletes one and everything it owns; never run the script *without*
   flags on the real instance — that creates the demo account with password `1234`).
2. **Device tokens** — long-lived tokens for things that can't do a browser sign-in
   (scripts, the Lidarr webhook, the car). Sign in, open the account panel's device-token
   screen (*Car access*), create one and copy it — it is shown once. A device token acts as
   the account that created it, and it also passes the `MOUSA_TOKEN` gate (header or
   `?token=`), so a script needs only that one token. Tokens are stored hashed, listed with a
   last-used date and revocable at any time. A revoked or mistyped token is refused with
   `401 invalid_token` rather than silently serving someone else's data.
3. **Server token** (optional) — `MOUSA_TOKEN` in `deploy/.env` adds a gate in front of every
   `/api/*` request (`Authorization: Bearer <token>`, or `?token=` for audio and event
   streams). `/api/health` and `/api/me` stay open. Generate one with `openssl rand -hex 24`;
   the web app asks for it before the sign-in page (or open the app once as
   `https://music.cloud-np.eu/?token=<token>` — it stores it and strips
   it from the address bar). That has to happen in every browser, and an installed app has
   its own storage, separate from the browser's. The token is a gate, **not an account**: on
   its own it is refused with `401 sign_in_required` — people still sign in behind it. On
   cloudserver it is reasonable to leave `MOUSA_TOKEN` unset and rely on the tailnet plus
   accounts: mousa is reachable only through nginx-proxy-manager on the Tailscale IP (port
   8787 is published on 127.0.0.1 alone). Set it if more than the group is on the tailnet.

**Guest mode (opt-out).** `MOUSA_REQUIRE_LOGIN=0` brings back the old behaviour: no sign-in
page, every browser gets an anonymous guest account on first load, and the server token on
its own reaches the shared anonymous `local` bucket. **An existing deployment that relied on
guests must set it** to keep working that way; development and the unit tests use it too.

### Accounts: shared auth, closed sign-up

mousa's accounts come from [`@cloud-np/auth`](https://github.com/cloud-np/core/tree/main/packages/auth),
the Better Auth configuration the owner's sites share (installed from GitHub Packages, see
[Building on cloudserver](#building-on-cloudserver-the-package-token)). What that means here:

* **Sign-up is closed.** `/api/me` reports `signUpEnabled: false`, the app shows no *Create
  account* ("No account yet? Ask the owner for an account."), and `POST /api/auth/sign-up/email`
  answers `400 EMAIL_PASSWORD_SIGN_UP_DISABLED`.
* **Only allowlisted emails can ever have an account:** `MOUSA_ALLOWED_EMAILS` (comma-separated,
  any case) plus every `MOUSA_SEED_USERS` email. An email that already has an account counts as
  allowed too, so a member added with `seed:user` needs no list entry. Creating an account for
  any other email is refused — including a first "Continue with Google", which sends the person
  back to the sign-in page with "That Google account has no access to this server".
* **Emails or usernames:** an account made with a username instead of an email needs no
  allowlist entry either — it exists only because the owner created it, and it is stored under
  a stand-in address on `users.mousa.invalid` that nobody can mail. Forgetting the username is
  the one thing the owner can replace: `bun run seed:user <new-username> <password>` makes a
  fresh account (the old one must be deleted with `seed:test --remove <old-username>`).
* **Admins:** `MOUSA_ADMIN_EMAILS` (default: the first `MOUSA_SEED_USERS` email) get Better
  Auth's `admin` role at boot. Each entry can be an email or a username. It is never taken
  away, and there is no admin UI in mousa.
* **No email is sent.** No email sender is configured, so there is **no password reset by
  email** and no code by email. A signed-in account can set a new password itself, from the
  account dialog in the web app ("Password": type the new password twice — no email, no
  current password; 4–128 characters). For a forgotten password an admin can set a new one
  through Better Auth's admin API (`POST /api/auth/admin/set-user-password` with
  `{ userId, newPassword }`, signed in as the admin; `GET /api/auth/admin/list-users` gives
  the ids). A sender (the fleet's `@cloud-np/send-emails-zoho` or `-resend`) can be wired into
  `server/src/auth.ts`'s `sendEmail` later; until then a mail Better Auth would send is only
  logged as "not sent".
* **`MOUSA_PRODUCTION=1`** (compose sets it) marks a deployment: one-time codes are never
  written to the log (development prints them to the console), the dev test accounts cannot
  exist, and sign-in rate limiting stays on.
* **Rate limiting:** Better Auth allows 3 sign-in attempts per 10 seconds per client. The
  client is the connecting address, or — from a trusted proxy — the one it names in
  `X-Forwarded-For`: a proxy on 127.0.0.1 always counts as one; a proxy elsewhere
  (nginx-proxy-manager in Docker) needs its address or network in `MOUSA_TRUSTED_PROXIES` —
  compose sets `172.19.0.0/16`, the `proxy-hosts` network NPM connects from on cloudserver.
* The package also brings Better Auth's admin, bearer, two-factor and email-OTP plugins; their
  tables and columns are added to an existing database at boot, and accounts made before the
  switch are marked verified once (closed sign-up requires a verified email to sign in).

### Seeding accounts

Sign-up is closed, so this is how password accounts come to exist. An account signs in with an
**email address** or, for someone who has none, a **username**:

```bash
# deploy/.env (compose passes it into the container) or .env in the repo root (bun loads it)
MOUSA_SEED_USERS=alice@example.com:a-long-password,mike48:another-password

# or one at a time, later — same code path
bun run seed:user <email|username> <password> [name]
docker exec mousa bun server/scripts/seed-user.ts <email|username> <password> [name]
```

At every boot each missing account in `MOUSA_SEED_USERS` is created — verified, a real
account, named after the part of the email before the `@` (or the username itself), created on
the server by Better Auth (its admin `createUser`, so the password is hashed by Better Auth
itself). Entries are comma-separated and each is split on its **first** `:`, so a password may
contain `:` (but not `,`). An entry without an `@` is a username. An account that already
exists is **left alone**: its password is never reset, so someone who changed theirs keeps it.
Passwords need 4 to 128 characters; another length is skipped with a log line. The log names
the seeded accounts, never a password. Keep the real values in the gitignored `.env` files only.

**Usernames** are 3 to 30 characters of letters, digits, `_`, `.` or `-`, matched regardless of
case (`Mike48` and `mike48` are one account). An account with a username is stored under a
stand-in address on a domain that can never receive mail (`<username>@users.mousa.invalid`),
which is never shown or used to sign in — the API reports `email: null` and the username
instead. Either way, the sign-in form takes an email **or a username**.

**Adding a member later:** `bun run seed:user friend@example.com 'a-long-password' Friend`, or
`bun run seed:user mike48 'a-long-password' Mike` for a username account (in Docker:
`docker exec mousa bun server/scripts/seed-user.ts …`). Running the command is the
authorization, so the email needs no `MOUSA_ALLOWED_EMAILS` entry; it counts as allowed from
then on. The password ends up in your shell history — clear it there, or have the person
change it after signing in.

### Google sign-in (optional)

Off until configured: without `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` there is no
"Continue with Google" button anywhere in the app — just email + password. Setting both
brings the button back on the sign-in page and in the account dialog.

Google only accepts an **https** redirect URI (plain http is allowed for `localhost` alone)
and refuses raw IP addresses, so a LAN or `100.x` address can never be registered. Register
the public name:

1. Create an OAuth client in the [Google Cloud Console](https://console.cloud.google.com/apis/credentials)
   → *Create credentials* → *OAuth client ID* → *Web application*.
2. Add the authorized redirect URIs:

   ```
   https://music.cloud-np.eu/api/auth/callback/google
   http://localhost:8787/api/auth/callback/google      # local development only
   ```

3. Put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `deploy/.env` and run
   `docker compose -f deploy/compose.yaml up -d` on cloudserver. While the OAuth consent screen is in
   *Testing*, add each person's Google account as a test user.
4. Allow each person's Google email: `MOUSA_ALLOWED_EMAILS` (or `MOUSA_SEED_USERS`, or an
   existing account with that email, which Google sign-in then links to). The allowlist
   decides who gets in; anyone else is refused at account creation.

The redirect follows `MOUSA_PUBLIC_URL` (compose sets it to `https://music.cloud-np.eu`).
Without it the redirect follows the host each request arrived on — restricted to the server's
own addresses, so a forged `Host` header cannot redirect the callback to another domain; in
that case also list the public origin (`https://music.cloud-np.eu`) in `MOUSA_EXTRA_ORIGINS`
so Google redirects to it are allowed.

## Install on your phone / in the car

**Android phone:**

1. Install the **Tailscale** app and connect it. Then open **https://music.cloud-np.eu** in
   Chrome. (The name points at cloudserver's Tailscale IP, so nothing loads while Tailscale
   is off.) It has to be the https address: the service worker that makes it an installable
   app only runs on a secure origin.
2. Chrome → ⋮ → *Install app* (or *Add to Home screen*).
3. Open mousa from the home screen and sign in there. The installed app keeps its own
   storage, so a sign-in (or token) from the browser tab doesn't carry over. If `MOUSA_TOKEN`
   is set, the app asks for it with a *Server token* prompt the first time; change or clear
   it later from the account dialog.

If playback is running but this device's browser blocked autoplay (common on a freshly opened
tab or phone), mousa shows **Tap to listen here**. Tapping it starts the audio on this device
only. It doesn't touch the shared player, so nothing pauses anywhere else.

**In the car (Android Auto):** install the [Android app](#android-app-android-auto) on the
phone as well (once). Android Auto then lists **mousa** among the car's media apps:

1. Install the APK on the phone, open **mousa** and sign in with your email and password (the
   server is `https://music.cloud-np.eu` by default). The app makes its own device token;
   *Use a device token instead* takes one from the web app's **Car access**. Keep Tailscale on.
2. Android Auto hides apps that don't come from the Play Store until you allow them, once:
   Android Auto's settings → tap *Version* about ten times → ⋮ → *Developer settings* →
   **Unknown sources** on.
3. In the car: Android Auto's media apps → **mousa**: *Up next* (the queue: pick a song to
   jump to it), *Recently played*, *Playlists* and *Songs* to browse, the search button (or
   "Hey Google, play … on mousa"), and the now-playing screen with previous / play / next,
   shuffle and repeat, and the queue (pick a song there to jump to it too); the
   steering-wheel buttons work too. The media app works while the car moves, so a passenger
   can choose the music.

The app is a device of your account like a browser tab, named "<phone model> · app" in the
device picker. Choosing a song in the car, or pressing play there, moves playback to it, so
the music comes out of the car; a song started in the web app plays where the web app
says, and the car shows it. Songs downloaded in the app (*Download all* on a playlist, or
*Download* in a song's menu) play without a connection; the rest stream.

Without the app, the web app on the phone still works in the car: the audio goes to the
car, and the phone's notification and lock screen control it, but mousa does not appear on
Android Auto's screen.

### Offline: downloads on each device

Nothing is downloaded to a device on its own — songs you have not downloaded stream:

- **The next song, fetched ahead:** while a song plays on a device, the one after it in the
  queue is fetched whole into memory, and plays from there the moment this one ends. With the
  phone locked that is the moment the system is least willing to let the app reach the
  network, and a song that had to be asked for then often never started. It is not a download
  — nothing is stored or marked, and it goes once it has played — and it happens only on the
  device that plays, while it plays (files over 100 MB just stream).
- **If the music stops anyway:** each device keeps a log of what its player did and why, and
  sends it to the server once it can reach it (opening the app is enough):
  `docker logs mousa 2>&1 | grep '\[playback\]'`. [docs/PLAYBACK.md](docs/PLAYBACK.md) says how
  to read it, and which rules keep the change of song working with the screen off.

- **Download a playlist:** *Download all* on its page (an icon on a phone; also in the
  playlist's ⋯ menu, or right-click it in Playlists) downloads every song in it. While they
  download the button shows the progress (*Downloading 12 / 50*) and pressing it stops; once
  every song is here it says *Downloaded*, and pressing it offers to remove them. Songs added
  to the playlist later are not downloaded until you press *Download all* again.
- **Download one song:** right-click it (long press, or its ⋯, on a phone) → *Download*. A song
  asked for on its own goes ahead of a playlist's. Its menu then offers *Cancel download* while
  it waits and *Remove download* once it is here.
- **Each song once:** a download is stored by the song's library id, so a song in several
  playlists is downloaded once and is downloaded in every one of them. Removing it removes it
  from all of them. Downloaded songs carry a mark beside the artist, songs waiting to download
  a dimmed arrow.
- **Where:** the browser's own storage (IndexedDB) for that installed app, separate from the
  browser tab's. One file at a time while the app is open;
  what is still waiting carries on the next time it opens. *Account → Downloads on this device*
  shows what is stored, the download in progress and the space left, with *Stop downloading*,
  *Keep downloads* (asks the browser not to clear them) and *Remove all downloads*.
- **What is removed:** only what you remove. Nothing expires, and nothing is deleted to make
  room: a full device stops downloading and says so.
- **Offline:** when the server can't be reached (Tailscale off, the container restarting) a
  strip says so, the app opens from its last snapshot, and play/pause/next/previous work on
  the device, skipping songs that aren't downloaded (or fetched ahead). When the server answers again the
  device hands back what it played (track and position) and the server drives again.
  Search, imports and the server's Downloads view need the server.

Songs the earlier automatic downloads left on a device are removed the first time the new
version opens; only what you download stays.

Downloads belong to each app: the Android app keeps its own (in its private storage), so a
song downloaded in the web app is not offline in the Android app, and the other way round.

## Configuration

Environment variables (all optional). In Docker, the image sets `MOUSA_DATA_DIR=/data`,
`MOUSA_MUSIC_DIR=/music`, `MOUSA_HOST=0.0.0.0` and `MOUSA_PORT=8787`, and compose sets
`MOUSA_LIBRARY_DIRS`, `MOUSA_PUBLIC_URL` and `MOUSA_PRODUCTION=1`; everything else goes in `deploy/.env`.
[`.env.example`](.env.example) lists them all.

| Variable | Default | Purpose |
| --- | --- | --- |
| `MOUSA_MUSIC_DIR` | `~/Music/mousa` (Docker: `/music`) | Where yt-dlp downloads go. Also scanned. |
| `MOUSA_LIBRARY_DIRS` | *(unset)* (compose: `/library/lidarr`) | Comma-separated absolute paths of extra **read-only** library roots (e.g. Lidarr's root folder), scanned alongside `MOUSA_MUSIC_DIR`. See [Lidarr](#lidarr). |
| `MOUSA_DATA_DIR` | `~/.local/share/mousa` (Docker: `/data`) | SQLite database, cover cache, search cache. |
| `MOUSA_HOST` / `MOUSA_PORT` | `0.0.0.0` / `8787` | Bind address. |
| `MOUSA_TOKEN` | *(empty)* | Require `Authorization: Bearer <token>` (or `?token=`) on `/api/*`; device tokens pass it too. A gate, not an account: the token alone is refused while sign-in is required, and maps to the shared anonymous `local` bucket with `MOUSA_REQUIRE_LOGIN=0`. See [Small auth](#small-auth). |
| `MOUSA_YTDLP` | `yt-dlp` | yt-dlp executable. |
| `MOUSA_FFMPEG` | `ffmpeg` | ffmpeg executable. ffprobe is found by replacing the trailing `ffmpeg` with `ffprobe`, so point it at a path ending in `ffmpeg`. |
| `MOUSA_AUDIO_FORMAT` | `m4a` | Download format. AAC plays in every browser; `mp3`/`opus` also work. |
| `MOUSA_AUDIO_QUALITY` | `256K` | yt-dlp audio quality. |
| `MOUSA_DOWNLOADS` | `2` | Parallel downloads (1–6). |
| `MOUSA_SEARCH_LIMIT` | `15` | Results per search (1–40). |
| `MOUSA_SEARCH_TTL` | `600000` | How long search results are cached, in milliseconds (`0` disables, max 24 h). |
| `MOUSA_GENRE_LOOKUP` | `1` | `0` stops the background MusicBrainz lookups of artists' genres (only artist names are sent). Home and Discover then use the genres already known, and without any they are not reordered. |
| `MOUSA_DISCOVER_TTL` | `1800000` | How long the Discover page's YouTube Music shelves (home feed, new releases, charts, moods) are reused, in milliseconds (max 24 h). |
| `MOUSA_MATCH_CANDIDATES` | `8` | YouTube candidates considered per Spotify track (3–20). |
| `MOUSA_COOKIES` | *(unset)* | Path to a `cookies.txt` for yt-dlp (age-restricted or bot-checked videos). |
| `SPOTIFY_CLIENT_ID` | *(unset)* | Enables [Connect Spotify](#connect-spotify): whole playlists you own or collaborate on, and Liked Songs, read with each person's own Spotify sign-in. Since February 2026 that is the only way past a playlist's first 100 tracks short of an Exportify CSV. |
| `SPOTIFY_CLIENT_SECRET` | *(unset)* | Not needed for Connect Spotify (PKCE). With `SPOTIFY_CLIENT_ID`, the app's own credentials also read albums and tracks in full and search Spotify by name — but not playlists' track lists (Spotify gives an app those only for playlists *it* owns, so they fall back to the first 100). |
| `MOUSA_IMPORT_BATCH_SIZE` | `100` | Whole-playlist imports match this many tracks per batch (5–500). |
| `MOUSA_IMPORT_PAUSE_MS` | `15000` | Minimum pause between two batches of one import; the next batch also waits until fewer than half a batch of its downloads are pending. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | *(unset)* | Enable "Continue with Google" (the button is hidden until both are set). Needs an https redirect URI — see [Google sign-in](#google-sign-in-optional). |
| `BETTER_AUTH_SECRET` | *(generated)* | Session signing key. Generated once and stored in the database if unset. |
| `MOUSA_PUBLIC_URL` | *(derived)* (compose: `https://music.cloud-np.eu`) | Pin the public URL used for auth redirects and cookies. Needed behind nginx-proxy-manager or any TLS proxy, where the server itself only sees plain http. A public name (e.g. behind nginx-proxy-manager) is a trusted origin as it is. Unset, it follows the host each request arrived on, restricted to the server's own addresses. |
| `MOUSA_REQUIRE_LOGIN` | `1` (on) | Everything but the web shell, `/api/health`, `/api/me`, `/api/auth/*` and the Spotify callback needs a real account (`401 sign_in_required`), the web app opens on a sign-in page, and guest (anonymous) sign-in is refused. `0` opts out: guests again, and `MOUSA_TOKEN` alone reaches the shared bucket. |
| `MOUSA_SEED_USERS` | *(unset)* | `user:password[,user2:password2]` — accounts created at boot when missing, never reset. `user` is an email address or a username (`mike48`); seeded emails are allowlisted. See [Seeding accounts](#seeding-accounts). Put real values only in the gitignored `.env` files. |
| `MOUSA_ALLOWED_EMAILS` | *(unset)* | Comma-separated emails (any case) that may have an account besides the seeded ones — e.g. people whose first "Continue with Google" creates their account. Sign-up is closed; everyone else is refused. See [Accounts: shared auth, closed sign-up](#accounts-shared-auth-closed-sign-up). |
| `MOUSA_ADMIN_EMAILS` | first `MOUSA_SEED_USERS` email | Accounts given Better Auth's `admin` role at boot (never revoked; no admin UI). Entries are emails or usernames. Set it empty for none. |
| `MOUSA_PRODUCTION` | *(unset)* (compose: `1`) | A deployment: one-time codes are never logged, the dev test accounts cannot exist, and sign-in rate limiting cannot be turned off. `NODE_ENV=production` counts too. |
| `MOUSA_TRUSTED_PROXIES` | *(unset)* (compose: `172.19.0.0/16`) | IPs / IPv4 CIDRs of reverse proxies whose `X-Forwarded-For` names the client, so sign-in rate limiting (3 attempts per 10 s per client) tells browsers apart. 127.0.0.1 is always trusted; add nginx-proxy-manager's Docker address or network (on cloudserver: `proxy-hosts`, 172.19.0.0/16). |
| `MOUSA_AUTH_RATE_LIMIT` | `1` (on) | `0` turns Better Auth's rate limiting off — for test suites that sign in many times in a row only. Ignored with `MOUSA_PRODUCTION`. |
| `MOUSA_EXTRA_ORIGINS` | *(unset)* | Comma-separated extra origins allowed to call the auth endpoints. Same-origin requests from local names (IP literals, single-label hostnames, `*.ts.net`, `*.local`, `*.lan`, `*.home.arpa`) are trusted automatically, so Tailscale access needs none. Use it for public domains, and for Google redirects on a ts.net name when `MOUSA_PUBLIC_URL` doesn't already name it. |
| `MOUSA_YTDLP_AUTOUPDATE` | `0` | Docker image only: `1` runs `yt-dlp -U` when the container starts. |
| `LIDARR_MUSIC` / `MOUSA_DOWNLOADS_DIR` | see [compose](deploy/compose.yaml) | Compose only: host paths mounted at `/library/lidarr` and `/music`. |

Example, running directly:

```bash
MOUSA_TOKEN=$(openssl rand -hex 16) MOUSA_DOWNLOADS=3 bun run start:server
```

## Accounts

**Sign-in is required** (the default). The web app — the installed one too — opens on a
full-screen sign-in page: an email address *or a username*, plus a password, and the line "No
account yet? Ask the owner for an account." — sign-up is closed, so accounts come from the
owner ([seeding](#seeding-accounts)).
Nothing else is drawn, requested or played until an account signs in; then the app boots as
usual (library, player, live sync). If the server has a `MOUSA_TOKEN`, the app asks for that
first, then shows the sign-in page.

* **Sign out** goes back to the sign-in page and stops the music. A session that ends
  elsewhere (signed out in another tab, expired) does the same on the next request.
* **Change password** from the account dialog ("Password"): type the new password twice and
  that is all — no email to confirm it and no current-password prompt, because being signed in
  is the verification. 4 to 128 characters. A Google-only account has no password to change.
* Signing in asks only for an email address or a username, and a password. "Continue with
  Google" appears only when [Google is configured](#google-sign-in-optional), and lets in
  allowlisted emails only. (A *Create account* form exists in the client for a server that
  reports `signUpEnabled: true`; mousa never does.)
* **Each account has its own library**: the songs it downloaded or put in a playlist. A song
  someone else downloaded does not show up (in Songs, artists, Home, search's "downloaded"
  marks or autoplay) until you ask for it too — which is instant, as
  the file is already on the server and is never downloaded twice. Deleting a song another
  account also has only takes it out of yours. Songs from a scanned folder (Lidarr's) are in
  everyone's library. Playlists, queue, player state, history and play counts are per-account
  as well.

**With `MOUSA_REQUIRE_LOGIN=0` (guest mode)** accounts get out of the way instead: the
browser takes an **anonymous account on first load**, so playlists, queue, volume and play
history are already per-account before anyone signs in, and nothing is stored in a shared
global bucket. **Signing in links that anonymous account** — its playlists, queue, play
counts and history are transferred to the real account ("sync on connecting"), and signing
out returns the browser to a fresh guest with its own empty data. Guests are the one kind of
account the allowlist lets anyone create, and only in this mode.

If a sign-in fails (wrong credentials, an unregistered redirect URI, you press Cancel) you
are returned to the app with a message saying what went wrong — not to a raw JSON error
page. A mismatch like *"check GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET and that this exact
address is a registered redirect URI"* means the two values or the registered URI are wrong;
the OAuth callback also refuses a state it did not issue, so a forged callback cannot sign
anyone in.

> **First run only:** on a brand-new database better-auth logs `Database schema mismatch …
> Missing tables user, session, account, verification, twoFactor` and suggests `npx auth
> migrate` before the tables exist (on a database from before `@cloud-np/auth`: missing
> `twoFactor` and a few `user`/`session` columns). The server creates them itself immediately
> afterwards — the next line is `accounts ready (@cloud-np/auth) …` — so **no manual migration
> step is needed**. The message appears once and never again.

### A test account, for exercising flows (development)

```bash
bun run seed:test                  # create/repair it
bun run seed:test --list           # list every account and what it owns
bun run seed:test --remove <email> # delete an account and all of its data
bun run seed:test --purge-guests   # delete anonymous guests that own nothing
```

`bun run seed:test` creates the test accounts with the password **1234**, verified (created on
the server — sign-up is closed; the allowlist lets these two exist only outside production, and
the script refuses with `MOUSA_PRODUCTION=1`), and gives
each a "Seeded test playlist" holding the first few library tracks, so playlist, queue,
shuffle and repeat flows have something to act on immediately. Re-running it resets the
password and repairs the accounts without duplicating the playlist.

**Two spellings are seeded, because the app's name and this address differ:**

| account | note |
| --- | --- |
| `test@mouza.local` | the spelling originally requested — **note the Z** |
| `test@mousa.local` | the app's own spelling (mousa), same password |

Typing the app's spelling by reflex otherwise fails with a bare `Invalid email or password`,
which looks like a broken login rather than a typo.

**Sign in** — use the *Sign in* form: an email address or a username, plus the password.

Their password is shorter than Better Auth's 8-character minimum on purpose. That rule only
applies when a password is *set* through its endpoints, so the script writes the hash with
Better Auth's own hasher — sign-in verifies happily. Real accounts still need 8+ characters.

> This is a development convenience: the credentials are in this file, so anyone who can
> reach the server can sign in as it. The Docker image never seeds it; if it exists on a
> shared instance, remove it with `bun run seed:test --remove test@mouza.local`.

## Spotify import, in detail

Sources, best available first:

1. **Your own Spotify account** ([Connect Spotify](#connect-spotify), `SPOTIFY_CLIENT_ID`)
   — the whole track list of playlists you **own or collaborate on**, page by page (up to
   10 000 tracks), and your Liked Songs. Since Spotify's February 2026 Web API changes,
   this is the only way an app like mousa gets more than the first 100 tracks of a
   playlist: for any other playlist Spotify returns the name and cover but no tracks.
2. **App credentials** (`SPOTIFY_CLIENT_ID` + `SPOTIFY_CLIENT_SECRET`) — albums and single
   tracks in full, and searching Spotify by name. Playlists fall through to the embed.
3. **Public embed page** — no credentials needed. Works out of the box for shared
   links, but the embed widget only exposes the first ~100 tracks.
4. **Pasted text** — Exportify CSV or a JSON export, for private playlists and for the rest
   of a long playlist you don't own.

A list that stops short is never cut silently: the import says it is `truncated` and why
(the embed's 100-track limit, a playlist you don't own, a page Spotify failed to serve).

### Whole playlists

Paste a link to a playlist of any length — or pick one of yours, or Liked Songs, after
connecting Spotify — and mousa imports it as a **background job** instead of inside one
request. Matching costs about two YouTube searches per track and YouTube rate-limits per
IP, so a 1,000-track playlist has to be paced:

- The whole track list is read and stored up front, and the playlist is created (or the
  one you imported from the same link before is reused).
- The job matches **100 tracks at a time** (`MOUSA_IMPORT_BATCH_SIZE`). The next batch
  starts once at least 15 s have passed (`MOUSA_IMPORT_PAUSE_MS`) **and** fewer than 50 of
  this job's downloads are still pending — so it matches the next 100 while the last 100
  download.
- Only one batch runs at a time on the server; several imports take turns.
- If YouTube starts refusing searches (HTTP 429, its "confirm you're not a bot" check),
  the job does not mark those tracks unmatched: it waits — 1, 2, 4 … up to 30 minutes —
  and tries them again. The bot check usually means yt-dlp needs your YouTube cookies:
  export them to a `cookies.txt` and set `MOUSA_COOKIES`.
- The playlist always ends up in **Spotify's order**, even though downloads finish in any
  order: each track goes in once its audio has arrived, right after the tracks that come
  before it. Songs already in your library go in at once.
- Everything is stored in the database, so a restart picks the job up where it stopped.
  Pause, resume and cancel are per job (a canceled job's queued downloads still land).
- Tracks that need a decision (no confident match) wait in a review list, also after the
  job is done: pick one of the candidates or skip the track.
- **Add the rest**: when a job could only read the first 100 tracks (a playlist you don't
  own), export the full playlist with [Exportify](https://exportify.net) and paste the CSV
  into the job — the tracks past the first 100 are appended and matched.
- **Read in full after connecting**: a link imported before you connected Spotify only got the
  public page's first 100 tracks. Import the same link again once Spotify is connected (and the
  playlist is yours or collaborative) and the rest is appended to that same job and playlist —
  `POST /api/import/jobs` answers `200` with `upgraded: true` — instead of starting over.

**The Import view** (*Import* in the sidebar, with a badge while jobs work) is where all of
this happens. Start an import from a **Spotify link** (playlist, album or track), from an
**Exportify CSV** pasted in or uploaded with *Choose file…*, or — with Spotify connected —
from **Liked Songs** or the **Your Spotify** list of your playlists, which says which ones
import in full. Below it, the **jobs panel** shows each import's progress (matched, in the
playlist, counts per outcome, a countdown while it waits between batches) with **Pause**,
**Resume** and **Cancel**, and opens the job's playlist. *Review* opens two tabs: **Needs a
decision** (no confident match, or none at all — pick a candidate or skip) and **Failed
downloads** (pick again to retry). A truncated job explains why and offers **Add the rest**.

### Connect Spotify

Connect Spotify lets each person sign in to **their own** Spotify account from mousa
(Authorization Code with PKCE; the tokens stay on the server). One Spotify app serves the
whole group. Its owner needs **Spotify Premium** — Spotify only lets Premium accounts run a
development-mode app — and a development-mode app allows **at most 5 users**.

1. At [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard) →
   *Create app*. Tick *Web API*. Add both redirect URIs (exactly; Spotify accepts plain
   http only for loopback IPs and refuses `localhost`):

   ```
   https://music.cloud-np.eu/api/spotify/callback
   http://127.0.0.1:8787/api/spotify/callback      # local development only
   ```

   `GET /api/spotify/status` reports, as `redirectUri`, the exact URI mousa will use for
   the address you are on (it follows `MOUSA_PUBLIC_URL` when that is set).
2. App settings → **User Management**: add each person's name and the **email address of
   their Spotify account** (up to 5). Anyone not listed can complete Spotify's consent page
   but is then refused — mousa says so (`spotify_error=not_allowlisted`).
3. Put the app's *Client ID* in `deploy/.env` as `SPOTIFY_CLIENT_ID` and run
   `docker compose -f deploy/compose.yaml up -d`. `SPOTIFY_CLIENT_SECRET` is not needed for
   this.
4. Each person signs in to mousa with a real account and presses *Connect Spotify*.

What it can read, since Spotify's February 2026 changes: the **whole** track list of
playlists you **own or collaborate on**, and your Liked Songs. For a playlist someone else
owns (a friend's, or one of Spotify's own), only its first 100 tracks come through. Two ways
to get all of it:

- **Copy it into a playlist of your own** in Spotify (open it, select all tracks with
  Ctrl/Cmd+A → *Add to playlist* → *New playlist*), then import your copy; or
- import it as it is and use **Add the rest** with an [Exportify](https://exportify.net)
  CSV of that playlist.

Each track is matched against YouTube. Candidates come from the **YouTube Music catalogue
first** (the official song uploads), then a plain YouTube search as a supplement, and each
one is scored:

- title/artist token overlap. It is accent- and punctuation-insensitive and works in any
  script: Greek and Cyrillic are folded onto Latin, including Greeklish spellings, so
  `Συννεφιασμένη` and `Sinnefiasmeni` match
- duration agreement with the Spotify track (±4 s strongly preferred; > 25 s rejected)
- a bonus for catalogue songs and the artist's own `<Artist> - Topic` channel
- `cover`, `karaoke`, `live`, `remix`, `sped up`, `performance`, `session`, `drumless`,
  `acoustic`, `color coded`, … in the upload's title, unless the Spotify title or album
  contains that word: the candidate can still be offered, but it is never auto-matched
- a bracketed qualifier the Spotify title doesn't have (`(Drumless Edition)`,
  `[Live at …]`) costs points; packaging words like `(Official Video)` or `[Remastered]`
  don't

Candidates are ranked on their uncapped score, so two "perfect" uploads are told apart by
how official and how close in length they are, not by YouTube's own order.
`confidence ≥ 0.6` counts as matched. Anything else stays in the review list with up
to five alternatives, so a karaoke or live version is never silently downloaded. Tested
live on a 50-track chart playlist: 50/50 matched to the official catalogue song.

## API

The full contract is in [`docs/API.md`](docs/API.md). Highlights:

```
GET  /api/health                     status, yt-dlp version, scan progress (always open)
GET  /api/search?q=…                 YouTube Music search
POST /api/downloads                  queue downloads
GET  /api/downloads                  progress + speed + ETA
GET  /api/tracks/:id/stream          audio, HTTP Range (seeking)
POST /api/library/scan?async=1       background rescan, 202 (the Lidarr webhook)
GET  /api/player                     shared player state
GET  /api/player/events              SSE stream of state changes
PUT  /api/player/{play,pause,next,previous,seek,volume,shuffle,repeat}
GET  /api/import/spotify/preview?url= proposed matches, downloads nothing
POST /api/import/spotify             {url} | {text} | {query}
POST /api/import/jobs                whole playlist as a background job: {url} | {text} | {likedSongs:true}
GET  /api/import/jobs/:id            progress + the tracks that need review
GET  /api/spotify/connect            Connect Spotify (redirects to Spotify's sign-in)
```

## Tests

```bash
bun run typecheck                 # tsc --noEmit, server + web
bun test server/test              # unit tests: matching, parsing, filenames, downloads, import jobs + Connect Spotify (fake Spotify)
bun run e2e                       # browser end-to-end test of the web client (see below)
./server/test/smoke.sh            # live API test against a running server
./server/test/auth-smoke.sh       # MOUSA_TOKEN access control (spawns its own server)
./server/test/playlist-smoke.sh   # playlist rename / reorder / remove / positional insert
./server/test/import-smoke.sh     # Spotify CSV import -> match -> download -> playlist
./server/test/accounts-smoke.sh   # per-account isolation, anonymous linking, device tokens
./server/test/google-smoke.sh     # Google sign-in wiring + password login (dummy credentials)
```

`bun run e2e` is the odd one out: it drives a real Chromium over the Chrome DevTools
Protocol (raw CDP on Bun's built-in WebSocket, so no extra npm dependencies) against a
running server, and checks what only a browser can — the client wired to the server, with
real clicks, key events, touch swipes and SSE frames. It is a smoke test, about 80 checks in
roughly 10 s: the sign-in page (nothing of the app before an account signs in, a wrong
password's message), every view drawing, the service worker, a library row playing and
being heard, a playlist created, filled, opened and deleted, the player bar, the queue
drawer, keyboard shortcuts, a second device as a remote control (*Playing on*, *Listen
here*, the device list), the phone layout (Now Playing, back, `#now-playing`, swipes) and
signing out. The rules behind those flows — the player and shuffle, accounts and sign-up,
imports, downloads, the client's playback policy — belong to `bun test`, not here.
`E2E_ONLY=player,mobile` runs some sections (`signin boot library player queue keyboard
devices mobile signout`). Chromium (or Chrome/Brave) must be on `PATH` — override with
`CHROME=…`, watch it with `HEADED=1`, or point it elsewhere with `BASE=http://host:8787`.
It signs in as `E2E_EMAIL` / `E2E_PASSWORD` (default `test@mousa.local` / `1234`, from
`bun run seed:test`), or runs as a guest against `MOUSA_REQUIRE_LOGIN=0`. It cleans up the
playlist it creates and never downloads anything, so it is safe to run against your own
instance, but it does take over that account's player while it runs. A scratch server for it
wants `MOUSA_AUTH_RATE_LIMIT=0`: the suite signs in more often than Better Auth's 3 attempts
per 10 s.

`bun test` runs in guest mode (`server/test/setup.ts` sets `MOUSA_REQUIRE_LOGIN=0` unless you
set it), except `login.test.ts`, which re-runs itself in child processes with sign-in required:
every route family refused without an account, the public routes open, guest sign-in refused,
the server token alone refused while device tokens pass, `MOUSA_SEED_USERS` / `seed:user`
(idempotent, never resetting a password, `:` inside passwords), sign-up refused, and what
`/api/me` tells the UI (`googleEnabled`, `signUpEnabled`, `tokenAccepted`). `cloudauth.test.ts`
does the same for `@cloud-np/auth`: the allowlist (and its rules for existing accounts, guests
and the test accounts), accounts created without sign-up, admin roles, production (no codes in
the log, rate limiting per client behind a proxy, `MOUSA_PUBLIC_URL` on a public name), mousa's
tokens next to the bearer plugin, and a database from before the switch keeping its users,
sessions and data. The preload turns the auth rate limiter off (`MOUSA_AUTH_RATE_LIMIT=0`) for
everything else.

`smoke.sh`, `playlist-smoke.sh` and `import-smoke.sh` run against a server at `BASE` and sign
in first (`SMOKE_EMAIL` / `SMOKE_PASSWORD`, default `test@mousa.local` / `1234`), or use a
`DEVICE_TOKEN=…` instead — see `server/test/smoke-auth.sh`.

`smoke.sh` exercises health, search, transport, range streaming, SSE delivery, playlist
and download endpoints, and library-scan reporting. `auth-smoke.sh` starts a
token-protected instance (in guest mode) on its own port and data dir, then asserts that the
library, transport, downloads, audio and SSE are all rejected without the token while `/`,
the client bundle and `/api/health` stay reachable. `playlist-smoke.sh` covers the
endpoints behind the UI's rename, remove and drag-to-reorder actions.
`accounts-smoke.sh` (guest mode) proves two accounts cannot see or delete each other's data, that a
guest's playlist follows it into a real account, and that a device token works in both the
header and `?token=` forms (the form audio streams and EventSource need) and stops working
once revoked. `google-smoke.sh` runs with dummy credentials and needs no real OAuth client:
it checks the authorize URL's scope/state/redirect_uri, that the redirect follows the host
the user actually reached, that a forged `Host` header cannot redirect the callback to
another domain, and that email + password still works with Google enabled alongside it
(sign-up closed, the account seeded with `seed:user`).

## Android app (Android Auto)

One APK, two uses: on an Android **phone** it is mousa's Android Auto media app (see
[Install on your phone / in the car](#install-on-your-phone--in-the-car)), and on a car that
runs **Android Automotive OS** itself it is a full-screen car app. On the phone it is also a
full native port of the web client (`feature/`): Home, Discover, Search with previews, Your
Library, playlists, the queue, Now Playing and the device picker, song and playlist menus,
Spotify import, Theme, account and device tokens, and offline downloads. It translates the web
client's phone layout and behaviour one to one, so a change to a web feature has a native
counterpart to keep in step.

How it plays (`android/app/src/main/java/dev/mousa/automotive/playback/`):

- **The server owns the queue**, as for the web app. `PlayerSync` keeps the account's event
  stream (`/api/player/events?device=…`) open while the playback service runs — Android Auto
  never opens the app's screen — and `PlayerHolder.applyState` mirrors every state onto
  ExoPlayer: the queue in play order (`playOrder`), the current item, play/pause, repeat,
  volume. A new list around the same song (autoplay appending, a song queued) replaces the
  items before and after it without interrupting it.
- **One device plays.** The app names itself with `X-Mousa-Device` (a random id kept in its
  settings) and makes sound only while the server names it `activeDevice`; otherwise it
  holds the queue paused so the car shows what plays elsewhere.
- **What the car presses becomes a server call.** The session wraps ExoPlayer in a
  `ForwardingPlayer`: play → `play` (or `transfer` with `play: true` when another device
  plays: play in the car means "here"), pause → `pause` with the position, next/previous →
  `next`/`previous`, scrubbing → `seek`, a song picked in the car's queue → the same jump as
  the queue screen (`feature/queue/QueueJump.kt`: the queue rebuilt from that song in play
  order, the user's queued songs kept next), shuffle and repeat → `shuffle` / `repeat`.
- **What only the player knows goes back:** a song that ended on its own → `/finished`
  (never `next`), the real position once audio starts → `/sync`, a pause the system imposed
  (headphones out, another app took the audio focus) → `pause`. A song that fails to play is
  skipped, up to three in a row, then playback pauses. Every such event also goes to
  `/api/client-log` (`[playback]` in the server log, see docs/PLAYBACK.md).
- **The library for the car** (`PlaybackService`, a Media3 `MediaLibraryService`): tabs
  *Up next* (the queue from the current song, in play order), *Recently played*
  (`/api/recent`), *Playlists* and *Songs* (the first 500 of `/api/tracks`), and search over
  the library (`/api/tracks?q=`), which voice search uses too. Shuffle and repeat are custom
  buttons on the now-playing screen, showing the mode they switch. Covers reach the car
  through `ArtworkProvider`, because Android Auto only loads `content://` images. Choosing a song plays its list from it (`play` with `trackIds`), then moves
  playback to the phone. A revoked token is reported to the car as "sign in again".

The manifest's `com.google.android.gms.car.application` entry (`res/xml/automotive_app_desc.xml`,
`<uses name="media"/>`) and the service's `android.media.browse.MediaBrowserService` action are
what Android Auto looks for.

```bash
./android/scripts/build.sh            # debug APK (~66MB)
./android/scripts/build.sh release    # R8-minified APK (~4MB)
```

The debug APK lands in `android/app/build/outputs/apk/debug/app-debug.apk`, the release
one in `.../apk/release/app-release.apk`. Install either with `adb install -r <apk>`,
then set the server address in the app's **Settings** screen.

Release builds are signed with the debug keystore by default so the APK is actually
installable (an unsigned release APK cannot be sideloaded). To use your own key, create
`android/keystore.properties`:

```properties
storeFile=../mousa-release.jks
storePassword=…
keyAlias=mousa
keyPassword=…
```

Note that release builds are not debuggable, so the automation below cannot seed the
server address into them — set it on the Settings screen instead.

The build script provisions a **self-contained** toolchain (JDK 21, Gradle 8.13,
Android SDK 35) under `~/.local/share/mousa-android` — no root and no system
packages required. Override the location with `MOUSA_ANDROID_HOME`.

For Android Automotive OS the same APK declares `android.hardware.type.automotive`
(not required, so phones install it too), `android:appCategory="audio"` and the
`com.android.automotive` media entry, and its UI is sized for a car screen (large targets,
D-pad focusable). Its screen is marked `distractionOptimized`, so the car does not block it
while driving — some cars honour that only for apps installed from the Play Store, but the
car's media app (the `MediaLibraryService` above) works while driving either way. `usesCleartextTraffic` stays on for
a plain-HTTP server on the LAN; the default server is `https://music.cloud-np.eu`.

The app cannot run a browser sign-in, so it authenticates with a [device token](#small-auth),
pasted into its Settings screen.

### Verifying it on a real automotive image

Compiling an APK does not prove it runs. `android/scripts/emulator.sh` boots a headless
Android Automotive OS emulator, installs the app, points it at your server and reports
what the system sees:

```bash
./android/scripts/emulator.sh create    # downloads the automotive system image (~1.5GB)
./android/scripts/emulator.sh start     # boots it headless
./android/scripts/emulator.sh install   # installs the APK, points it at http://10.0.2.2:8787
./android/scripts/emulator.sh launch    # starts the app and prints a verification report
./android/scripts/emulator.sh stop
```

Prefix any of these with `VARIANT=release` to exercise the R8-minified build instead of
the debug one — worth doing, because R8 can break reflection-based JSON parsing in ways
that only appear at runtime.

Requires `/dev/kvm` (no root needed when the device is world-readable). The report
prints crashes, a screenshot path, the visible UI text, and the `MediaSession` state —
which is what the car's media panel uses:

```
metadata: size=11, description=Instant Crush (feat. Julian Casablancas),
          Daft Punk, Julian Casablancas, Random Access Memories
```

An emulator is not a head unit, so treat it as the floor rather than the ceiling: it
proves the app launches, renders real library data, streams audio and publishes a media
session.

A debug APK is ~66 MB because it ships unminified Compose/Media3/Coil. `build.sh release`
runs R8 (minify + resource shrinking) and yields **~4 MB** — verified running on an
automotive emulator, not just built.

## Project layout

```
server/src/
  index.ts        Bun.serve: API + on-the-fly web bundle
  api.ts          route table (the whole HTTP surface)
  ytmusic.ts      YouTube Music search (InnerTube) + yt-dlp fallback
  ytdlp.ts        metadata probe, flat search, download pipeline
  matcher.ts      Spotify track → YouTube match scoring
  spotify.ts      link/CSV/JSON resolution, Web API paging, embed reader
  spotify-connect.ts  Connect Spotify: PKCE sign-in, token refresh, reading as the user
  imports.ts      whole-playlist import jobs: batches, backoff, in-order placement
  library.ts      folder scan, ffprobe metadata, track CRUD
  downloads.ts    persistent download queue + worker pool
  player.ts       queue, shuffle order, repeat, position clock, SSE fan-out
  db.ts           SQLite schema (bun:sqlite)
web/src/          vanilla-TS client: store, audio engine, views, keyboard
Dockerfile        the server image (Bun, ffmpeg, yt-dlp, production node_modules)
deploy/           compose.yaml for the homeserver, container entrypoint + yt-dlp wrapper
android/          Kotlin + Compose + Media3 app: Android Auto on a phone, Android Automotive OS
docs/API.md       the HTTP API contract
docs/PLAYBACK.md  why the next song can fail to start on a phone, the rules against it, the playback log
```

## Notes and limitations

- Built for a small, trusted group on a private network (here: a tailnet). Use
  [small auth](#small-auth) to separate people and to gate the API; don't expose it to the
  internet.
- In the car, the [Android app](#android-app-android-auto) streams: it has no offline
  downloads, and it is sideloaded, so Android Auto needs *Unknown sources* on.
- Downloaded audio is AAC (`.m4a`) at 256 kbit/s by default — a good size/quality
  trade-off and universally playable. Change it with the env vars above. Library files
  (Lidarr's FLAC) are streamed as they are, without transcoding.
- Past the first ~100 tracks, a playlist needs [Connect Spotify](#connect-spotify) (only for
  playlists you own or collaborate on — Spotify's rule since February 2026) or an Exportify
  CSV. App credentials alone no longer read playlists.
- Please respect YouTube's Terms of Service and local copyright law; this is meant
  for music you are entitled to keep a personal copy of.
