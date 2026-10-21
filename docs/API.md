# Mousa HTTP API contract (v1)

Local, single-user music server. One server owns playback state and the library;
every client (web UI, Android Automotive OS app) is a thin view over it.

- Base URL: `http://<host>:8787`
- All request/response bodies are JSON (`Content-Type: application/json`) unless noted.
- All timestamps are epoch milliseconds (integers). All durations are milliseconds.
- Errors: non-2xx with `{"error": {"code": "snake_case", "message": "human text"}}`.
- No authentication by default. If the server is started with `MOUSA_TOKEN`, every
  `/api/*` request must send `Authorization: Bearer <token>` (the audio stream URL
  accepts `?token=<token>` for players that cannot set headers). `GET /api/health`
  is always unauthenticated.

## Objects

```jsonc
Track {
  "id": "int",
  "videoId": "string",          // YouTube video id
  "title": "string",            // cleaned, no "(Official Video)"
  "rawTitle": "string",         // exact YouTube title
  "artist": "string",
  "album": "string | null",
  "durationMs": 214000,
  "filePath": "/home/user/Music/mousa/....m4a",
  "fileName": "string",
  "fileSize": 8712345,
  "mime": "audio/mp4",
  "thumbnailUrl": "string",     // original remote url (may be absent)
  "artUrl": "string | null",    // /api/tracks/{id}/cover when a cached cover exists
  "channel": "string | null",   // YouTube channel/uploader
  "source": "youtube | local | spotify-import",
  "downloaded": true,
  "addedAt": 1758000000000,
  "playCount": 3,
  "lastPlayedAt": 1758000000000
}
Playlist {
  "id": "int", "name": "string", "description": "string | null",
  "coverUrl": "string | null", "source": "user | spotify | youtube",
  "sourceUrl": "string | null", "trackCount": 12, "totalDurationMs": 2531000,
  "createdAt": 1758000000000, "updatedAt": 1758000000000
}
QueueItem { "index": "int", "track": Track }
SearchResult {                // a YouTube result that is NOT a library track yet
  "videoId": "string", "title": "string", "rawTitle": "string", "artist": "string",
  "channel": "string | null", "durationMs": 214000, "thumbnailUrl": "string|null",
  "downloaded": false, "trackId": "int | null", "viewCount": "int | null",
  "score": "number"
}
```

## Library

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/api/health` | – | `{"ok":true,"version":"1.0.0","musicDir":"...","ytdlp":true,"activeDownloads":2,"scan":{"scanning":false,"done":3,"total":3,"lastReport":{"added":3,...}}}` — `scan.scanning` tells a client whether the library it just read is complete |
| GET | `/api/tracks` | `?q=&sort=added\|title\|artist\|plays\|duration&order=asc\|desc&limit=200&offset=0` | `{"tracks":[Track],"total":42}` |
| GET | `/api/artists` | – | `{"artists":[{"name":"...","trackCount":9,"albumCount":2}]}` |
| GET | `/api/recent` | `?limit=20` | `{"tracks":[Track]}` — this account's play history, newest first, one entry per track |
| GET | `/api/tracks/{id}` | – | `Track` |
| DELETE | `/api/tracks/{id}` | `?files=true` also unlinks the audio + cover file | `{"deleted":true}` |
| POST | `/api/library/scan` | – | `{"added":3,"updated":1,"removed":0}` (re-scan the music dir) |
| GET | `/api/stats` | – | `{"tracks":42,"playlists":4,"bytes":123456789,"downloadsActive":1}` |

## Streaming

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/tracks/{id}/stream` | Audio bytes. **Must** support HTTP `Range` (respond `206 Partial Content`, `Accept-Ranges: bytes`, `Content-Range`), `HEAD`, and honor `?token=` when the server has a token. Also `Content-Type` from `Track.mime`. |
| GET | `/api/tracks/{id}/cover` | JPEG/PNG/WEBP cover art, `404` when none cached. |

## Search & download

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/api/search` | `?q=daft+punk+instant&limit=20` — searches **YouTube Music** (`https://music.youtube.com` / yt-dlp `ytsearch`) | `{"query":"...","results":[SearchResult]}` |
| GET | `/api/suggest` | `?q=daft` | `{"suggestions":["daft punk","daft punk instant crush"]}` (best-effort, may be empty) |
| POST | `/api/downloads` | `{"videoIds":["a5uQ..."],"playlistId":null}` or `{"query":"..."}` (downloads the top match) | `{"jobs":[DownloadJob]}` |
| GET | `/api/downloads` | `?status=queued\|running\|done\|error\|all` (default `all`) | `{"jobs":[DownloadJob],"active":1}` |
| DELETE | `/api/downloads/{id}` | cancels a queued job or dismisses a finished one | `{"deleted":true}` |
| POST | `/api/downloads/clear` | `{"status":"done\|error\|all"}` | `{"cleared":7}` |

