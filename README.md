# mousa

A Spotify-style music player for your own machine. It searches **YouTube Music**,
downloads the audio with **yt-dlp** into `~/Music/mousa/`, and plays it in a web UI
or in an **Android Automotive OS** app. Playlists can be copied straight from
Spotify links — mousa finds the same music on YouTube and downloads it.

```
┌──────────────┐   SSE /api/player/events    ┌──────────────────┐
│  Web client  │ ◀──────────────────────────▶ │                  │
│  (browser)   │   PUT /api/player/*          │   mousa server   │──▶ yt-dlp ──▶ ~/Music/mousa
└──────────────┘                              │  (Bun + sqlite)  │──▶ YouTube Music search API
┌──────────────┐                              │                  │
│  Car app     │ ◀──────────────────────────▶ │  owns the queue  │
│  (AAOS)      │   Media3 MediaSession        └──────────────────┘
└──────────────┘
```

The server owns playback state, so pausing in the car pauses the browser tab and
vice versa — a poor man's Spotify Connect. Neither client keeps its own queue.

## Features

| Requested | How it works |
| --- | --- |
| Music controls | Play/pause, next/previous, seek. Every transport action is a server call, so all clients agree. |
| Volume adjustment | App-level volume lives in the shared player state; both clients apply it and changing it on one moves the other. |
| Playlist creation | Create, rename, delete, add/remove tracks, drag to reorder. |
| Random play | Shuffle builds a stable permutation per session (seeded by session id), so going back doesn't re-shuffle. |
| Queue | Server-side ordered queue with "play next" insertion, "add to queue" (append), jump-to-item, remove, clear. |
| Copy a Spotify list | Paste a playlist/album/track link → fuzzy match each track on YouTube → download. Also accepts Exportify CSV/JSON. |
| Search (YouTube Music) | Real YouTube Music search via its InnerTube API (≈0.6 s), songs + videos, with a yt-dlp fallback. Typeahead suggestions come from YouTube Music's own suggestion endpoint. |
| Recently played | Per-account play history, newest first, shown on Home. Replaying a track moves it to the front instead of adding a duplicate. |
| Android Automotive OS | Native Kotlin/Compose client with a Media3 `MediaSessionService` (appears in the car media panel, works with steering-wheel keys and rotary controllers). |

## Requirements

