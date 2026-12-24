# Mousa HTTP API contract (v1)

Local, single-user music server. One server owns playback state and the library;
every client (the web UI, scripts) is a thin view over it.

- Base URL: `http://<host>:8787`
- All request/response bodies are JSON (`Content-Type: application/json`) unless noted.
- All timestamps are epoch milliseconds (integers). All durations are milliseconds.
- Errors: non-2xx with `{"error": {"code": "snake_case", "message": "human text"}}`.
  A path with malformed percent-encoding (`/api/tracks/%E0%A4%A`) is `400 invalid_path`.
- **Sign-in is required by default** (`MOUSA_REQUIRE_LOGIN`, on unless set to `0`): every
  `/api/*` request must come from a real (non-anonymous) account — a better-auth session
  cookie, or a **device token** (`Authorization: Bearer mousa_…`, or `?token=` for audio
  elements and EventSource, which cannot set headers). Anything else gets
  `401 sign_in_required`; a token that does not resolve gets `401 invalid_token`. Public,
  with no credential at all: `GET /api/health`, `GET /api/me`, `GET /api/spotify/callback`
  (its OAuth state is the credential) and better-auth's own `/api/auth/*`; outside `/api`,
  the web shell and static files. The gate runs before routing, so an unknown `/api` path is
  `401` too. See [Accounts](#accounts).
- If the server is started with `MOUSA_TOKEN`, every non-public `/api/*` request must also
  pass that gate: `Authorization: Bearer <token>` or `?token=<token>`. A device token passes
  it wherever the server token is, and resolves to its own account; the server token
  itself is a gate, not an account — on its own it is `401 sign_in_required`.
- With `MOUSA_REQUIRE_LOGIN=0` (guest mode) requests without an account are served too, as
  an anonymous guest session or the shared `local` bucket.
- **Sign-up is closed** and accounts are limited to an email allowlist (the fleet's shared
  Better Auth setup, `@cloud-np/auth`): `POST /api/auth/sign-up/email` is
  `400 EMAIL_PASSWORD_SIGN_UP_DISABLED`, and `GET /api/me` reports `signUpEnabled: false`.
  Accounts are created by the operator. See [Accounts](#accounts).

## Objects

```jsonc
Track {
  "id": "int",
  "videoId": "string | null",   // YouTube video id; null for files that did not come from YouTube
  "title": "string",            // cleaned, no "(Official Video)"
  "rawTitle": "string",         // exact YouTube title
  "artist": "string",
  "album": "string | null",
  "albumArtist": "string | null", // album_artist tag ("Various Artists" on compilations)
  "trackNumber": "int | null",  // from the tags ("9", "09", "9/12" -> 9)
  "discNumber": "int | null",   // null when untagged; sorts as disc 1
  "durationMs": 214000,
  "filePath": "/home/user/Music/mousa/....m4a",
  "fileName": "string",
  "fileSize": 8712345,
  "mime": "audio/mp4",
  "thumbnailUrl": "string",     // original remote url (may be absent)
  "artUrl": "string | null",    // /api/tracks/{id}/cover when a cover exists: the YouTube
                                // thumbnail, a cover.jpg/folder.jpg beside the file, or embedded art
  "channel": "string | null",   // YouTube channel/uploader
  "source": "youtube | local | spotify-import",
  "downloaded": true,
  "readOnly": false,            // lives in a read-only library folder (MOUSA_LIBRARY_DIRS):
                                // never deleted from disk, DELETE answers 409 read_only
  "missing": false,             // file not on disk right now (see "Library folders" below)
  "addedAt": 1758000000000,
  "playCount": 3,
  "lastPlayedAt": 1758000000000
}
Playlist {
  "id": "int", "name": "string", "description": "string | null",
  "coverUrl": "string | null", "source": "user | spotify | youtube",
  "sourceUrl": "string | null", "trackCount": 12, "totalDurationMs": 2531000,
  "createdAt": 1758000000000, "updatedAt": 1758000000000,
  "visibility": "private | friends | network",  // who may see it; private until shared
  "readOnly": true,       // only on someone else's playlist (followed / shared): no edits
  "owner": { "id": "string", "name": "string", "image": "string | null" }, // same: its owner
  "following": false      // only in shared views: whether I follow it
}
Person { "id": "string", "name": "string", "image": "string | null",
         "relationship": "none | friend | incoming | outgoing", "requestId": "int | null" }
QueueItem { "index": "int", "track": Track }
SearchResult {                // a YouTube result that is NOT a library track yet
  "videoId": "string", "title": "string", "rawTitle": "string", "artist": "string",
  "channel": "string | null", "durationMs": 214000, "thumbnailUrl": "string|null",
  "downloaded": false, "trackId": "int | null",  // set when it is in the caller's library
  "viewCount": "int | null",
  "score": "number"
}
```

## Library

Each account has a library of its own: the songs it downloaded (search, Discover, imports)
or put in one of its playlists. A song another account downloaded is not listed, counted,
marked as downloaded or picked by autoplay for it — until it asks for that song too, which
needs no second download (`POST /api/downloads` adds it at once). Songs a scan found in a
folder (`source: "local"`: Lidarr's folder, files dropped in the music folder) are in every
account's library. Playlists, queues and `GET /api/tracks/{id}` (and its stream and cover)
still reach any track, so nothing an account already has stops playing.

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/api/health` | – | `{"ok":true,"version":"1.0.0","build":"3f2a…","musicDir":"...","ytdlp":true,"activeDownloads":2,"scan":ScanState}` — `scan.scanning` tells a client whether the library it just read is complete; `build` names the web client the server hands out (as the stream's `hello`) |
| GET | `/api/tracks` | `?q=&sort=added\|title\|artist\|album\|plays\|duration&order=asc\|desc&limit=500&offset=0` | `{"tracks":[Track],"total":42}` — the caller's library; `missing` tracks are left out. `q`: every word of it somewhere in the title, artist, album or album artist, ignoring case and accents (`beyonce halo`; a Greek `ς` matches `σ`). `sort=album`: by album (then album artist), and inside an album by disc, then track number. `sort=artist` orders each artist's albums the same way. `limit` is 1..2000; a non-numeric `limit`/`offset` falls back to the default and fractions are truncated |
| GET | `/api/artists` | – | `{"artists":[{"name":"...","trackCount":9,"albumCount":2}]}` — in the caller's library (`missing` tracks not counted) |
| GET | `/api/recent` | `?limit=20` | `{"tracks":[Track]}` — this account's play history, newest first, one entry per track, `missing` tracks and songs no longer in its library left out |
| GET | `/api/tracks/{id}` | – | `Track` (also for a `missing` one) |
| DELETE | `/api/tracks/{id}` | `?files=true` also unlinks the audio file and a cached cover no other track uses | `{"deleted":true}`. A downloaded song another account has too only leaves the caller's library and playlists (the file stays); otherwise the track goes for everyone. `404 not_found` for a song not in the caller's library; `409 read_only` for a `readOnly` track (remove it in Lidarr instead — the next scan would bring the row back) |
| POST | `/api/library/scan` | `?async=1` answers `202 {"accepted":true,"scan":ScanState}` at once and scans in the background | `ScanReport` — rescans MUSIC_DIR and every library folder. A scan asked for while one runs is queued to run once more afterwards (every request meanwhile shares that re-run), never dropped |
| GET | `/api/stats` | – | `{"tracks":42,"playlists":4,"bytes":123456789,"downloadsActive":1}` — the caller's library, playlists and downloads (`missing` tracks not counted) |

```jsonc
ScanReport {
  "added": 3, "updated": 1,   // new rows / rows re-read because the file's size or mtime changed
  "removed": 0,               // tracks whose file vanished in this scan (flagged missing, never deleted)
  "relinked": 1,              // vanished tracks matched to a renamed/upgraded file (same id kept)
  "restored": 0,              // missing tracks whose file is back
  "missing": 0,               // tracks flagged missing in total after this scan
  "files": 120,
  "skippedRoots": [],         // folders left untouched: unreadable, or no audio in them
  "unsupported": {".wv": 2}   // files skipped because browsers cannot decode them
}
ScanState {
  "scanning": false, "queued": false,  // queued: a re-run will start when this scan ends
  "done": 120, "total": 120,           // files processed so far, while scanning
  "lastReport": ScanReport | null, "startedAt": 1758000000000 | null
}
```

### Library folders

- `MOUSA_MUSIC_DIR` is mousa's own folder: downloads land there, and it is the only place
  mousa ever deletes a file. `MOUSA_LIBRARY_DIRS` (comma-separated absolute paths, e.g. a
  Lidarr library) are scanned too but are **read-only**: nothing in them is written,
  renamed or deleted, and their files never get a `videoId`. Cover art extracted from
  their files goes to mousa's data folder.
- A scan never deletes a track. A file that is gone is flagged `missing`: the row (and so
  every playlist, queue and history entry) stays, and the flag clears when the file comes
  back. A whole folder that cannot be read or holds no audio (an unmounted drive) is
  skipped and logged, and its tracks are left as they were.
- A file that turns up under a new name is re-linked to the vanished track instead of
  becoming a new one: same YouTube id, or same artist + album + disc + track, or same
  artist + title within ±2 s. That covers Lidarr renaming and replacing an mp3 with a flac.
- Tags are re-read when a file's size or mtime changes. OGG/OPUS tags (kept on the audio
  stream) are read as well as container tags.
- Formats browsers cannot decode (`.wv .ape .aiff .wma .dsf …`) are skipped — mousa does
  not transcode — and counted in `unsupported` and in one log line per scan.
- Lidarr: *Settings → Connect → Webhook*, triggers *On Release Import*, *On Upgrade*, *On Rename*, *On Track Retag*,
  URL `http://<host>:8787/api/library/scan?async=1` (add `&token=…` when `MOUSA_TOKEN` is
  set or for a device token).

## Streaming

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/youtube/{videoId}/audio` | A search result's audio, without adding it to the library: yt-dlp fetches it as it is (m4a first) into a cache that keeps the last 30 songs for up to 6 h, and it is served like a track's stream (`Range` → `206` + `Content-Range`; without one, a plain `200`). The first request for a song waits for the fetch (seconds). Honors `?token=`. `400` for a bad video id, `503 ytdlp_unavailable`, `502 preview_failed` when YouTube will not give the audio. |
| GET | `/api/tracks/{id}/stream` | Audio bytes. **Must** support HTTP `Range` (respond `206 Partial Content`, `Accept-Ranges: bytes`, `Content-Range`), `HEAD`, and honor `?token=` when the server has a token. Also `Content-Type` from `Track.mime`, and `ETag` + `Last-Modified` on `GET` and `HEAD` (see below). |
| GET | `/api/tracks/{id}/cover` | JPEG/PNG/WEBP cover art (`Content-Type` from the file), a `307` to the YouTube thumbnail when only that is known, `404` when there is none. |

- The stream's `ETag` is `"<id>-<size>-<mtime ms>"`, so it changes whenever the file does —
  Lidarr upgrades and retags files in place, keeping the track id and sometimes the size.
  `Last-Modified` is the file's mtime.
- `If-Range` is honoured: a `Range` request whose `If-Range` is not exactly the current `ETag`
  (an older ETag, a weak one, or a date) gets `200` and the whole file instead of a `206`, so a
  resumed download never splices the new file onto a cached part of the old one. Clients
  resuming a partial download send the `ETag` they started with as `If-Range`.
- `?pace=1` is for playing (or fetching ahead) rather than keeping: enough to start on comes at
  once, the rest at about three times playback speed, so a skipped song does not go on filling a
  slow link. An m4a's embedded tags and cover are hidden (their box renamed to `free`, the size
  unchanged), since Chrome reads 2 MB past a cover before it plays. The bytes differ from the
  file's in that, so the `ETag` ends in `-p`: never join the two. A plain `200` may come without
  `Content-Length`; the size is in `X-File-Size`.

## Search & download

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/api/search` | `?q=daft+punk+instant&limit=20` — searches **YouTube Music** (`https://music.youtube.com` / yt-dlp `ytsearch`) | `{"query":"...","results":[SearchResult]}` |
| GET | `/api/suggest` | `?q=daft` | `{"suggestions":["daft punk","daft punk instant crush"]}` (best-effort, may be empty) |
| POST | `/api/downloads` | `{"videoIds":["a5uQ..."],"playlistId":null}` or `{"query":"..."}` (downloads the top match). `videoIds` entries are 11-character YouTube ids or `{"videoId","title","artist","thumbnailUrl"}` objects | `{"jobs":[DownloadJob],"inLibrary":[{"videoId":"a5uQ...","trackId":12}]}` — a song already on the server (whoever downloaded it) produces no job: it goes into the caller's library at once and is listed in `inLibrary` |
| GET | `/api/downloads` | `?status=queued\|running\|done\|error\|all` (default `all`) | `{"jobs":[DownloadJob],"active":1}` — the jobs the caller asked for |
| DELETE | `/api/downloads/{id}` | cancels a queued job or dismisses a finished one (one another account started only leaves the caller's list) | `{"deleted":true}`; `404` for a job the caller did not ask for |
| POST | `/api/downloads/clear` | `{"status":"done\|error\|all"}` | `{"cleared":7}` — from the caller's list |

```jsonc
DownloadJob {
  "id": "int",
  "videoId": "string", "title": "string", "artist": "string", "thumbnailUrl": "string|null",
  "status": "queued | running | done | error | canceled",
  "progress": 0.42,             // 0..1, best-effort from yt-dlp output
  "speed": "1.2MiB/s | null", "eta": "00:12 | null",
  "error": "string | null",
  "trackId": "int | null",       // set once the file is in the library
  "playlistId": "int | null", "position": "int | null",   // the first playlist that asked for it
  "createdAt": 1758000000000, "finishedAt": null
}
```

Behaviour the implementation must follow:
- `playlistId` must be one of the caller's playlists (`404 not_found` otherwise). A track
  that is already in the library is added to it immediately; a new download is added when
  it finishes.
- Jobs start oldest first, except that the songs a playing playlist (an account whose player
  is playing with `context: "playlist:{id}"`) is still waiting for go first: jobs that target
  it, and the matched tracks of an import into it.
- One job per video. Queueing a video that is already queued or running (two imports that
  share a song, say) adds another target playlist to the existing job; the finished track
  lands in **every** playlist that asked for it, at the position each one asked for, and in
  the library of every account that asked for it.
- A malformed video id is `400 invalid_field` — nothing is handed to yt-dlp.
- When yt-dlp is not available, a request that would need a download is refused with
  `503 ytdlp_unavailable` (the message says how to fix it). `GET /api/health` reports
  `ytdlpAvailable` and, when false, `ytdlpError`; availability is re-probed periodically,
  so installing yt-dlp while the server runs is picked up. Jobs that are already queued
  wait until it is back rather than failing.
- A download that fails for any reason — including yt-dlp disappearing mid-queue — ends
  as `status: "error"` with a readable `error`; it never takes the server down.

## Discover

The web app's Discover page: Spotify-style shelves. The library half and the YouTube Music
half are separate requests, so the first never waits on the second.

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/api/discover` | – | `{"shelves":[Shelf]}` — from this server's own data, per account: *Jump back in* (recent plays), *Your top artists* (by this account's plays; *Artists in your library* by track count of the songs it added, before there are any), *Recently added* (songs this account added itself, never the shared folder's or another account's), *Your playlists* (non-empty, newest first, with up to 4 covers each), *Forgotten favourites* (played 2+ times, not in 30 days), *Rediscover your library* (never played or not in 60 days; a different handful each day, stable through the day). No network: works with YouTube unreachable. A shelf with too little in it is left out |
| GET | `/api/discover/youtube` | – | `{"shelves":[Shelf],"error":"string \| null"}` — *Because you listened to …* (a YouTube Music radio, `next` with `RDAMVM<videoId>`, for up to two recently played artists; a track without a `videoId` is looked up by artist + title first), *<Genre> for you* (the playlists of YouTube Music's page for each of the account's top genres, `/api/taste`), the YouTube Music home feed's first shelves, *New releases* (albums & singles), charts and *Moods & genres*. Once the account's taste is known, the shared shelves come after its own and the ones naming a genre it never plays come last (`order`). **Always `200`**: when YouTube Music cannot be reached the shelves are `[]` and `error` says why |
| GET | `/api/taste` | – | `{"genres":[{"id":"metal","label":"Metal","share":0.62}],"coverage":0.8,"confident":true}` — the genres this account listens to (its plays, and a little its library), from its artists' MusicBrainz tags. `coverage`: how much of the listening the genres are known for; `confident`: enough to reorder by. Unknown artists are looked up in the background, so a later call knows more |
| GET | `/api/rewind` | `?range=4w\|6m\|year\|all` (default `year`) `&tz=<Date#getTimezoneOffset()>` | `Rewind` — this account's own listening over the period: `totals` (`plays`, `minutes` — each play at the song's full length —, `tracks`, `artists`, `days`), `topTracks` (`[{track, plays, minutes}]`, up to 50), `topArtists` (up to 20), `topGenres` (shares), `byHour` (24, in the viewer's time zone), `byWeekday` (7, Monday first), `timeline` (per day for `4w`, per month otherwise), `topDay`, `longestStreak`, `firstPlay`. `400 invalid_field` for another range |
| GET | `/api/discover/list` | `?playlistId=OLAK5uy_…` (an album, playlist or `RDAMVM…` radio; with `&videoId=` for a radio) | `{"playlistId":"…","items":[YtItem]}` — its tracks. `400 invalid_field` for a malformed id, `502 youtube_unavailable` when YouTube Music cannot be reached |
| GET | `/api/discover/mood` | `?params=…` (a `MoodChip.params`) | `{"title":"Chill","shelves":[Shelf]}` — a moods & genres page: shelves of YouTube Music playlists. `400` / `502` as above |

```jsonc
Shelf {
  "id": "jump-back-in",                 // stable per kind ("radio-<trackId>", "yt-home-0", …)
  "title": "Jump back in", "subtitle": "string | null",
  "source": "library | youtube",
  "order": 10,                          // where it goes on the page; both halves interleave by it
  "layout": "tracks | artists | playlists | youtube | moods",
  // one of, by layout:
  "tracks": [Track],
  "artists": [{ "name": "…", "trackCount": 9, "plays": 14, "artTrackId": 3, "artUrl": "…|null", "thumbnailUrl": "…|null" }],
  "playlists": [{ "playlist": Playlist, "covers": [{ "artUrl": "…|null", "thumbnailUrl": "…|null" }] }],
  "items": [YtItem],
  "moods": [MoodChip],
  // a radio shelf: GET /api/discover/list?playlistId=…&videoId=… lists all of it
  "playlistId": "RDAMVM… | absent", "seedVideoId": "string | absent"
}
YtItem {                                // a YouTube Music card
  "type": "song | video | album | playlist | artist",
  "title": "…", "subtitle": "Album • Artist", "artist": "…",
  "thumbnailUrl": "https://… | null",
  "videoId": "string | null",           // songs and videos: download with POST /api/downloads
  "playlistId": "string | null",        // albums and playlists: list with /api/discover/list
  "durationMs": 0,                      // 0 when YouTube Music does not say
  "downloaded": false, "trackId": "int | null"   // already a library track
}
MoodChip { "title": "Chill", "params": "ggMPOg1u…", "color": "#a4c5ff | null" }
```

- YouTube results are cached on the server: the feed shelves for `MOUSA_DISCOVER_TTL`
  (default 30 minutes), a radio for 6 hours, the YouTube id found for a library track for a
  week. A refresh that fails keeps serving the last answer (up to a day old); a source that
  failed with nothing cached is not retried for a minute, so an unreachable YouTube costs the
  page nothing. `downloaded` / `trackId` are worked out on every request.
- The client downloads items through `POST /api/downloads` as search does; "download and
  play" watches the job and plays the track once it is `done`. An album or playlist can be
  downloaded whole, optionally into a new playlist named after it (`playlistId`).

### Popular playlists (Spotify and YouTube Music)

Its own request, so a slow source never holds the rest of Discover up. Spotify's editorial
playlists come from a curated id list read through the public embed page (no credentials);
YouTube Music's from InnerTube playlist searches. Cached for hours (6 h at least), the last
good copy served when a refresh fails; a source that fails only thins the shelves.

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/api/discover/playlists` | – | `{"shelves":[{"id":"spotify-charts","title":"Popular on Spotify","subtitle":"string \| null","cards":[PlaylistCard]}]}` — **always `200`**, `[]` when nothing is reachable. A playlist appears on one shelf only. In the account's order once its taste is known: a *Picked for your taste* shelf (`for-your-taste`) of the playlists naming its genres first, the fitting cards first in every shelf, and an `order` on a shelf that moved (the charts, for an account that does not play pop) |
| GET | `/api/discover/playlists/{source}/{id}` | `source` = `spotify` \| `youtube`; `id`: a 22-character Spotify id / a YouTube playlist id (`RDCLAK…`, `PL…`) | `{"playlist":PlaylistCard,"tracks":[PreviewTrack],"truncated":false}` — `400 invalid_field` for a bad `source` / `id`, `502 playlist_unavailable` when it cannot be read |
| POST | `/api/import/jobs` | Spotify: `{"url": card.url}`. YouTube: `{"youtubePlaylistId": card.id}` | the usual import job (`201` / `200` as above); a YouTube one is `source: "pasted"`, `via: "pasted"`, and its playlist takes the source's name, cover and `sourceUrl`; `502 playlist_unavailable` when YouTube cannot be reached |

```jsonc
PlaylistCard {
  "source": "spotify | youtube", "id": "…", "title": "…",
  "description": "…",                   // Spotify: a one-line blurb; YouTube: "YouTube Music • 50 songs" / "Author • 224M views"
  "coverUrl": "https://… | null",       // null: draw a generated cover (below)
  "trackCount": 50,                     // null when unknown (Spotify's embed stops at 100)
  "url": "https://open.spotify.com/playlist/… | https://music.youtube.com/playlist?list=…"
}
PreviewTrack {                          // a YtItem plus the clip
  "type": "song", "title": "…", "subtitle": "…", "artist": "…", "thumbnailUrl": "…|null",
  "videoId": "string | null",           // YouTube tracks: preview with GET /api/youtube/{videoId}/audio, download with POST /api/downloads
  "previewUrl": "https://p.scdn.co/mp3-preview/… | null",   // Spotify tracks: a 30-second MP3, played straight from Spotify
  "durationMs": 224877, "downloaded": false, "trackId": "int | null"
}
```

`downloaded` / `trackId` are worked out per account on every request (YouTube: by `videoId`;
Spotify: the same title, and the first credited artist found in the library track's artist).
`truncated` is true when Spotify's embed gave as many tracks as it ever does (100) and there
may be more.

### Generated covers

A playlist or card with no picture is drawn by the client: a two-colour gradient from a hash of
the title (FNV-1a of the lower-cased, whitespace-collapsed title: hue `h % 360`, second hue
`+ 50 + (h>>>9) % 70`, saturation `55 + (h>>>17) % 20` %, lightness 42 % → 26 %, angle
`120 + (h>>>5) % 60`°) with the title written on it — see `web/src/cover-gen.ts`, which a
native client can port as is. A playlist shows, in order: `coverUrl`, a mosaic of its first
tracks' art, the generated cover.

## Playlists

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/playlists` | – | `{"playlists":[Playlist]}` |
| POST | `/api/playlists` | `{"name":"Road trip","description":null,"trackIds":[]}` | `Playlist` |
| GET | `/api/playlists/{id}` | – | `{"playlist":Playlist,"tracks":[Track],"addedAt":[number]}` — `addedAt[i]`: when `tracks[i]` was added to this playlist (epoch ms) |
| PATCH | `/api/playlists/{id}` | `{"name":"...","description":"..."}` | `Playlist` |
| DELETE | `/api/playlists/{id}` | – | `{"deleted":true}` |
| POST | `/api/playlists/{id}/tracks` | `{"trackIds":[1,2,3],"position":null}` (append when null) | `{"added":3,"skipped":0}` |
| DELETE | `/api/playlists/{id}/tracks/{trackId}` | – | `{"deleted":true}` |
| PUT | `/api/playlists/{id}/order` | `{"trackIds":[3,1,2]}` full replacement order | `{"ok":true}` |
| POST | `/api/playlists/{id}/cover` | the image itself (`Content-Type: image/jpeg\|png\|webp`; at most 5 MB; the web client scales it to a ≤640 px square first) | `Playlist` — `coverUrl` becomes `/api/playlists/{id}/cover?v=<version>`. `415 unsupported_image` unless the bytes are a JPEG, PNG or WebP image, `413 too_large`, `404` for a playlist that is not the caller's |
| GET | `/api/playlists/{id}/cover` | – | the uploaded picture (immutable cache; `?token=` works for `<img>`). `404` when none |
| DELETE | `/api/playlists/{id}/cover` | – | `Playlist` — back to the picture the playlist had before the upload (an imported playlist's Spotify / YouTube cover) or `null`; a no-op without an upload |

`position` is an index into the playlist as it is ordered at that moment: `0` inserts
before the first track, anything past the end appends, negative counts as `0`. Tracks
already in the playlist (or repeated in `trackIds`) and unknown ids are skipped and
counted in `skipped`; only the tracks actually added move the rest along. So with
`[1,2,3]`, re-adding `1` at `0` changes nothing, and adding `4` at `1` gives `[1,4,2,3]`.

## Friends & sharing

Sign-up is closed, so everyone on a server is a known person; sharing is opt-in per
playlist. `visibility` is `private` (the default), `friends` (accepted friends) or
`network` (every account on this server). Emails are private: only a friend's email is
returned (`/api/friends`), and a request by email needs the exact address.

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/people?q=` | – | `{"people":[Person]}` the other accounts (never guests), filtered by name or exact email; no emails |
| GET | `/api/friends` | – | `{"friends":[Person+{email,since}],"incoming":[Person+{createdAt}],"outgoing":[...]}` |
| POST | `/api/friends/requests` | `{"userId":"..."}` or `{"email":"..."}` | `201 {"status":"pending\|accepted","person":Person}`; `400` for yourself, `404` unknown, `409 already_requested\|already_friends`. Asking someone who already asked you accepts. |
| POST | `/api/friends/requests/{id}/accept` | – | `{"ok":true}` (addressee only) |
| POST | `/api/friends/requests/{id}/decline` | – | `{"ok":true}` decline, or cancel one you sent (also `DELETE` the same path) |
| DELETE | `/api/friends/{userId}` | – | `{"ok":true}` unfriend; follows that lose access end with it |
| PATCH | `/api/playlists/{id}/visibility` | `{"visibility":"friends"}` | `Playlist` (owner only, else 404); narrowing drops followers who lose access |
| GET | `/api/shared/playlists` | – | `{"playlists":[Playlist]}` shared with me by others, newest update first (with `owner`, `following`) |
| GET | `/api/shared/playlists/{id}` | – | `{"playlist","tracks","addedAt"}`; `404` when I may not see it |
| POST / DELETE | `/api/shared/playlists/{id}/follow` | – | `{"following":true\|false}` keep it in my own list, live and read-only |
| POST | `/api/shared/playlists/{id}/copy` | `{"name"?}` | `201 Playlist` a new playlist of mine with the same songs; they join my library |
| GET | `/api/users/{id}/playlists` | – | `{"person":Person\|null,"playlists":[Playlist]}` one person's playlists visible to me |

A followed playlist is in `GET /api/playlists` (and in `/api/sync/manifest`, so it plays
offline) with `readOnly: true` and its `owner`. `GET /api/playlists/{id}` also opens a
playlist that is shared with me. Every edit endpoint (`PATCH`, `DELETE`, tracks, order,
visibility) stays owner-only and answers `404` for anyone else. Tracks of a shared playlist
stream by id as usual (`/api/tracks/{id}/stream`).

## Song gifts

Send a friend a song as a sealed card: they see who it is from at once, but the song stays a
surprise until they open it (clients blur the cover while `openedAt` is null). The sender
hears live when it was opened and how they reacted. Only friends (accepted) can send each
other gifts; unfriending keeps the history. A gift's track streams by id for the recipient
(`/api/tracks/{id}/stream`) without being in their library; deleting the track deletes its gifts.

`Gift`: `{id, direction:"in"|"out", from:PersonRef, to:PersonRef, track:Track,
theme:"love"|"friends"|"family", emojis:[string], note, startMs, endMs, createdAt, openedAt,
reaction, reactedAt}` — `direction` is relative to the caller (`in` = sent to me);
`startMs`/`endMs` are the part to play (`null` = from the start / to the end); `openedAt`,
`reaction` and `reactedAt` are `null` until set.

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/gifts?with=` | – | `{"gifts":[Gift],"unopened":n}` my sent and received gifts, newest first (at most 300); `with=<userId>` narrows to the ones between me and that person. `unopened` is always the total still sealed for me, whatever `with` |
| POST | `/api/gifts` | `NewGift` `{"to","trackId","theme","emojis"?,"note"?,"startMs"?,"endMs"?}` | `201 Gift`; `400 invalid_field` for a bad field or yourself, `403 not_friends`, `404` unknown track |
| POST | `/api/gifts/{id}/open` | – | `Gift` (recipient only, else 404); opening again is a no-op |
| PUT | `/api/gifts/{id}/reaction` | `{"emoji":"❤️"}` or `{"emoji":null}` | `Gift` (recipient only, else 404); `null` takes the reaction back. A sealed gift is opened by it too |
| DELETE | `/api/gifts/{id}` | – | `{"ok":true}` unsend (sender only, else 404); `409 already_opened` once it was opened |

Rules for `POST /api/gifts`:
- `theme` is `love`, `friends` or `family`.
- `emojis`: up to 3 distinct strings, each trimmed, 1–16 UTF-16 units and containing a
  pictographic character (`\p{Extended_Pictographic}`). They become the particles of the
  opening animation; with none, the clients use the theme's own.
- `note`: control characters are removed (line breaks stay), then trimmed; at most 280
  characters. `""` for none.
- `startMs` / `endMs`: whole milliseconds ≥ 0, or `null`. When the song's duration is known,
  `startMs` must be inside it and `endMs` is clamped to it. The clip that results must be at
  least 5 s: `endMs − startMs ≥ 5000` (an `endMs` alone: `≥ 5000`).

Live: `event: gifts` on `/api/player/events` carries a `GiftEvent`
`{"type","giftId","by":PersonRef}` (`by` = who did it) to the other side:
- `received` → the recipient, when a gift is sent to them;
- `opened` → the sender, the first time the recipient opens it (an open by reacting counts);
- `reacted` → the sender, when the recipient sets or changes a reaction (taking it back is silent);
- `unsent` → the recipient, when the sender takes a sealed gift back.

Clients reload `GET /api/gifts` on each (and on reconnecting, as they may have missed one).

## Offline sync

What a device keeps so the account's playlists open without the server. It decides nothing
about downloads: a device downloads only the songs someone asks for (from
`/api/tracks/{id}/stream`, stored once per track id).

| Method | Path | Query | Returns |
| --- | --- | --- | --- |
| GET | `/api/sync/manifest` | `?library=1` also includes the account's whole library | `SyncManifest` |

```jsonc
SyncManifest {
  "playlists": [{ "id": 3, "name": "Road trip", "updatedAt": 1758000000000,
                  "trackIds": [12, 7, 40] }],       // playlist order
  "tracks": [Track],              // each track the playlists reference, once — the same objects
                                  // GET /api/playlists/{id} returns, `missing` included
  "libraryTrackIds": [40, 12, 9]  // only with ?library=1: every track in the account's library
                                  // whose file is present, newest first; their Track objects
                                  // are in `tracks` too
}
```

- Only the caller's own playlists, as in `GET /api/playlists`.
- One answer for everything, at a fixed handful of queries however many playlists and tracks
  there are.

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
1. Query `"<artist> <title>"` against the YouTube Music catalogue (song results) and plain
   YouTube (`ytsearch`, `MOUSA_MATCH_CANDIDATES`, default 8) in parallel; catalogue results
   first, deduplicated by videoId. If both are empty, retry as `"<title> <artist>"`.
2. Score every candidate (normalization keeps letters of every script and folds Greek and
   Cyrillic onto Latin):
   - title token overlap (weight 0.45) and artist overlap (0.25; the primary artist carries
     70% of it),
   - `+0.25` for a catalogue song or an official `<Artist> - Topic` channel of the right
     artist (never when the reference artist is empty),
   - duration within ±4s → `+0.30`; within ±10s → `+0.15`; beyond ±25s → reject,
   - junk words in the raw candidate title (`cover`, `karaoke`, `live`, `remix`, `sped up`,
     `slowed`, `nightcore`, `8d`, `performance`, `session`, `drumless`, `acoustic`, …),
     unless the reference title or album contains them: `-0.30`, and the confidence is
     capped at `0.55` so the candidate is never auto-matched,
   - each bracketed qualifier absent from the reference (up to two): `-0.15`; packaging
     words (`official`, `video`, `lyrics`, `remastered`, `explicit`, …) are free,
   - covering less than half the reference title caps confidence at `0.5`.
3. Rank on the uncapped score. `confidence >= 0.6` → `matched`. Otherwise retain
   `alternatives` and mark `ambiguous` (the UI lets the user pick a different candidate
   and then download it).

The preview also reports `via` (`api | embed | pasted`), `truncated` and `truncatedReason`
(why the list stops short and how to get the rest). These two endpoints match the whole list
inside the request, which suits up to ~100 tracks; anything longer belongs in an import job.

## Import jobs (whole playlists)

A whole playlist — hundreds or thousands of tracks — imported as a persistent background
job that matches it a batch at a time. Matching costs about two YouTube searches per track
and YouTube rate-limits per IP, so it cannot happen inside one request. Jobs are per
account: another account's job id is `404 not_found`, for every action.

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| POST | `/api/import/jobs` | `{"url":"https://open.spotify.com/playlist/XXXX"}` (playlist, album or track link) or `{"text":"<Exportify CSV / JSON>","name":"My list"}` or `{"likedSongs":true}` (needs Connect Spotify); `name` is optional with any of them | `201 {"job":ImportJob}`; `200 {"job":ImportJob}` when the caller already has an active (`running`/`waiting`/`paused`) job for the same source; `200 {"job":ImportJob,"added":30,"upgraded":true}` when the caller's latest active or `done` job for that link is `truncated` with `via: "embed"` and the list can now be read in full (Connect Spotify, a playlist the account owns or collaborates on): the missing positions are appended to that job as with `…/extend`, it takes `via: "api"`, `truncated` clears, and a `done` job carries on |
| GET | `/api/import/jobs` | – | `{"jobs":[ImportJob]}` newest first — summaries only, never tracks |
| GET | `/api/import/jobs/{id}` | `?tracks=review\|all\|failed&offset=0&limit=200` (`limit` 1..500) | `{"job":ImportJob,"tracks":[ImportJobTrack],"tracksTotal":2}` — in source order; `review` (default) = `ambiguous` + `unmatched`, `failed` = matched tracks whose download failed |
| POST | `/api/import/jobs/{id}/pause` | – | `{"job":ImportJob}` — no new batches; queued downloads carry on and still get placed |
| POST | `/api/import/jobs/{id}/resume` | – | `{"job":ImportJob}` — a `paused`, `waiting` (skips the pause or rate-limit backoff) or `error` job carries on at once; others are unchanged |
| POST | `/api/import/jobs/{id}/cancel` | – | `{"job":ImportJob}` — stops matching for good; downloads already queued still finish and get placed |
| POST | `/api/import/jobs/{id}/pick` | `{"position":3,"videoId":"a5uQMwRMHcs"}` (one of the track's candidates, or any other video) or `{"position":3,"skip":true}` | `{"job":ImportJob,"track":ImportJobTrack}` — queues/places that video at its position (picking again replaces an earlier choice, in the playlist too; the old choice goes back to `alternatives`), or skips the track |
| POST | `/api/import/jobs/{id}/extend` | `{"text":"<Exportify CSV / JSON of the same playlist>"}` | `{"job":ImportJob,"added":3}` — rows at positions ≥ the current `total` are appended and matched; clears `truncated`; a `done`, `canceled` or `error` job carries on (a `paused` one stays paused) |
| DELETE | `/api/import/jobs/{id}` | – | `{"deleted":true}` for a `done`, `canceled` or `error` job; the playlist stays |

Errors: `400 invalid_link` (not a Spotify link, or one Spotify cannot show), `400
empty_playlist` (no tracks could be read), `400 invalid_body`, `400 invalid_field` (a bad
`tracks` filter, a position the job does not have, a malformed `videoId`, or an `extend` list
whose first tracks are not this playlist's), `400 spotify_not_connected` (Liked Songs without
Connect Spotify, or access was revoked: the message says to reconnect), `403 not_allowlisted`
and `502 spotify_error` (Spotify refused or failed while reading as the connected account),
`404 not_found`, `409 job_active` (DELETE of a `running`/`waiting`/`paused` job).

```jsonc
ImportJob {
  "id": 7,
  "playlistId": 12,                 // the mousa playlist being filled (created, or the caller's playlist
                                    // already linked to the same sourceUrl; a pasted list always gets its own)
  "name": "Road trip",
  "source": "spotify | liked | pasted",  // pasted = Exportify CSV / JSON text
  "via": "api | embed | pasted",         // how the track list was read
  "sourceUrl": "https://open.spotify.com/playlist/XXXX | null",
  "status": "running | waiting | paused | done | canceled | error",
  "total": 1500,                    // tracks in the source list (known so far)
  "processed": 300,                 // tracks matched so far — the cursor; each batch advances it by ≤ batchSize
  "batchSize": 100,                 // MOUSA_IMPORT_BATCH_SIZE when the job was created
  "counts": {
    "matched": 280,                 // matched to a YouTube video (download queued or done)
    "alreadyInLibrary": 6,
    "review": 9,                    // ambiguous: candidates exist, needs a human pick
    "unmatched": 5,                 // nothing usable found
    "skipped": 0,                   // the user chose to skip
    "placed": 240                   // now actually in the playlist
  },
  "pendingDownloads": 46,           // this job's downloads still queued or running
  "downloadsFailed": 0,             // matched tracks whose download failed or was canceled
  "truncated": false,               // the source only gave part of the list (embed: first 100)
  "truncatedReason": "string | null",   // why, and how to get the rest
  "nextBatchAt": 1758000000000,     // when the next batch may start (pause / backoff), or null
  "waitingReason": "string | null", // why it is "waiting"
  "error": "string | null",
  "createdAt": 1758000000000, "updatedAt": 1758000000000, "finishedAt": null
}
ImportJobTrack {
  "position": 0,                    // 0-based position in the source list (= playlist order)
  "title": "Bass Persuades", "artist": "Miley Cyrus", "album": "string|null", "durationMs": 202460,
  "status": "pending | matched | already-in-library | ambiguous | unmatched | skipped",
  "confidence": 0.93,
  "match": SearchResult | null,
  "alternatives": [SearchResult],
  "trackId": "int | null",          // the library track, once it exists
  "placed": true,                   // in the playlist yet
  "downloadError": "string | null"  // why a matched track never arrived; pick it again to retry
}
```

Statuses: `running` — a batch is being matched, or nothing is left to match and the last
downloads are arriving (`pendingDownloads`); `waiting` — more to match, but the next batch is
held (`waitingReason`: the pause between batches, the download backlog, a rate-limit backoff,
yt-dlp being unavailable, another job's batch); `paused`; `done`; `canceled`; `error` (its
playlist was deleted, or a batch crashed: `error` says which; `resume` retries).

Behaviour the implementation must follow:
- `POST /api/import/jobs` reads the whole source list synchronously (API pages, one embed
  fetch, or the pasted text), creates or reuses the playlist, stores every track as `pending`
  and returns. Matching happens in the background; clients poll the job.
- One batch at a time across the whole server (YouTube limits are per IP); runnable jobs are
  served round-robin, oldest first — except that the import of a playlist someone is playing
  goes first.
- A batch is the next ≤ `batchSize` pending positions, in order, matched like
  `POST /api/import/spotify` (same matcher, same metadata hints for the downloaded files).
  A track with the title and artist of one another import already settled (any job, any
  account, a pick included) and a length within 4 s of it takes that match instead of a new
  search while its audio is in the library or still downloading: a song two lists share is
  downloaded once and placed in both.
- A job's next batch starts only when **both** `MOUSA_IMPORT_PAUSE_MS` (default 15 000) has
  passed since its last batch **and** fewer than `batchSize / 2` of its downloads are still
  pending, so it matches the next 100 while the previous 100 finish downloading.
- When a batch's searches mostly *fail* (HTTP 429, YouTube's bot check, no network) rather
  than come back empty, those tracks stay `pending` (the cursor does not move past them) and
  the job waits with exponential backoff — 1, 2, 4 … 30 min — and a `waitingReason` quoting
  the error (for the bot check it names `MOUSA_COOKIES`). A track whose searches fail on their
  own is retried at the front of the next batch, and becomes `unmatched` after three tries.
- Playlist order always follows the source order although downloads finish in any order: a
  track is placed once its audio is in the library, right after the nearest earlier track of
  the same job (for a playlist the job created: at index = the number of the job's placed
  tracks with a smaller position). `already-in-library` tracks are placed at once. Placement
  runs on every worker tick (about once a second) for every job, whatever its status. A
  track already in the playlist counts as placed; a placed track the user removes from the
  playlist is not put back.
- Everything is in the database: a restart resumes running jobs where they stopped.
- Linking a guest to an account moves the guest's jobs.
- A job is `done` when no position is `pending` and none of its downloads is; `review`
  items stay pickable after `done` (a pick reopens it until the pick lands).

## Connect Spotify

Each person signs in to their own Spotify account (Authorization Code + PKCE). Since
Spotify's February 2026 Web API changes this is the only way to read the whole track list of
a playlist — and only of playlists that person owns or collaborates on (others come back as
metadata without items, so they fall back to the public embed: first 100). It also reads
Liked Songs, which Spotify never publishes. Needs `SPOTIFY_CLIENT_ID`; the app's owner needs
Spotify Premium, and a development-mode app allows at most 5 users, each added under the
app's *User Management*.

| Method | Path | Returns |
| --- | --- | --- |
| GET | `/api/spotify/status` | `{"configured":true,"connected":true,"displayName":"Alice","spotifyUserId":"…","redirectUri":"https://…/api/spotify/callback","scopes":[…]}` — `configured` = `SPOTIFY_CLIENT_ID` is set; `redirectUri` = the exact URI to register in the Spotify dashboard |
| GET | `/api/spotify/connect` | `302` to `accounts.spotify.com/authorize`. A browser navigation: its errors redirect to `/?spotify_error=<code>` (`sign_in_required` for a guest or the server token alone, `not_configured`) instead of answering JSON. With `MOUSA_TOKEN` set, navigate with `?token=` |
| GET | `/api/spotify/callback` | Public (no session or token): the single-use OAuth `state` is the credential. Exchanges the code, stores the tokens server-side and redirects to `/?spotify=connected`, or `/?spotify_error=<code>`: `denied` (consent refused), `not_allowlisted` (that Spotify account is not under the app's User Management — Spotify answers 403), `state_mismatch` (unknown, used or older than 10 minutes), `exchange_failed` |
| DELETE | `/api/spotify/link` | `{"connected":false}` |
| GET | `/api/spotify/playlists` | `?offset=0&limit=50` (`limit` 1..50) → `{"playlists":[{id, name, url, owner, ownedByMe, collaborative, trackCount, imageUrl, fullImport}],"total":31,"likedSongs":{"trackCount":1234} \| null}` — `fullImport = ownedByMe \|\| collaborative` (others import their first 100); `400 spotify_not_connected` when not connected |

- Scopes: `playlist-read-private playlist-read-collaborative user-library-read`.
- Redirect URI: `${MOUSA_PUBLIC_URL || the origin the request came in on}/api/spotify/callback`
  (`X-Forwarded-Host`/`-Proto` from a proxy are honoured). Spotify requires https except for
  loopback IPs and refuses `localhost`, so `http://localhost:8787` becomes
  `http://127.0.0.1:8787/api/spotify/callback`; after the callback the browser is sent back to
  the origin it started from.
- The PKCE verifier and the state are kept server-side, bound to the mousa account that
  started the sign-in, single use, 10 minutes.
- Tokens never reach the browser or the log. An expiring access token is refreshed with the
  refresh-token grant (a rotated refresh token is stored); a `401` refreshes once and
  retries; a refused refresh means access was revoked: the link is dropped, so the account
  reads as disconnected and imports that need it answer `spotify_not_connected` ("reconnect
  Spotify").
- Reading: an owned or collaborative playlist → `/v1/playlists/{id}` + `/items?limit=100`
  following `next` (up to 10 000 tracks; past that, or when a page fails part-way, the job is
  `truncated` with a reason rather than silently short); any other playlist → the embed
  (first 100) with a `truncatedReason` saying to copy it into a playlist of one's own in
  Spotify, or to use *Add the rest* (`extend`) with an Exportify CSV; Liked Songs →
  `/v1/me/tracks?limit=50` pages; albums → `/v1/albums/{id}` + its track pages. Removed
  tracks, local files and podcast episodes are skipped.

## Player state (one queue per account, shared across that account's clients)

Every request belongs to an account: a session cookie, a device token, or the shared
`local` bucket when the caller presents nothing. Each account has its own queue, position,
volume, shuffle order and repeat mode, so two people do not fight over one transport.

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/player` | – | `PlayerState` |
| GET | `/api/player/events` | – (`?device=<id>&deviceName=<name>`: the device that opens it; see [Devices](#devices-one-plays)) | `text/event-stream`: `hello` (`{"build":"…"}`) and `state` (a `PlayerState`) on open, `state` on every change, `clock` (a `ClockFrame`) after 5s without a frame while playing, `devices` when a device opens or closes the player, `friends` when the account's friends or friend requests change, and `ping` every 15s (see below) |
| PUT | `/api/player/play` | `{"trackId":12}` or `{"trackIds":[1,2],"context":"playlist:3\|library\|search","startIndex":0}` or `{}` (resume); optional `"shuffle":true\|false` sets the shuffle mode in the same change, optional `"keepOrder":true` says `trackIds` are already in play order (shuffle keeps them so), optional `"queued":2` says that many `trackIds` right after the start are songs the user queued (they stay queued; the queue drawer's jump). Without `queued`, the songs already queued stay queued, right after the start | `PlayerState`; `400 invalid_field` for a `queued` that is not an integer ≥ 0 |
| PUT | `/api/player/pause` | – or `{"positionMs":41250}`: where the caller's audio stopped, taken only from the device that plays | `PlayerState` |
| PUT | `/api/player/toggle` | – or `{"positionMs":41250}` (as `pause`, when it pauses) | `PlayerState` |
| PUT | `/api/player/transfer` | `{}` (to the calling device, "Listen here") or `{"deviceId":"…"}` (a connected device), optional `"play":true` to resume as well, optional `"positionMs"`: where the caller's audio is when it is the device that plays (the new device starts there) | `PlayerState` with the new `activeDevice`; `404 device_not_found` for a device that is not connected; `400` without a device |
| PUT | `/api/player/seek` | `{"positionMs":42000}` | `PlayerState` |
| PUT | `/api/player/next` | – | `PlayerState` — a skip: ignores `repeat=one` |
| PUT | `/api/player/previous` | – (restarts the current item past its first 3s) or `{"skip":true}` (always the previous item: a swipe) | `PlayerState` |
| PUT | `/api/player/finished` | `{"trackId":12,"queueIndex":3}` — the client's audio for that item ended on its own | `PlayerState` — natural-end rules (see below); a no-op when that item is no longer current, or when it comes from a device that is not the one playing |
| POST | `/api/client-log` | `{"entries":[{"at":1762940000000,"msg":"advance from=1 reason=ended to=2 source=prefetch"}]}` — the calling device's playback log (at most 100 entries per request, 400 characters each; control characters are dropped) | `{"received":2}` — each entry is printed to the server's log as `[playback] <device name> (<id>) <ISO time> <msg>`; nothing is stored. `400 invalid_body` without an `entries` array. See docs/PLAYBACK.md |
| PUT | `/api/player/sync` | `{"sessionId":"uuid","trackId":12,"queueIndex":3,"positionMs":41250,"isPlaying":true}` — where this device's audio actually is; optional `"ifUpdatedAt":<updatedAt>` applies it only while the server still holds that state (a plain position correction must not undo a command given meanwhile) | `PlayerState`; `409 session_changed` / `queue_changed` / `track_unavailable` (see below) |
| PUT | `/api/player/volume` | `{"volume":0.65}` (0..1) | `PlayerState` |
| PUT | `/api/player/mute` | `{"muted":true}` | `PlayerState` — `volume` is preserved, so unmuting returns to the previous level |
| PUT | `/api/player/shuffle` | `{"enabled":true}` | `PlayerState` |
| PUT | `/api/player/repeat` | `{"mode":"off\|all\|one"}` | `PlayerState` |
| PUT | `/api/player/sleep` | `{"minutes":30}` (above 0, at most 1440), `{"afterTrack":true}` (the end of the current song) or `{"off":true}` | `PlayerState` — the sleep timer: the server pauses the player when it runs out, whichever device plays; one that runs out while paused is dropped |
| PUT | `/api/player/autoplay` | `{"enabled":true}` | `PlayerState` — on (the default), the queue never runs out: see *Autoplay* below |
| POST | `/api/player/queue` | `{"trackId":12}` ("Add to queue": after the songs queued before it) or `{"trackId":12,"next":true}` ("Play next": in front of them), or `{"trackIds":[12,13],"next":true}` for several in that order (a playlist added to the queue; ids the library does not know are passed over). Either way they are queued: they play right after the current item, ahead of the rest of the list (see *Queued songs* below) | `PlayerState`; `404 not_found` when no id is known; `400 queue_full` past 10 000 entries (nothing is added) |
| DELETE | `/api/player/queue/{index}` | – (`index` is a non-negative integer, else `400 invalid_field`; out of range is a no-op) | `PlayerState` |
| POST | `/api/player/queue/clear` | – empties the queue and stops; `{"keepCurrent":true}` keeps the loaded track as the only entry, playing on where it is (the queue drawer's *Clear*) | `PlayerState` |
| POST | `/api/player/queue/move` | `{"index":5,"before":2,"trackId":12}` — moves the entry at queue index 5 in front of the entry at index 2 in the **play order** (`"before":null`: after everything). Only upcoming entries move, and only among each other; `trackId` (optional) is the track the caller sees at `index`. Moved in front of a queued song it is queued from then on; further down the list it is not; in front of the first song after the queued ones it stays what it was, or is what `queued` (optional, `true`/`false`) says | `PlayerState` — under shuffle `playOrder` changes and `queue` stays, otherwise `queue` is reordered; the current item never moves. `400 invalid_field` for the current or a played entry; `409 queue_changed` when an index is gone or `trackId` no longer matches |
| POST | `/api/player/queue/sort` | `{"by":"title"}` — `by`: `title`, `artist`, `album`, `added`, `duration` or `reverse`; `desc` (optional, `true`/`false`) sets the direction; by default A–Z, shortest first, and newest first for `added`. Sorts the upcoming entries only, as Spotify's sort orders a list: artist goes album by album, album by disc and track number; ties keep their order. The queued songs are sorted among themselves and stay first | `PlayerState` — as for `move`: under shuffle `playOrder` changes, otherwise `queue`; the current item never moves. `400 invalid_field` for an unknown `by` |

```jsonc
PlayerState {
  "track": Track | null,
  "isPlaying": false,
  "positionMs": 0,                       // while playing: the position at the moment of emission
  "positionUpdatedAt": 1758000000000,   // while playing: the server clock at that same moment;
                                         // clients extrapolate positionMs + (now - positionUpdatedAt)
  "durationMs": 214000,
  "volume": 0.65,
  "muted": false,
  "shuffle": false,
  "repeat": "off",                       // off | all | one
  "autoplay": true,                      // more songs are appended when the last one starts
  "context": "playlist:3 | library | search | null",
  "queue": [QueueItem],                  // upcoming + current; the source of truth for "Up Next"
  "queueIndex": 0,
  "playOrder": [0, 3, 1, 2],             // queue indices in the order they play (identity without shuffle)
  "playOrderIndex": 0,                   // where the current item sits in playOrder; -1 when track is null
  "queued": [3, 1],                      // the songs the user queued, not started yet: queue indices in the
                                         // order they play, right after the current item ("Next in queue")
  "updatedAt": 1758000000000,            // monotonic per account, bumps only on a real change
  "pausedAway": false,                   // paused by the server: the device that played is gone (see the ticker)
  "sleepAt": null,                       // the sleep timer: when the music pauses (server clock), or null
  "sleepAfterTrack": false,              // …or that it pauses when the current song ends
  "sessionId": "uuid",                   // bumps when the queue is rebuilt
  "activeDevice": { "id": "…", "name": "iPhone" } | null, // the one device that plays the audio
  "devices": [{ "id": "…", "name": "Linux · Chrome" }]    // the account's devices with the player open
}

ClockFrame {                             // the `clock` event: the heartbeat, without the queue
  "updatedAt": 1758000000000,            // the state's own; a heartbeat is never a change
  "trackId": 12,                         // null with nothing loaded
  "queueIndex": 3,
  "isPlaying": true,
  "positionMs": 41250,                   // same reading as PlayerState: taken at positionUpdatedAt
  "positionUpdatedAt": 1758000041250,
  "durationMs": 214000
}
```

Events on `/api/player/events`:
- `event: hello` carries `{"build":"…"}` once when the stream opens: the web client the server
  hands out now. The web client reloads itself (at a quiet moment) when it runs another one — an
  installed app can stay open on an old bundle for days.
- `event: state` carries a full `PlayerState`: once when the stream opens, then on every change.
- `event: clock` carries a `ClockFrame`: while playing, after 5s without any other frame. It only
  moves the clock of the state a client holds — apply it when its `updatedAt` and `trackId` match
  that state; otherwise a `state` was missed and `GET /api/player` catches up. Leaving the queue
  out keeps the heartbeat small (a full state with a 1 000-track queue is most of a megabyte).
- `event: devices` carries the account's connected devices (`[{id, name}]`, as
  `PlayerState.devices`) whenever one opens or closes the player. It is not a state change:
  `updatedAt` does not move.
- `event: friends` with `data: {}` goes to both accounts when a friend request is sent, accepted,
  declined or cancelled, or a friendship ends: reload `GET /api/friends` (the clients badge the
  waiting requests). A client that reconnects should reload it anyway, as it may have missed one.
- `event: gifts` carries a `GiftEvent` (`{"type":"received|opened|reacted|unsent","giftId","by"}`)
  when something happens to a gift sent to or by the account; see "Song gifts".
- `event: ping` with `data: {"t":<server ms>}` every 15s. It is a real event, not an SSE comment,
  because `EventSource` hides comments from JavaScript: a client that has had neither a frame nor
  a ping for a while can tell the stream is dead and reconnect.
- Older clients that listen only for `state` keep working; they just get no heartbeat.

### Devices: one plays

Spotify Connect style: of all the devices signed in to an account, exactly one — the *active
device*, `PlayerState.activeDevice` — plays the audio. The others are remote controls: they show
the state and send commands, and stay silent (the web client holds no audio source on them and
never reports positions or track ends from them).

- A device names itself on every request with `X-Mousa-Device: <id>` (8–64 of `A-Za-z0-9_-`) and
  `X-Mousa-Device-Name: <percent-encoded name>`, and on the event stream with
  `?device=&deviceName=` (EventSource sends no custom headers). The web client keeps a random id
  in `localStorage` and derives the name from the browser ("iPhone", "Linux · Chrome").
- A play (`play` with or without tracks, `toggle` resuming) makes the caller the active device,
  unless another device is using it: playing, and connected (or disconnected less than 60 s ago — a
  network blip must not hand playback away); or paused less than 5 minutes ago with its event
  stream open right now. Then the command plays on that device, as a remote control would. A
  caller that names no device never claims. (The web client on a phone closes its stream when it
  goes to the background with nothing playing — iOS suspends it moments later — so play pressed
  elsewhere then plays there.)
- `PUT /api/player/transfer` moves playback ("Listen here", or a device picked from the list). The
  clock does not stop: the new device picks up where playback is — or, with `positionMs` from the
  device that played, where its audio was.
- `PUT /api/player/sync` and `PUT /api/player/finished` are taken only from the active device (or
  from a caller that names no device, or while the active device is gone): any other device has not
  heard yet that playback moved away from it, and its report would drag the clock about or skip what
  the active device plays. The state it gets back names the device that plays. `sync` with
  `isPlaying: true` while no device is the active one makes the reporter the active device; a device
  handing back what it played offline while another one played transfers to itself first.
- Remote controls send `play` and `pause`, not `toggle`: one that has not heard the latest state
  yet must not turn a "play" into a pause of the device that plays.
- `pause` / `toggle` accept the position the device that plays has reached: the server clock runs a
  little ahead of what is heard (it starts before the first bytes arrive), and pausing on the clock
  made every resume jump forward.

Behaviour the implementation must follow:
- The queue is server-side and ordered; `queueIndex` points at the current item. `track` is
  `null` (and `isPlaying` false) when nothing can play — the queue stays, and `queueIndex` then
  points at the top of the play order, which is where `play {}` starts.
- `shuffle=true` plays the queue in a shuffled order (a Fisher–Yates permutation, stored, so it
  is not re-shuffled per transition), headed by the item current when it was built, and
  `next`/`previous` walk that order. It is dealt afresh each time shuffle is turned on and by a
  new `play` with `trackIds` — which, under shuffle and without `startIndex`, starts on a random
  item; with `keepOrder` the order is the `trackIds`' own. Queue edits keep it in step: queued
  songs go right after the current item (in `playOrder`; in `queue` they go to the end), autoplay's picks go to the end,
  and a removal leaves the rest of the order as it was. `playOrder` lists only indices present in
  `queue`, and "Up Next" is `playOrder.slice(playOrderIndex + 1)`.
- Queued songs (Spotify's "Next in queue"): what `POST /api/player/queue` adds is listed in
  `queued` and plays right after the current item, ahead of the rest of the list, which then goes
  on where it was. They are entries of `queue` like any other, kept next in `playOrder` after every
  change: a queued entry that becomes current (or that playback moves past) leaves `queued`;
  going back (`previous`) keeps them next after the song gone back to; turning shuffle on deals
  the rest after them, turning it off moves them in after the current item in `queue`; autoplay
  appends after them; a new `play` with `trackIds` keeps them, right after its start, unless it
  says which of its own are queued (`queued`). With nothing loaded nothing is queued: adding to a
  stopped queue loads the first added song (paused) where play starts.
- Natural end (the ticker, 4s past `durationMs`, or `PUT /api/player/finished`; both apply the
  same rules): `repeat=one` restarts the item at 0; `repeat=all` advances and wraps; `repeat=off`
  advances, or at the end of the queue stops (`isPlaying=false`, position clamped to duration).
  `next` is a skip, so it advances even under `repeat=one`.
- Autoplay: with `autoplay` on and `repeat=off`, the moment the last item in the play order
  becomes current (however it got there), 10 more songs are appended (at the end of the play
  order under shuffle), so the end of the queue is never reached and the playing device knows
  what comes next ahead of time. They are picked at random from the library (songs on disk,
  not already queued, and not among the account's last 200 plays while there are others);
  `server/src/autoplay.ts` holds the picker. A pick that comes back empty stops as above.
- `/finished` is idempotent: when `trackId`/`queueIndex` no longer match the current item (the
  ticker or another client already moved on), when the player is paused, or when the same item's
  clock is still in its first half (it was already restarted by repeat), it changes nothing and
  returns the current state. Clients should report the end with it instead of calling `next`.
- The server runs a ticker (1s): while `isPlaying`, `positionMs` advances (and is reported
  clamped to `durationMs`); once the clock is 4s **past** `durationMs` it applies the natural-end
  rules. The grace is there because the server clock starts before any audio reaches a device,
  so it runs ahead of what is heard: a device playing the audio reports the real end with
  `/finished`, which applies at once, and the ticker only ends tracks whose end nobody reports. A client
  `seek` resets the anchor.
- The device that plays is gone — no event stream of its own for 60s: the ticker pauses the player
  where the music was when it left, with `pausedAway: true` in the state (gone again with the next
  change). A device that is playing all the same (back from a tunnel) must not take that for a
  pause: it goes on, and says so with `/sync` (`isPlaying: true`); its `/finished` is taken too.
  A client that names no device (`X-Mousa-Device`) is never missed, and its clock runs on.
- `/sync` makes the server clock follow a device: it re-anchors the clock to the audible position
  (the same item, after buffering), confirms an item the device advanced to by itself, and takes
  back the item and position a device reached while offline. It applies only to the queue it is
  about: `409 session_changed` when `sessionId` is no longer the account's, `409 queue_changed`
  when the queue does not hold `trackId` at `queueIndex`, `409 track_unavailable` when that
  track's file is not on the server — the device then takes the server's state. Otherwise it sets
  that item, `positionMs` (clamped to the track) and `isPlaying`, and broadcasts. A play is
  counted only when the item changes. Fields are checked strictly (`400 invalid_field`):
  `sessionId` a non-empty string, `trackId` a positive integer, `queueIndex` a non-negative
  integer, `positionMs` a finite number ≥ 0, `isPlaying` a boolean.
- `play {}` while already playing is a no-op (it does not re-anchor the clock). Resuming a track
  paused at its end goes on as if it had just ended, except that a finished queue starts again
  from the first item of the play order instead of stopping.
- Removing the current item behaves like skipping it: the next item in the play order takes over,
  keeping play/pause; with nothing after it the player stops (wraps under `repeat=all`).
- A queue holds at most 10 000 entries. A `play` with more `trackIds` keeps the 10 000 around
  `startIndex` (the chosen track stays current); ids the library does not know are dropped.
- Every mutating call broadcasts the new `PlayerState` to all `/api/player/events` subscribers.
  A call that changes nothing (pause while paused, the same volume, shuffle on twice) leaves
  `updatedAt` alone and broadcasts nothing, and `clock` heartbeats carry the existing `updatedAt`,
  so a client may drop any frame whose `updatedAt` is older than the one it holds.
- Missing local audio file → skip to the next queue item in play order (wrapping only under
  `repeat=all`) and record an error in the log.
- The `volume` field is ADVISORY: the server does not attenuate audio. Clients apply it
  (`HTMLAudioElement.volume` on web) and report changes back so
  the phone and the car stay in sync.
- `muted` is independent of `volume`: setting `volume` to `0` also sets `muted`, but muting
  via `/api/player/mute` leaves `volume` alone so unmuting restores the listener's level.

## Theme (per account)

The Theme page's storage: one look per account — the colour scheme and how a background image
shows — and the images the account uploaded for it. The web client draws it (`web/src/theme.ts`).

| Method | Path | Body / query | Response |
| --- | --- | --- | --- |
| GET | `/api/theme` | – | `{"theme": ThemeSettings \| null, "backgrounds": [ThemeBackground]}` — `null`: the default look |
| PUT | `/api/theme` | `ThemeSettings` | the same answer; `400 invalid_field` for a colour that is not `#rrggbb`, an unknown `fade`, a non-number, or a `background.id` that is not one of the account's own. `strength` is clamped to 0.05–1, `blur` to 0–30 |
| DELETE | `/api/theme` | – | the same answer — back to the default look (the images stay) |
| POST | `/api/theme/backgrounds` | the image itself as the body (JPEG, PNG or WebP, at most 8 MB; the client scales it down and re-encodes it first) | `201 {"background": ThemeBackground, "theme": …, "backgrounds": […]}`; `415 unsupported_image` for anything else (judged by the bytes, not the Content-Type — SVG is refused), `413 too_large`, `400 too_many_backgrounds` past 12 per account |
| GET | `/api/theme/backgrounds/{id}` | `?token=` like other images | the image, as the type it is, `Cache-Control: private, max-age=31536000, immutable` (a new upload gets a new id), `X-Content-Type-Options: nosniff`; `404` for another account's |
| DELETE | `/api/theme/backgrounds/{id}` | – | the theme answer; a theme that showed it goes on without a background |

```jsonc
ThemeSettings {
  "preset": "daylight",          // the preset the colours came from; null once edited by hand
  "colors": {                    // every one "#rrggbb"; the stylesheet mixes its other shades from these
    "bg": "#f6f6f4", "bgSoft": "#eeeeec", "bgRaised": "#eaeae8", "bgHover": "#e3e3e1", "line": "#dbdbda",
    "text": "#17171a", "textDim": "#555557", "accent": "#15803d", "danger": "#d4343a", "warn": "#a86400"
  },
  "background": { "id": "3f2a…" | null, "strength": 0.35, "blur": 0, "fade": "bottom" | "vignette" | "even" }
}
ThemeBackground { "id": "3f2a9c…", "type": "image/jpeg", "bytes": 412337, "createdAt": 1729690000000 }
```

A guest account's look moves to the account it signs in to (the theme only when that account
has none of its own; the images always), and `bun run seed:test --remove` deletes the files with
the account.

## Accounts

Authentication is [better-auth](https://better-auth.com), configured by the fleet's shared
package [`@cloud-np/auth`](https://github.com/cloud-np/core/tree/main/packages/auth) and
mounted at `/api/auth/*`, so its own routes (`sign-in/email`, `sign-in/social`,
`sign-in/anonymous`, `sign-out`, `get-session`, …) and those of the fleet's plugins (admin,
bearer, two-factor, email OTP) are available. What mousa makes of it:

- **Sign-up is closed.** `POST /api/auth/sign-up/email` answers
  `400 {"code":"EMAIL_PASSWORD_SIGN_UP_DISABLED"}` and creates nothing.
- **Email allowlist.** An account can only be created for `MOUSA_ALLOWED_EMAILS` ∪ the
  `MOUSA_SEED_USERS` emails (case-insensitive), an email the operator is creating
  (`MOUSA_SEED_USERS` at boot, `bun run seed:user`), a guest placeholder in guest mode only,
  and the dev test accounts outside production only (`MOUSA_PRODUCTION`). An email that
  already has an account counts as allowed. Any other creation — e.g. a first Google
  sign-in — is refused with `401 {"code":"EMAIL_NOT_ALLOWED"}`; the OAuth callback redirects
  back into the app with `?error=EMAIL_NOT_ALLOWED`.
- **Admins:** `MOUSA_ADMIN_EMAILS` (default: the first `MOUSA_SEED_USERS` email) get
  `role: "admin"` at boot, so they may use Better Auth's `/api/auth/admin/*` endpoints
  (e.g. `set-user-password`). There is no admin UI.
- **No email is sent** (no sender configured): password reset and one-time codes by email
  are unavailable. A signed-in account can set a new password itself with
  `POST /api/account/password` (no email and no current password; see the table below). The
  email-OTP endpoints answer as usual but nothing is delivered; outside
  production the code is printed to the server console, in production it is never logged.
- **Rate limiting** (Better Auth's): 3 attempts per 10 s per client on `/sign-in/*`
  (`429`, `X-Retry-After`), and others on the email endpoints. The client is the socket
  address, or the address a trusted proxy (127.0.0.1, `MOUSA_TRUSTED_PROXIES`) names last in
  `X-Forwarded-For`.
- **Bearer tokens:** the bearer plugin lets a cookie-less client use its session token as
  `Authorization: Bearer <token>` (sign-in responses carry it in `set-auth-token`). mousa's
  own tokens (device tokens, `MOUSA_TOKEN`) are never handed to it, and a request with a
  session cookie keeps that session whatever its `Authorization` header says.

Things worth knowing when calling it from a non-browser client:

- State-changing requests need an `Origin` header that matches a trusted origin.
  Without it better-auth answers `403`. Browsers send it automatically. Trusted are
  `http://localhost:<port>`, the server's LAN addresses, `MOUSA_PUBLIC_URL`,
  `MOUSA_EXTRA_ORIGINS` (a public name in `MOUSA_PUBLIC_URL`, such as one behind
  nginx-proxy-manager, is trusted as it is), and — with no configuration — any **same-origin** request made
  under a local name: the `Origin`'s host and port equal the request's `Host` (or the
  `X-Forwarded-Host`/`X-Forwarded-Proto` a reverse proxy such as `tailscale serve` adds),
  and that host is an IP literal, a single-label name (`cloudserver`), `*.ts.net`,
  `*.local`, `*.lan`, `*.home.arpa`, or one of the server's own names. So
  `http://cloudserver:8787`, `http://100.x.y.z:8787` and
  `https://cloudserver.<tailnet>.ts.net` (via `tailscale serve`) all work. Public domain
  names are deliberately not trusted this way (DNS rebinding); list them in
  `MOUSA_EXTRA_ORIGINS`. A refusal is `403 {"code":"INVALID_ORIGIN","message":…}`, and the
  message names the origin and `MOUSA_EXTRA_ORIGINS`.
- Session cookies carry `Secure` only when the request reached the server over https
  (directly, or per `X-Forwarded-Proto: https`), so they work over plain http on the LAN
  and the tailnet as well as behind a TLS proxy.
- **Sign-in required (the default):** `POST /api/auth/sign-in/anonymous` is refused with
  `403 {"code":"ANONYMOUS_SIGN_IN_DISABLED"}` and creates nothing — there are no guest
  accounts. `sign-in/email`, `sign-out` and `get-session` work as usual, with no session or
  `MOUSA_TOKEN` needed. An anonymous session left over from guest mode is treated as no
  account (`401 sign_in_required`).
- **Guest mode (`MOUSA_REQUIRE_LOGIN=0`):** the anonymous plugin mints a working account
  with no credentials. Signing in afterwards *links* it: the guest account's playlists,
  play counts, history and in-flight downloads (which still land in the playlists they
  were queued for) are transferred to the real account, and so is its queue unless the
  account already has a non-empty one.

Password accounts are created by the operator — the only way, with sign-up closed:
`MOUSA_SEED_USERS=email:password[,…]` creates the missing ones at boot (verified; an existing
account is never changed), and `bun run seed:user <email> <password> [name]` adds one later.
Both create them on the server (Better Auth's admin `createUser`). Accounts that existed
before the switch to `@cloud-np/auth` are marked verified once, since signing in with a
password now requires a verified email.

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/me` | – | `{ user, tokenAccess, tokenAccepted, signedIn, googleEnabled, signUpEnabled, requireLogin }`; open, so a client can learn its state before it holds any credential. `user` is `null` when the request carried only the server token (`tokenAccess: true`). `tokenAccepted`: the `MOUSA_TOKEN` gate would let this request through (always `true` without a server token) — the web app asks for the token before showing sign-in when it is `false`. `googleEnabled`: Google sign-in is configured; clients show "Continue with Google" only then. `signUpEnabled`: people may create their own account — always `false` (closed sign-up), so clients show no "Create account". `requireLogin`: show sign-in before anything else |
| GET | `/api/device-tokens` | – | `{ tokens: [{ id, label, createdAt, lastUsedAt }] }` — `id` is a display handle, never the secret |
| POST | `/api/device-tokens` | `{ "label": "lidarr" }` | `{ token, label, tokens }` — the token value is returned **once** |
| DELETE | `/api/device-tokens/{id}` | – | `{ deleted, tokens }` |
| POST | `/api/account/password` | `{ "newPassword": "…" }` | `{ changed: true }` — sets a new password for the signed-in account. No email and no current password: being signed in is the verification. 4–128 characters (`400 password_too_short` / `password_too_long`); a Google-only account has no password (`400 no_password_account`). A session cookie or a device token both work |

Creating and listing device tokens requires a real (non-anonymous) account, so a token is
always tied to something the user can see and revoke.

With `MOUSA_TOKEN` set, the token is the gate and accounts say who you are:
- A request must carry the server token **or** a device token (header or `?token=`).
- A session cookie, then a device token, decides the account. The server token on its
  own is nobody: with sign-in required (the default) it is refused,
  `401 sign_in_required`; in guest mode it maps to the shared anonymous `local` bucket —
  never to a real account — so it cannot read anyone's playlists or mint/revoke their
  device tokens (`403 account_required`).
- `GET /api/me` reports `user: null, tokenAccess: true` for it, so a browser holding the
  server token still signs in (or, in guest mode, starts its own guest session and can
  sign in to link it).

Both sign-in methods are available: `emailAndPassword` (classic password login, 4–128
characters, verified email required — seeded accounts are verified) and
`socialProviders.google` only when `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` are set, for
allowlisted emails only. `GET /api/me` reports
`googleEnabled`; the web app renders no Google button at all while it is `false`.

Auth URLs are derived from the host each request arrived on (restricted to the server's own
addresses), so the OAuth `redirect_uri` matches however the user reached the server — a
pinned `localhost` would send the callback to the *user's own* machine and break sign-in
from a phone or the car. `MOUSA_PUBLIC_URL` overrides this with one fixed origin, and an
unrecognised `Host` falls back to that same known origin rather than being trusted.
`X-Forwarded-Host`/`X-Forwarded-Proto` from a proxy are honoured, still restricted to
those addresses. Email sign-in works on any trusted origin above, but Google sign-in
under a name the server does not know it has (e.g. `cloudserver.<tailnet>.ts.net`)
needs that origin in `MOUSA_EXTRA_ORIGINS` (or `MOUSA_PUBLIC_URL`) so the `redirect_uri`
uses it.

`user_id` scoping applies to `playlists`, `play_history`, `user_track_plays`, `player_states`,
`downloads`, `device_tokens`, whole-playlist import jobs (`import_jobs`, with their tracks)
and the Connect Spotify link (`spotify_links`, plus sign-ins in flight in
`spotify_auth_states`). The music library (`tracks`) is shared: the audio files belong to the
machine.