```jsonc
DownloadJob {
  "id": "int",
  "videoId": "string", "title": "string", "artist": "string", "thumbnailUrl": "string|null",
  "status": "queued | running | done | error | canceled",
  "progress": 0.42,             // 0..1, best-effort from yt-dlp output
  "speed": "1.2MiB/s | null", "eta": "00:12 | null",
  "error": "string | null",
  "trackId": "int | null",       // set once the file is in the library
  "playlistId": "int | null", "position": "int | null",
  "createdAt": 1758000000000, "finishedAt": null
}
```

## Playlists

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/playlists` | – | `{"playlists":[Playlist]}` |
| POST | `/api/playlists` | `{"name":"Road trip","description":null,"trackIds":[]}` | `Playlist` |
| GET | `/api/playlists/{id}` | – | `{"playlist":Playlist,"tracks":[Track]}` |
| PATCH | `/api/playlists/{id}` | `{"name":"...","description":"..."}` | `Playlist` |
| DELETE | `/api/playlists/{id}` | – | `{"deleted":true}` |
| POST | `/api/playlists/{id}/tracks` | `{"trackIds":[1,2,3],"position":null}` (append when null) | `{"added":3,"skipped":0}` |
| DELETE | `/api/playlists/{id}/tracks/{trackId}` | – | `{"deleted":true}` |
| PUT | `/api/playlists/{id}/order` | `{"trackIds":[3,1,2]}` full replacement order | `{"ok":true}` |

## Spotify import

Turns a Spotify playlist into a mousa playlist by finding the same music on YouTube.

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/api/import/spotify/preview` | `?url=https://open.spotify.com/playlist/XXXX` — resolves tracks and proposed YouTube matches, downloads nothing | `{"name":"Today's Top Hits","sourceUrl":"...","tracks":[ImportTrack]}` |
| POST | `/api/import/spotify` | `{"url":"https://open.spotify.com/playlist/XXXX"}` or `{"text":"<Exportify CSV / JSON contents>"}` or `{"query":"Today's Top Hits"}` (name search needs Spotify credentials) | `{"playlist":Playlist,"matched":48,"enqueued":48,"unmatched":[ImportTrack]}` |
| POST | `/api/import/spotify/text` | `{"name":"My list","text":"Title,Artist,Album,...\n..."}` — CSV (Exportify) or JSON array, no network needed | same as above |

```jsonc
ImportTrack {
  "position": 0, "title": "Bass Persuades", "artist": "Miley Cyrus",
  "album": "string|null", "durationMs": 202460,
  "status": "matched | ambiguous | unmatched | already-in-library",
  "confidence": 0.93,                     // 0..1
  "match": SearchResult | null,           // chosen YouTube match
  "alternatives": [SearchResult],         // up to 5 runner-ups, best first
  "trackId": "int | null"                 // set when already in the library
}
```

Matching rules the implementation must follow:
1. Query YouTube with `"<artist> <title>"`, take up to 10 candidates (use yt-dlp `ytsearch10:`).
2. Score every candidate, keep the best:
   - title/artist token overlap (normalized, accent- and punctuation-insensitive),
   - `+0.25` when the channel is an official `<Artist> - Topic` channel or matches the artist name,
   - duration within ±4s of the Spotify duration → `+0.30`; within ±10s → `+0.15`; beyond ±25s → reject,
   - penalties for `cover`, `karaoke`, `live`, `remix`, `sped up`, `slowed`, `nightcore`, `8d`, `lyrics`
     (unless the Spotify title itself contains that word), `instrumental`, `reaction`, `full album`.
3. `confidence >= 0.6` → `matched`. Otherwise retain `alternatives` and mark `ambiguous`
   (the UI lets the user pick a different candidate and then download it).

## Player state (one queue per account, shared across that account's clients)