- [Bun](https://bun.sh) ≥ 1.2 (the server and web client; zero runtime npm dependencies)
- `yt-dlp` (searching and downloading)
- `ffmpeg` (audio conversion + metadata probing)

```bash
# Arch
sudo pacman -S bun yt-dlp ffmpeg
```

## Quick start

```bash
bun install                     # dev-only deps (typescript types)
bun run start                   # seeds a demo account, then serves on 0.0.0.0:8787
bun run start:car               # the same, plus the Android Automotive emulator and car app

# then open http://localhost:8787
# from another device on your LAN: http://<your-ip>:8787
```

`bun run start` is the one to use for testing: it seeds **test@mouza.local / 1234** (with a
playlist of real tracks) before booting, prints the credentials, and then runs the server in
the foreground. The seed is idempotent, so re-running it never duplicates anything.

For local development, `bun run start` also **deletes and recreates the database on every
run**, so schema changes apply without migrations. That means local data is throwaway; real
migrations will land before this is used in production. Use `bun run start:server` if you
want to keep an existing database. Use
`bun run start:server` if you want the server alone with no seeding, or `bun run dev` to
watch for changes.

If a server is already listening on the port, `start` says so and exits rather than failing
to bind with an opaque error.

The server prints its LAN addresses on startup — that is the URL to type into the
car app. Downloads land in `~/Music/mousa/`; the SQLite database and cached cover
art live in `~/.local/share/mousa/`.

### Try it

1. **Search** → type a song → *Download*. Progress shows in **Downloads**.
2. **Import** → paste `https://open.spotify.com/playlist/…` → *Find matches* →
   review the proposed YouTube matches → *Import*.
3. Press <kbd>space</kbd> to play. <kbd>/</kbd> jumps to search, <kbd>←</kbd>/<kbd>→</kbd>
   skip, <kbd>↑</kbd>/<kbd>↓</kbd> change volume, <kbd>s</kbd> shuffle, <kbd>r</kbd> repeat,
   <kbd>q</kbd> queue.

## Android Automotive OS client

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

What makes it an automotive app rather than a phone app:

- `android.hardware.type.automotive` feature and `android:appCategory="audio"`
- touchscreen is *not* required, and the UI is sized for a glanceable, rotary-controllable
  car screen (large targets, high contrast, D-pad focusable)
- `PlaybackService` is a Media3 `MediaSessionService`, so mousa shows up in the car's
  media panel and responds to hardware media keys
- Next/previous are intercepted in the session callback and turned into **server**
  calls, because the queue lives on the server — letting ExoPlayer advance its own
  timeline would desync every other client
- `usesCleartextTraffic` is enabled because your server is plain HTTP on the LAN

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

## Configuration

Environment variables (all optional):

| Variable | Default | Purpose |
| --- | --- | --- |
| `MOUSA_MUSIC_DIR` | `~/Music/mousa` | Where audio is stored. |
| `MOUSA_HOST` / `MOUSA_PORT` | `0.0.0.0` / `8787` | Bind address. |
| `MOUSA_TOKEN` | *(empty)* | Require `Authorization: Bearer <token>` (or `?token=`) on `/api/*`. |
| `MOUSA_AUDIO_FORMAT` | `m4a` | AAC — plays on both browsers and Android. `mp3`/`opus` also work. |
| `MOUSA_AUDIO_QUALITY` | `256K` | yt-dlp audio quality. |
| `MOUSA_DOWNLOADS` | `2` | Parallel downloads. |
| `MOUSA_SEARCH_LIMIT` | `15` | Results per search. |
| `MOUSA_MATCH_CANDIDATES` | `8` | YouTube candidates considered per Spotify track. |
| `MOUSA_COOKIES` | *(unset)* | Path to a `cookies.txt` for yt-dlp (age-restricted or bot-checked videos). |
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | *(unset)* | Enable the official Spotify Web API: full playlists (100+) and name search. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | *(unset)* | Enable "Continue with Google". Without them the Google button is hidden and email + password is used. |
| `BETTER_AUTH_SECRET` | *(generated)* | Session signing key. Generated once and stored in the database if unset. |
| `MOUSA_PUBLIC_URL` | *(derived)* | Pin the public URL used for auth redirects, e.g. `http://192.168.1.10:8787`. Usually unnecessary: by default it follows the host each request arrived on, so sign-in works on localhost *and* the LAN IP without configuration. Set it behind a proxy or to force one canonical origin. |
| `MOUSA_REQUIRE_LOGIN` | `0` | `1` refuses library and playback endpoints to anonymous guests. |
| `MOUSA_EXTRA_ORIGINS` | *(unset)* | Comma-separated extra origins allowed to call the auth endpoints. |

Example:

```bash
MOUSA_TOKEN=$(openssl rand -hex 16) MOUSA_DOWNLOADS=3 bun run start
```

With a token set, open the web UI once as `http://host:8787/?token=…`; it is stored
and stripped from the URL. The car app takes the token on its Settings screen.

## Accounts

Accounts are optional and get out of the way: the browser takes an **anonymous account on
first load**, so playlists, queue, volume and play history are already per-account before
anyone signs in. Nothing is stored in a shared global bucket.

### A test account, for exercising flows

```bash
bun run seed:test                  # create/repair it
bun run seed:test --list           # list every account and what it owns
bun run seed:test --remove <email> # delete an account and all of its data
bun run seed:test --purge-guests   # delete anonymous guests that own nothing
```

`bun run seed:test` creates the test accounts with the password **1234**, verified, and gives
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

**Sign in with email** — the accounts already exist, so use the *Sign in* form (email +
password only). Do **not** use *Create account* for them: that path enforces the 8-character
minimum and will refuse a 4-character password.

Their password is shorter than the sign-up minimum on purpose. That rule only applies when a
password is *set*, so the script writes the hash with better-auth's own hasher — sign-in
verifies happily. Real accounts still need 8+ characters.

> This is a development convenience: the credentials are in this file, so anyone who can
> reach the server can sign in as it. Don't expose the server to the internet with it
> present — remove it with `bun run seed:test --remove test@mouza.local`.

> **First run only:** on a brand-new database better-auth logs `Database schema mismatch …
> Missing tables user, session, account, verification` and suggests `npx auth migrate`
> before the tables exist. The server creates them itself immediately afterwards — the next
> line is `accounts ready (better-auth)` — so **no manual migration step is needed**. The
> message appears once, on an empty database, and never again.

* **Sign in** (email + password, or Google) **links that anonymous account** — its
  playlists, queue, play counts and history are transferred to the real account. That is
  the "sync on connecting" behaviour: you sign in and your existing data comes with you.
  Signing in asks only for an email and password; the name field belongs to *Create
  account*, which is a separate form you reach from "Create one".
* **Sign out** returns the browser to a fresh guest with its own empty data.
* The **music library itself is shared** — the audio files belong to the machine, not to an
  account. Only playlists, queue, player state, history and play counts are per-account.

### Enabling Google sign-in

Google is off until you provide credentials, because they cannot be generated for you. The
*Continue with Google* button is always visible; until the two variables below are set,
clicking it opens the setup steps (including the exact redirect URI for the address you are
browsing on, which you can copy straight into the Google console).

1. Create an OAuth client in the [Google Cloud Console](https://console.cloud.google.com/apis/credentials)
   → *Create credentials* → *OAuth client ID* → *Web application*.
2. Add a redirect URI for **every host you will browse the app on** — the redirect follows
   the host you actually used, so a `localhost` URI alone will not work from your phone:

   ```
   http://localhost:8787/api/auth/callback/google
   http://192.168.1.10:8787/api/auth/callback/google
   ```

   (Add the same path on `MOUSA_PUBLIC_URL` too if you set one. A host that is not
   configured here — or not one of the server's own addresses — is refused, so a forged
   `Host` header cannot redirect the callback to another domain.)
3. Start the server with the pair set — or copy `.env.example` to `.env`, fill it in, and
   just run `bun run start` (Bun loads `.env` automatically; it is gitignored):

```bash
GOOGLE_CLIENT_ID=… GOOGLE_CLIENT_SECRET=… bun run start
```

The *Continue with Google* button appears on the sign-in screen once both are present, and
the sidebar then offers it directly — one click takes you to Google's consent screen and
back. The Google avatar is shown in the sidebar. Email + password works with no setup and
needs no external service.

If a sign-in fails (wrong credentials, an unregistered redirect URI, you press Cancel) you
are returned to the app with a message saying what went wrong — not to a raw JSON error
page. A mismatch like *"check GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET and that this exact
address is a registered redirect URI"* means the two values or the registered URI are wrong;
the OAuth callback also refuses a state it did not issue, so a forged callback cannot sign
anyone in.

### Car access (Android Automotive)

The car cannot run a browser sign-in, so it uses a long-lived **device token** instead.
Sign in, open *Sign in to sync → Car access*, create a token, and paste it into the car
app's Settings screen. Tokens are stored hashed, shown once, listed with a last-used date
and revocable at any time. A revoked or mistyped token is refused with `401 invalid_token`
rather than silently serving someone else's data.

## Spotify import, in detail

Three sources, best available first:

1. **Official Web API** (`SPOTIFY_CLIENT_ID`/`SECRET`) — full playlists, pagination
   past 100 tracks, ISRC codes for near-exact matching.
2. **Public embed page** — no credentials needed. Works out of the box for shared
   links, but the embed widget only exposes the first ~100 tracks.
3. **Pasted text** — Exportify CSV or a JSON export, for private playlists.

Each track is matched against YouTube and scored:

- duration agreement with the Spotify track (±4 s strongly preferred; > 25 s rejected)
- an official `<Artist> - Topic` channel (that *is* the YouTube Music upload) is the
  single strongest signal
- title/artist token overlap, accent- and punctuation-insensitive
- penalties for `cover`, `karaoke`, `live`, `remix`, `slowed`, `8d audio`, `lofi`,
  `instrumental`, `reaction`, … unless the original title contains that word

`confidence ≥ 0.6` counts as matched. Anything else stays in the review list with up
to five alternatives, so a karaoke version is never silently downloaded. Verified
end-to-end against a real 50-track chart playlist: 50/50 matched.

## API

The full contract is in [`docs/API.md`](docs/API.md). Highlights:

```
GET  /api/search?q=…                 YouTube Music search
POST /api/downloads                  queue downloads
GET  /api/downloads                  progress + speed + ETA
GET  /api/tracks/:id/stream          audio, HTTP Range (seeking)
GET  /api/player                     shared player state
GET  /api/player/events              SSE stream of state changes
PUT  /api/player/{play,pause,next,previous,seek,volume,shuffle,repeat}
GET  /api/import/spotify/preview?url= proposed matches, downloads nothing
POST /api/import/spotify             {url} | {text} | {query}
```

## Tests

```bash
bun run typecheck                 # tsc --noEmit, server + web
bun test server/test              # unit tests: matching, parsing, normalisation, filenames (20)
bun run e2e                       # browser end-to-end test of the web client (see below, ~110 assertions)
./server/test/smoke.sh            # live API test against a running server (30 assertions)
./server/test/auth-smoke.sh       # MOUSA_TOKEN access control (19 assertions; spawns its own server)
./server/test/playlist-smoke.sh   # playlist rename / reorder / remove / positional insert (15 assertions)
./server/test/import-smoke.sh     # Spotify CSV import -> match -> download -> playlist (8 assertions)
./server/test/accounts-smoke.sh   # per-account isolation, anonymous linking, device tokens (23 assertions)
./server/test/google-smoke.sh     # Google sign-in wiring + password login (19 assertions; dummy credentials)
```

`bun run e2e` is the odd one out: it drives a real Chromium over the Chrome DevTools
Protocol (raw CDP on Bun's built-in WebSocket, so still no npm dependencies) against a
running server, and asserts on the app itself — real clicks, real key events, real SSE
frames, real `window.confirm` dialogs. It covers boot and the guest account, every view,
live YouTube Music search and its typeahead, the player bar (transport, seek, volume,
mute, shuffle, repeat), the queue drawer, keyboard shortcuts, playlist create/rename/
drag-reorder/delete, the Spotify import screen, sign-in and device tokens, and two tabs
staying in sync. Chromium (or Chrome/Brave) must be on `PATH` — override with `CHROME=…`,
watch it with `HEADED=1`, or point it elsewhere with `BASE=http://host:8787`. It cleans up
the playlists it creates and never downloads anything, so it is safe to run against your
own instance.

`smoke.sh` exercises health, search, transport, range streaming, SSE delivery, playlist
and download endpoints, and library-scan reporting. `auth-smoke.sh` starts a
token-protected instance on its own port and data dir, then asserts that the library,
transport, downloads, audio and SSE are all rejected without the token while `/`,
the client bundle and `/api/health` stay reachable. `playlist-smoke.sh` covers the
endpoints behind the UI's rename, remove and drag-to-reorder actions.
`accounts-smoke.sh` proves two accounts cannot see or delete each other's data, that a
guest's playlist follows it into a real account, and that a device token works in both the
header and `?token=` forms (the form audio streams and EventSource need) and stops working
once revoked. `google-smoke.sh` runs with dummy credentials and needs no real OAuth client:
it checks the authorize URL's scope/state/redirect_uri, that the redirect follows the host
the user actually reached, that a forged `Host` header cannot redirect the callback to
another domain, and that email + password still works with Google enabled alongside it.

## Project layout

```
server/src/
  index.ts        Bun.serve: API + on-the-fly web bundle
  api.ts          route table (the whole HTTP surface)
  ytmusic.ts      YouTube Music search (InnerTube) + yt-dlp fallback
  ytdlp.ts        metadata probe, flat search, download pipeline
  matcher.ts      Spotify track → YouTube match scoring
  spotify.ts      link/CSV/JSON resolution
  library.ts      folder scan, ffprobe metadata, track CRUD
  downloads.ts    persistent download queue + worker pool
  player.ts       queue, shuffle order, repeat, position clock, SSE fan-out
  db.ts           SQLite schema (bun:sqlite)
web/src/          vanilla-TS client: store, audio engine, views, keyboard
android/          Kotlin + Compose + Media3 automotive app
docs/API.md       the API contract both clients implement
```

## Notes and limitations

- **Single user, no accounts.** It is a personal server on your LAN. Set
  `MOUSA_TOKEN` if that network is not trusted.
- **The car app streams; it does not download for offline use.** Your phone acts as
  the server, or run one on a home machine that shares the network.
- Downloaded audio is AAC (`.m4a`) at 256 kbit/s by default — a good size/quality
  trade-off and universally playable. Change it with the env vars above.
- Playlists longer than ~100 tracks need Spotify API credentials or an Exportify CSV.
- A debug APK is ~66 MB because it ships unminified Compose/Media3/Coil. `build.sh release`
  runs R8 (minify + resource shrinking) and yields **~4 MB** — verified running on an
  automotive emulator, not just built.
- Please respect YouTube's Terms of Service and local copyright law; this is meant
  for music you are entitled to keep a personal copy of.
