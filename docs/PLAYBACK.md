# Playback on phones: the music stopping

The bug that kept coming back: on a phone (the installed app, screen off), the music stops. A
song ends and the next one does not start; or an earbud comes out, goes back in, and nothing
plays. When someone opens the app, it looks like it is loading that song and then plays it.
Computers almost never do this. This page explains why it happened, the rules the code follows
so it doesn't happen again, and how to find out what went wrong if it ever does.

## Why it happened

### The next song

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

Fetching the next song ahead (rule 1) fixed the common case and left three holes:

- **One song ahead is one song's worth of time.** A phone is without the server for a minute or
  two many times a day: a lift, a tunnel, leaving the house (Wi-Fi to mobile data, the tailnet
  reconnecting). The song in memory played, and at its end nothing else was there.
- **The fetch gave up.** After five failed attempts (about two minutes) the next song was left
  to stream after all, at the end of the song. Every time the reachability flag fell, a fetch
  that was still coming in was thrown away and started again from nothing.
- **A stop was a stop for good.** With nothing to move on to, the engine paused. Nothing
  started the music again when the network came back ten seconds later: someone had to take
  the phone out and press play.

### The system pausing and resuming (earbuds, calls)

The system pauses the audio by itself: an earbud taken out, a call, Siri, another app's sound.
The engine tells a pause of the system's from its own by counting the pauses it asked for.
That count was wrong after the first tap (and after another device took playback over): a new
source on the `<audio>` element drops the events it still had to deliver, the count was never
taken back down, and the next pause the system made looked like the engine's own. It was not
passed on. The server went on "playing", and its next heartbeat started the music again, or
tried to and was refused in the background.

The other half: when the system resumes by itself what it paused (the call ended, the earbud is
back in), the state still said "paused". The next frame from the server, saying "paused" as
well, stopped the music a moment after it had come back.

### Skipping on a slow link: the song jumping back

Ten presses of "next" on a phone's slow link, and the player ended on some other song, went to a
downloaded one and back, and took a long while to play. A phone's link is one queue, and:

- **Every song skipped past filled it.** Each was streamed as fast as it went, so megabytes of
  songs nobody would hear sat in the proxy's send queue, in front of the wanted song and of every
  command. The song after the wanted one was fetched ahead before the wanted one had started.
- **The cover inside an m4a costs 2 MB.** Chrome takes it for a picture stream it cannot read and
  reads on for 2 MB before it plays a note: 7 s at 2.5 Mbit/s.
- **Slow was taken for offline.** The health probe waited in the same queue for more than 4 s, so
  the app gave the song up for a downloaded one, and ran each "next" that had timed out once more.
- **Late answers were followed.** The server's answer to a press five songs ago is newer than what
  the player held, and took it back to that song.

## The rules

1. **Changing song needs no network.** While a song plays, the two after it are fetched whole
   into memory (`web/src/prefetch.ts`) and play from there, like a download does. Two, so that
   a minute without the server is covered. A fetch that fails is tried again for as long as
   the song is still coming up, and goes on from the bytes it already has. Anything that puts
   the network (or the server, or an `await`) between `ended` and `play()` brings the bug back.
2. **One place decides where a song plays from:** `web/src/sources.ts` (a ready copy, the
   stream, a download still to open, or nothing). The engine and the local transport both ask
   it, so a new kind of copy only has to be added there.
3. **The reachability flag is a hint, not a fact.** While a song plays without the server it is
   checked again (`probeWhilePlaying`: every 15 s while the next song is not on the device, and
   near the end of the song), and a copy in memory plays whatever the flag says. At the end of a
   song, a next song that is not on the device has its stream asked for all the same, in the
   same task (`strandedAction`: `try`).
4. **The network being away never ends the music.** A song that cannot play only because the
   server is out of reach is waited on (`waitForServer`): the state still says playing, the
   strip at the top says the music goes on by itself, and the song starts where it stopped when
   the server answers (the flag flipping, a probe every 10 s, play pressed). Pause ends the
   wait; after 15 minutes the engine stops after all. Only the end of the queue, a pause, or
   files that are really broken stop playback.
5. **The system's pause and resume are the user's.** A pause the engine did not ask for is
   passed on to the server (`notePausedBySystem`), and so is the element starting again by
   itself (`noteResumedBySystem`). The count that tells them apart (`ownPauses`) goes back to
   zero with every new source. A call often takes the network with it, so the server is told
   until it has heard (`tellServer`: one request at a time, the last word wins), frames that say
   otherwise are old news until then (`isStale`), and with the server out of reach the pause or
   resume is handed back like any other (`hasUnconfirmedIntent`). A paused song whose stream
   breaks off stays paused, on that song: the network never starts music, either.