Every request belongs to an account: a session cookie, a device token, or the shared
`local` bucket when the caller presents nothing. Each account has its own queue, position,
volume, shuffle order and repeat mode, so two people do not fight over one transport.

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/player` | – | `PlayerState` |
| GET | `/api/player/events` | – | `text/event-stream` of `PlayerState` on every change plus a keep-alive comment line every 15s |
| PUT | `/api/player/play` | `{"trackId":12}` or `{"trackIds":[1,2],"context":"playlist:3\|library\|search","startIndex":0}` or `{}` (resume) | `PlayerState` |
| PUT | `/api/player/pause` | – | `PlayerState` |
| PUT | `/api/player/toggle` | – | `PlayerState` |
| PUT | `/api/player/seek` | `{"positionMs":42000}` | `PlayerState` |
| PUT | `/api/player/next` | – | `PlayerState` |
| PUT | `/api/player/previous` | – | `PlayerState` |
| PUT | `/api/player/volume` | `{"volume":0.65}` (0..1) | `PlayerState` |
| PUT | `/api/player/mute` | `{"muted":true}` | `PlayerState` — `volume` is preserved, so unmuting returns to the previous level |
| PUT | `/api/player/shuffle` | `{"enabled":true}` | `PlayerState` |
| PUT | `/api/player/repeat` | `{"mode":"off\|all\|one"}` | `PlayerState` |
| POST | `/api/player/queue` | `{"trackId":12,"next":true}` (next=false → append) | `PlayerState` |
| DELETE | `/api/player/queue/{index}` | – | `PlayerState` |
| POST | `/api/player/queue/clear` | – | `PlayerState` |

```jsonc
PlayerState {
  "track": Track | null,
  "isPlaying": false,
  "positionMs": 0,
  "positionUpdatedAt": 1758000000000,   // clients extrapolate while playing
  "durationMs": 214000,
  "volume": 0.65,
  "muted": false,
  "shuffle": false,
  "repeat": "off",                       // off | all | one
  "context": "playlist:3 | library | search | null",
  "queue": [QueueItem],                  // upcoming + current; the source of truth for "Up Next"
  "queueIndex": 0,
  "updatedAt": 1758000000000,
  "sessionId": "uuid"                    // bumps when the queue is rebuilt
}
```

Behaviour the implementation must follow:
- The queue is server-side and ordered; `queueIndex` points at the current item.
- `shuffle=true` plays the queue in a shuffled order derived from `sessionId + index` (stable for
  a given session, not re-shuffled per transition), and `next` walks that order.
- `repeat=one` repeats the current track; `repeat=all` wraps at the end (and the queue restarts);
  `repeat=off` stops at the end (`isPlaying=false`, position clamped to duration).
- The server runs a ticker (1s): while `isPlaying`, `positionMs` advances; on reaching
  `durationMs` it applies the repeat/next rules. A client `seek`/`play` resets the anchor.
- Every mutating call broadcasts the new `PlayerState` to all `/api/player/events` subscribers.
- Missing local audio file → skip to the next queue item and record an error in the log.
- The `volume` field is ADVISORY: the server does not attenuate audio. Clients apply it
  (`HTMLAudioElement.volume` on web, `ExoPlayer.volume` on Android) and report changes back so
  the phone and the car stay in sync.
- `muted` is independent of `volume`: setting `volume` to `0` also sets `muted`, but muting
  via `/api/player/mute` leaves `volume` alone so unmuting restores the listener's level.

## Accounts

Authentication is [better-auth](https://better-auth.com) mounted at `/api/auth/*`, so all
of its own routes (`sign-up/email`, `sign-in/email`, `sign-in/social`, `sign-in/anonymous`,
`sign-out`, `get-session`, …) are available. Two things are worth knowing when calling it
from a non-browser client:

- State-changing requests need an `Origin` header that matches a trusted origin
  (`http://localhost:<port>`, the LAN addresses, `MOUSA_PUBLIC_URL`, `MOUSA_EXTRA_ORIGINS`).
  Without it better-auth answers `403`. Browsers send it automatically.
- The anonymous plugin is enabled, so `POST /api/auth/sign-in/anonymous` mints a working
  account with no credentials. Signing in afterwards *links* it: the guest account's
  playlists, queue, play counts and history are transferred to the real account.

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/me` | – | `{ user, signedIn, googleEnabled, requireLogin }`; open, so a client can learn its state before it holds any credential |
| GET | `/api/device-tokens` | – | `{ tokens: [{ id, label, createdAt, lastUsedAt }] }` — `id` is a display handle, never the secret |
| POST | `/api/device-tokens` | `{ "label": "Car" }` | `{ token, label, tokens }` — the token value is returned **once** |
| DELETE | `/api/device-tokens/{id}` | – | `{ deleted, tokens }` |

Creating and listing device tokens requires a real (non-anonymous) account, so the car is
always tied to something the user can see and revoke.

Both sign-in methods are enabled at once: `emailAndPassword` (classic password login,
minimum 8 characters, no email verification required) and `socialProviders.google` when
`GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` are set. `GET /api/me` reports `googleEnabled` so
a client can hide the Google button when it is not configured.

Auth URLs are derived from the host each request arrived on (restricted to the server's own
addresses), so the OAuth `redirect_uri` matches however the user reached the server — a
pinned `localhost` would send the callback to the *user's own* machine and break sign-in
from a phone or the car. `MOUSA_PUBLIC_URL` overrides this with one fixed origin, and an
unrecognised `Host` falls back to that same known origin rather than being trusted.

`user_id` scoping applies to `playlists`, `play_history`, `user_track_plays`, `player_states`
and `downloads`. The music library (`tracks`) is shared: the audio files belong to the machine.

## Android Automotive OS client notes

- Talks to the same base URL (user-configurable in a settings screen, persisted).
- Uses Media3 `MediaSessionService` so the car's system media panel/steering-wheel controls work;
  the session's queue should mirror `/api/player`'s queue.
- Player state must be driven by `PUT /api/player/*` (never a private local queue), and the
  `GET /api/player/events` SSE stream keeps the car UI in sync with the phone/browser.
- `GET /api/player/events` is a long-lived connection: send a heartbeat every 15s.
- Authenticates with a **device token** (`Authorization: Bearer mousa_…`) created from the
  web UI's *Car access* screen — the car cannot run a browser sign-in flow. A revoked or
  mistyped token gets `401 invalid_token`, which the app should surface as "sign in again"
  rather than showing an empty library.
- Only `/api/auth/*` enforces the `Origin` check; the `/api/*` data and player routes do
  not, so the token alone is enough for everything the car needs.
- Player state is per-account, so the car and the browser only see the same queue when they
  authenticate as the same account.
