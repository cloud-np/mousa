# Playback on phones: the next song

The bug that kept coming back: on a phone (the installed app, screen off), a song ends and
the next one does not start. When someone opens the app, it looks like it is loading that song
and then plays it. Computers almost never do this. This page explains why it happened, the
rules the code follows so it doesn't happen again, and how to find out what went wrong if it
ever does.

## Why it happened

When a song ends, the device that plays picks the next one itself (`web/src/audio.ts`,
`advanceLocally`). It swaps the `<audio>` element's `src` and calls `play()` in the same
event, without waiting for the server. A phone gives a background app the least room at that
moment:

- **iOS** may suspend a page moments after its audio stops. A song that has to come over the
  network then may not load until the app is opened again. That is the "loading, then plays"
  people saw.
- **The reachability flag** (`web/src/connectivity.ts`) goes to "unreachable" on one slow
  health probe (4 s) or one `offline` event. A locked phone waking its radio and the tailnet
  easily takes that long, and the next probe can be up to a minute away. While the flag says
  unreachable, a song that is not on the device has no source (`web/src/sources.ts`, rule 4).
  So at the end of a song the engine found nothing to move on to, and stopped.

Downloaded songs never had the problem: their file is already open, and changing song needs
nothing but memory.

## The rules

1. **Changing song needs no network.** While a song plays, the next one is fetched whole into
   memory (`web/src/prefetch.ts`) and plays from there, like a download does. Anything that
   puts the network (or the server, or an `await`) between `ended` and `play()` brings the bug
   back.
2. **One place decides where a song plays from:** `web/src/sources.ts` (a ready copy, the
   stream, a download still to open, or nothing). The engine and the local transport both ask
   it, so a new kind of copy only has to be added there.
3. **The reachability flag is a hint, not a fact.** Near the end of a song it is checked again
   (`probeNearEnd`), and a copy in memory plays whatever the flag says.
4. **Every decision that can stop the music goes into the playback log.** If you add a new way
   to stop, skip or reload, log it with `logPlayback`.

`server/test/prefetch.test.ts` holds the regression test: the next song plays at the end of
the last one while the server is wrongly taken for out of reach.

## When it happens again: the playback log

Each device keeps a log of what its audio engine did, and why (`web/src/playback-log.ts`). It
is stored on the device and sent to the server as soon as the server can be reached: a few
seconds after something happens, and whenever the app comes back to the front. So after a
stop, opening the app is enough to send it. The server prints it:

```sh
docker logs mousa 2>&1 | grep '\[playback\]'            # every device
docker logs mousa 2>&1 | grep '\[playback\] iPhone'      # one device, by its name
```

On the device itself (Safari's Web Inspector, or the console): `copy(mousaPlaybackLog())`.

Each line is the device and the time on the device, then `event key=value …`. `[hidden]`
means the app was in the background (screen off), and `[offline: why]` means the server was
taken for out of reach then, and why.

| Event | Meaning |
| --- | --- |
| `ended track=` | the element reached the end of the song |
| `advance from= reason= to= source=` | moved on by itself; `source` is `prefetch` / `download` (memory, no network), `stream`, `stored` |
| `load track= from=` | a source set on the element (`none`: offline and not on the device) |
| `playing track= afterMs=` | sound started, this long after the source was set |
| `stop from= why=` | gave up: the end of the queue, a next song with no source here, or too many failures |
| `stuck …` / `error …` / `error-probe …` | no sound for a while, or the element failed, and what was done (`then=`) |
| `play-refused error=` | `play()` was rejected; `NotAllowedError` means the system wants a tap |
| `paused-by-system` | something else paused it (a call, headphones out) |
| `prefetch-ready` / `prefetch-failed` / `prefetch-gave-up` | the next song fetched into memory, or why not |
| `server-unreachable` / `server-reachable` / `probe-near-end` | the reachability flag changing, and the re-check near a song's end |
| `app-hidden` / `app-visible` | screen off or another app in front, and back |

What to look for: an `ended` followed by `advance … source=stream [hidden]` and a long gap
before `playing` means the next song was not in memory in time. Look for `prefetch-failed`
lines before it (a big FLAC on mobile data may not arrive within one song). A `stop … why="the
next song (…) has no source here" [offline: …]` means the flag was down and nothing was in
memory. A `play-refused error=NotAllowedError` means the system stopped the app from playing
without a tap.

If big files that don't arrive in time turn out to be the cause, the next step is having the
server send phones a smaller format (ffmpeg is already in the image). Only after that would a
native app (a native player that keeps the queue and buffers ahead itself) be worth what it
costs.