6. **The song last chosen is the one that plays.** Until the server confirms it, frames showing a
   song already left (`Advance.passed`), or a list started before the last one (`startTrackId`),
   are old news. The server is told where the presses landed (`tellStep`: `PUT /sync`, one at a
   time, the last one wins), never "one further": that cannot be sent twice.
7. **The wanted song has the link to itself.** Songs passed in quick presses are not streamed
   (`settle`), nothing is fetched ahead until the current one sounds (`songSounds`), and the
   server sends a song at a pace (`?pace=1`, `server/src/ranges.ts`) with its cover hidden
   (`server/src/audio-head.ts`). A stream sent faster than it is needed cannot be taken back.
8. **Slow is not offline.** Anything arriving from the server counts as its answer (`noteHeard`),
   and a song whose bytes are coming, or that waits on a clogged link, is not given up on.
9. **Every decision that can stop the music goes into the playback log.** If you add a new way
   to stop, skip, wait or reload, log it with `logPlayback`.

The regression tests: `server/test/prefetch.test.ts` (the songs fetched ahead play at the end
of a song while the server is wrongly taken for out of reach; a failed fetch is tried again and
resumed), `server/test/audio-policy.test.ts` (`strandedAction`, `watchdogVerdict`),
`server/test/interruptions.test.ts` (calls, the network going with them, and skipping on a slow
link), `server/test/ranges.test.ts` (the pace and the hidden cover), `server/test/slow-link.test.ts`
(skipping through songs in a real browser on a 2.5 Mbit/s link: run it after any change to
playback, streaming or the reachability flag), and the
`interruptions` section of `bun run e2e`, in a real browser: the system pausing and resuming,
and the network going away at the end of a song.

What the web app cannot do: on iOS a page whose audio has gone silent in the background is
suspended after a while, and then none of this runs. A wait that outlasts that is picked up
when the app is opened: the music starts without a press.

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
| `advance from= reason= to= source=` | moved on by itself; `source` is `prefetch` / `download` (memory, no network), `stream`, `stored`. `untried=true`: the stream was asked for although the server was taken for out of reach |
| `load track= from=` | a source set on the element (`none`: offline and not on the device) |
| `playing track= afterMs=` | sound started, this long after the source was set |
| `wait track= atMs= why=` / `wait-over track= why= afterMs=` | the song cannot play without the server: holding on it, and the server answering again (`afterMs`: how long the music was silent) |
| `stop from= why=` | gave up: the end of the queue, too many failures, or the server out of reach for 15 minutes |
| `stuck …` / `error …` / `error-probe …` | no sound for a while, or the element failed, and what was done (`then=`) |
| `play-refused error=` | `play()` was rejected; `NotAllowedError` means the system wants a tap |
| `paused-by-system` / `resumed-by-system` | something else paused it (a call, headphones out), and started it again |
| `sleep` | the sleep timer's "end of this song": stopped there |
| `reclaimed` | the server had paused because this device's stream was gone for a minute; the music never stopped here, and the server was told so |
| `prefetch-ready` / `prefetch-failed` / `prefetch-gave-up` | a coming song fetched into memory (`resumedAt=`: it went on from that byte), a failed attempt (`keptBytes=` are kept for the next one), or a file that cannot be held (gone, too big) |
| `server-unreachable` / `server-reachable` / `probe-near-end` | the reachability flag changing, and the re-check near a song's end |
| `app-hidden` / `app-visible` | screen off or another app in front, and back |

What to look for: an `ended` followed by `advance … source=stream [hidden]` and a long gap
before `playing` means the next song was not in memory in time. Look for `prefetch-failed`
lines before it (a big FLAC on mobile data may not arrive within one song). A `wait` with a
`wait-over` minutes later, or none at all, means the phone had no server for longer than the
songs in memory lasted; `afterMs` says how long the silence was, and a `wait` followed by
`app-visible` and then `wait-over` means the page was suspended until someone opened it. A
`play-refused error=NotAllowedError` means the system stopped the app from playing without a
tap. A `paused-by-system` with no `resumed-by-system` or `playing` after it is a pause nobody
took back: the earbud stayed out.

If big files that don't arrive in time turn out to be the cause, the next step is having the
server send phones a smaller format (ffmpeg is already in the image). Only after that would a
native app (a native player that keeps the queue and buffers ahead itself) be worth what it
costs.
