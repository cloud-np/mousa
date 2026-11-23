package dev.mousa.automotive.playback

import android.content.Context
import android.net.Uri
import android.os.SystemClock
import android.util.Log
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.ApiException
import dev.mousa.automotive.data.Device
import dev.mousa.automotive.data.MousaApi
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.data.QueueItem
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.offline.Offline
import dev.mousa.automotive.ui.Toasts
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import java.io.File
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.abs

/**
 * Owns the one ExoPlayer, and the [sessionPlayer] the media session (Android Auto, the
 * notification, the lock screen, steering-wheel buttons) drives.
 *
 * The server owns playback, as for the web client:
 * - [applyState] mirrors the server's state onto ExoPlayer: the queue in play order, the
 *   current item, play/pause. Audio comes out of this phone only while the server names it
 *   the active device; otherwise the player holds the queue paused, so the car still shows
 *   what plays elsewhere, and play moves playback here.
 * - What the user presses reaches [sessionPlayer], which turns it into server calls instead
 *   of acting on ExoPlayer. The reply comes back through [applyState].
 * - What only ExoPlayer knows goes to the server: a song that ended on its own
 *   (`/finished`), where the audio really is once it plays (`/sync`), and a pause the
 *   system imposed (headphones unplugged, another app took the audio).
 *
 * With the server out of reach ([Offline.serverReachable] false) the phone drives itself (web
 * local-player.ts): play/pause/next/previous act on ExoPlayer, skipping songs that are not
 * downloaded, and what happened is handed back through `/sync` (or `/play`) when the server
 * answers again. Downloaded songs play from their file ([Offline.localFile]) whatever the mode.
 *
 * Presses on the phone that plays act on ExoPlayer at once and go to the server alongside
 * ([pressPlay], [pressPause], [pressNext], [pressPrevious], [seek], [setVolume]), as the web
 * client's do; the server's answer then names what is already heard. And a state is not a
 * reason to move a playing ExoPlayer: only one that moved playback (a seek, another song,
 * play/pause, by anyone) is followed (web audio-policy.ts driftAction). Before, every state
 * seeked the player to the server's clock, which runs ahead of the audio while a song buffers:
 * the music and the seek bar jumped back and forth.
 */
@OptIn(UnstableApi::class)
object PlayerHolder {

    private var appContext: Context? = null
    private var container: AppContainer? = null
    private var exoPlayer: ExoPlayer? = null
    private var forwarding: Player? = null

    /** The last state applied. */
    private var lastState: PlayerState? = null

    /** True while [applyState] changes the player: those changes are not the user's. */
    private var applying = false

    /**
     * ExoPlayer moved on to the next song by itself and the server has not heard yet:
     * until it has (or a few seconds pass), a state still naming the old item must not drag
     * the player back to it.
     */
    private var pendingFinish: Pair<Int, Long>? = null

    /** Songs skipped in a row because they would not play; reset by one that plays. */
    private var errorSkips = 0

    /** Network errors on the current song retried in place before it is given up on; reset by one that plays. */
    private var errorRetries = 0
    private var retryJob: Job? = null

    /** What this phone last told the server with `/sync`: its echo must not seek the player back. */
    private class Sent(val trackId: Long, val queueIndex: Int, val isPlaying: Boolean, val positionMs: Long, val at: Long)

    private var lastSent: Sent? = null
    private var lastReportAt = 0L

    /** The user moved the position here: (target, until). States that don't show it yet leave the player alone. */
    private var seekHold: Pair<Long, Long>? = null

    /** The user set the volume here: (level, until). States that don't show it yet leave the player alone. */
    private var volumeHold: Pair<Float, Long>? = null

    private val _buffering = MutableStateFlow(false)

    /** The phone should be playing and waits for audio (a song loading): the UI shows it is on its way. */
    val buffering: StateFlow<Boolean> = _buffering.asStateFlow()

    // ---- offline mode (see the class comment)

    /** True while the phone drives itself because the server can't be reached. */
    @Volatile
    private var localMode = false

    /** Something was played, paused, skipped here since local mode began: worth handing back. */
    private var localDirty = false

    /** A queue made up here offline ([playLocal]): handed back as a new queue, never synced into the server's. */
    private var localQueue: List<QueueItem>? = null

    private var reconcileJob: Job? = null
    private var snapshotJob: Job? = null
    private var watching = false

    private val snapshotJson = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = true }

    /** Log lines written with the server out of reach, sent once it answers. */
    private val pendingLogs = ArrayDeque<String>()

    fun attach(context: Context, container: AppContainer) {
        appContext = context.applicationContext
        this.container = container
        Offline.attach(context)
        if (watching) return
        watching = true
        container.appScope.launch(Dispatchers.Main) {
            Offline.serverReachable.collect { onReachability(it) }
        }
        container.appScope.launch(Dispatchers.Main) {
            // a download finished: the songs coming up play from their file, not the stream
            Offline.downloaded.collect { refreshLocalItems() }
        }
        container.appScope.launch(Dispatchers.Main) {
            // local mode with the server answering (a press went local while the flag still said
            // reachable, a hand-back that failed): never stay on the phone's own longer than this
            while (true) {
                delay(WATCHDOG_MS)
                if (localMode && Offline.serverReachable.value) reconcile()
            }
        }
    }

    fun get(context: Context): ExoPlayer {
        exoPlayer?.let { return it }
        appContext = context.applicationContext

        val player = ExoPlayer.Builder(context.applicationContext).build()
        player.setAudioAttributes(
            AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                .build(),
            /* handleAudioFocus = */ true,
        )
        player.setHandleAudioBecomingNoisy(true)
        player.setWakeMode(C.WAKE_MODE_NETWORK)
        player.addListener(ReportingListener(player))
        exoPlayer = player
        return player
    }

    val current: ExoPlayer? get() = exoPlayer

    /** The player the MediaSession wraps: user commands become server calls. */
    fun sessionPlayer(context: Context): Player {
        forwarding?.let { return it }
        return ServerControlledPlayer(get(context)).also { forwarding = it }
    }

    private fun isActive(state: PlayerState?): Boolean {
        val c = container ?: return false
        return localMode || state?.activeDevice?.id == c.settings.deviceId
    }

    fun log(message: String) {
        Log.i("mousa", message)
        val c = container ?: return
        if (!Offline.serverReachable.value) {
            keepLog(message)
            return
        }
        c.appScope.launch { runCatching { c.api.clientLog(message) }.onFailure { keepLog(message) } }
    }

    /** Written while the server is out of reach: stamped now, sent when it answers (the web client's playback log). */
    private fun keepLog(message: String) {
        val stamp = SimpleDateFormat("HH:mm:ss", Locale.US).format(Date())
        synchronized(pendingLogs) {
            pendingLogs.addLast("[offline $stamp] $message")
            while (pendingLogs.size > 200) pendingLogs.removeFirst()
        }
    }

    private fun flushLogs() {
        val c = container ?: return
        val lines = synchronized(pendingLogs) { pendingLogs.toList().also { pendingLogs.clear() } }
        if (lines.isEmpty()) return
        c.appScope.launch { for (line in lines) runCatching { c.api.clientLog(line) } }
    }

    // ------------------------------------------------------------ server -> player

    /** Mirror server state onto the player. Must be called on the main thread. */
    fun applyState(state: PlayerState) {
        val context = appContext ?: return
        val c = container ?: return
        val player = get(context)
        // the phone drives itself: the server's states wait (reconcile takes them back)
        if (localMode) return
        val previous = lastState
        lastState = state
        saveSnapshot(state)
        val active = isActive(state)
        val now = System.currentTimeMillis()
        val newUpdate = previous == null || previous.updatedAt != state.updatedAt
        // what this state means for the position: someone moved playback (follow it), or only
        // something beside it changed and the server's clock ran on (the playing phone knows better)
        val moved = newUpdate && !isOwnEcho(state) && playbackMoved(previous, state, now)

        pendingFinish?.let { (queueIndex, deadline) ->
            if (state.queueIndex != queueIndex || SystemClock.elapsedRealtime() > deadline) pendingFinish = null
        }

        applying = true
        try {
            player.repeatMode = when (state.repeat) {
                "one" -> Player.REPEAT_MODE_ONE
                "all" -> Player.REPEAT_MODE_ALL
                else -> Player.REPEAT_MODE_OFF
            }
            applyVolume(player, state)

            val (items, current) = state.itemsInPlayOrder()
            if (state.track == null || items.isEmpty() || current < 0) {
                if (player.mediaItemCount > 0) {
                    player.stop()
                    player.clearMediaItems()
                }
                return
            }

            // the server still names the song ExoPlayer just left (it ended, or a press moved on): wait
            if (pendingFinish != null) return

            val wanted = items.map { mediaId(it) }
            val have = (0 until player.mediaItemCount).map { player.getMediaItemAt(it).mediaId }
            val expected = state.livePosition(now).coerceAtLeast(0)
            // a song loaded near its top starts at its top: the server's clock ran on while the
            // request and the first bytes were on their way, and following it clipped every intro
            // (web metadataSeekTarget)
            val startAt = if (expected < FRESH_START_MS) 0L else expected
            // paused from elsewhere while the music plays here: stop right where it is, and say
            // where that is (web audio.ts), rather than jump to the other device's idea of it
            val pauseInPlace = active && newUpdate && !state.isPlaying && previous?.isPlaying == true &&
                previous.track?.id == state.track.id && player.playWhenReady &&
                abs(player.currentPosition - state.positionMs) <= PAUSE_IN_PLACE_MS

            when {
                have == wanted -> {
                    if (player.currentMediaItemIndex != current) {
                        player.seekTo(current, startAt)
                    } else if (!pauseInPlace && shouldFollow(player, moved, expected)) {
                        player.seekTo(expected)
                    }
                }

                player.currentMediaItem?.mediaId == wanted[current] -> {
                    // Same song, different list around it (autoplay appended songs, a song
                    // was queued, shuffle changed): replace what is before and after it
                    // without touching it, so the music doesn't skip.
                    val at = player.currentMediaItemIndex
                    if (at + 1 < player.mediaItemCount) player.removeMediaItems(at + 1, player.mediaItemCount)
                    player.addMediaItems(items.subList(current + 1, items.size).map { mediaItem(c.api, it) })
                    if (at > 0) player.removeMediaItems(0, at)
                    player.addMediaItems(0, items.subList(0, current).map { mediaItem(c.api, it) })
                    if (!pauseInPlace && shouldFollow(player, moved, expected)) player.seekTo(expected)
                }

                else -> player.setMediaItems(items.map { mediaItem(c.api, it) }, current, startAt)
            }

            if (active) {
                if (player.playbackState == Player.STATE_IDLE) player.prepare()
                if (state.isPlaying) {
                    if (!player.playWhenReady) player.play()
                } else if (player.playWhenReady) {
                    player.pause()
                }
                // the audible phone is the truth about the position: put the server's clock right
                if (pauseInPlace && abs(player.currentPosition - state.positionMs) > DRIFT_TOLERANCE_MS / 3) {
                    reportPosition(player)
                } else if (!moved) {
                    reportDriftIfNeeded(player, expected)
                }
            } else if (player.playWhenReady) {
                // another device plays (or nothing does): this one stays silent
                player.pause()
            }
        } finally {
            applying = false
        }
    }

    /**
     * Whether the player should jump to the server's position [expectedMs]. A playing ExoPlayer
     * moves only for a state that moved playback; a paused one simply follows the clock. A seek
     * made here holds until the server shows it (or [HOLD_MS] passes), so a state sent before
     * it can't drag the player back.
     */
    private fun shouldFollow(player: ExoPlayer, moved: Boolean, expectedMs: Long): Boolean {
        if (abs(player.currentPosition - expectedMs) <= DRIFT_TOLERANCE_MS) return false
        seekHold?.let { (target, until) ->
            if (SystemClock.elapsedRealtime() < until && abs(expectedMs - target) > DRIFT_TOLERANCE_MS) return false
            seekHold = null
        }
        val trying = player.playWhenReady && player.playbackState != Player.STATE_ENDED
        return !trying || moved
    }

    /**
     * Whether [next] moved playback against what was held: another song, play/pause, or a clock
     * that jumped (a seek, a restart) — not only the server's clock running on while something
     * else changed (the volume, the queue around the song). web audio-policy.ts playbackMoved.
     */
    private fun playbackMoved(previous: PlayerState?, next: PlayerState, now: Long): Boolean {
        if (previous == null) return true
        if (previous.track?.id != next.track?.id || previous.isPlaying != next.isPlaying) return true
        return abs(next.livePosition(now) - previous.livePosition(now)) > DRIFT_TOLERANCE_MS
    }

    /** Whether [state] is this phone's own `/sync` coming back (web isOwnReportEcho). */
    private fun isOwnEcho(state: PlayerState): Boolean {
        val sent = lastSent ?: return false
        val since = SystemClock.elapsedRealtime() - sent.at
        if (since > OWN_ECHO_MS) return false
        if (state.track?.id != sent.trackId || state.queueIndex != sent.queueIndex || state.isPlaying != sent.isPlaying) return false
        val ahead = state.positionMs - sent.positionMs
        return ahead >= -DRIFT_TOLERANCE_MS && ahead <= (if (sent.isPlaying) since else 0) + DRIFT_TOLERANCE_MS
    }

    /** The phone plays and the server's clock is well off: tell it where the audio is (now and then). */
    private fun reportDriftIfNeeded(player: ExoPlayer, expectedMs: Long) {
        if (player.playbackState != Player.STATE_READY || !player.isPlaying) return
        if (abs(player.currentPosition - expectedMs) <= REPORT_DRIFT_MS) return
        if (SystemClock.elapsedRealtime() - lastReportAt < REPORT_EVERY_MS) return
        reportPosition(player)
    }

    /** `PUT /sync` with where ExoPlayer is: the server's clock follows the audio. */
    private fun reportPosition(player: ExoPlayer) {
        val c = container ?: return
        val state = lastState ?: return
        val (queueIndex, trackId) = player.currentMediaItem?.let { parseMediaId(it.mediaId) } ?: return
        val position = player.currentPosition.coerceAtLeast(0)
        val playing = player.playWhenReady && player.playbackState != Player.STATE_ENDED
        lastSent = Sent(trackId, queueIndex, playing, position, SystemClock.elapsedRealtime())
        lastReportAt = SystemClock.elapsedRealtime()
        c.appScope.launch {
            runCatching { c.playerSync.publish(c.api.sync(state, trackId, queueIndex, position, playing)) }
            // 409: the queue moved on meanwhile; the event stream brings the new state
        }
    }

    private fun applyVolume(player: ExoPlayer, state: PlayerState) {
        val target = if (state.muted) 0f else state.volume.coerceIn(0f, 1f)
        volumeHold?.let { (level, until) ->
            // the user's level, not yet in the server's state: keep it until it is (or a while passes)
            if (abs(target - level) > 0.01f && SystemClock.elapsedRealtime() < until) return
            volumeHold = null
        }
        if (abs(player.volume - target) > 0.01f) player.volume = target
    }

    // ------------------------------------------------------------ player -> server

    /** Listens to ExoPlayer itself: only what it does on its own is reported. */
    private class ReportingListener(private val player: ExoPlayer) : Player.Listener {

        /** Queue index + track id of the item that was current, for `/finished`. */
        private var currentRef: Pair<Int, Long>? = null

        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            val previous = currentRef
            currentRef = mediaItem?.let { parseMediaId(it.mediaId) }
            // another song: its own network errors get their own retries
            errorRetries = 0
            retryJob?.cancel()
            if (localMode) {
                if (!applying) onLocalTransition(player, mediaItem)
                return
            }
            if (applying || previous == null || !isActive(lastState)) return
            if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO) {
                pendingFinish = previous.first to SystemClock.elapsedRealtime() + PENDING_FINISH_MS
                reportFinished(previous)
            } else if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT) {
                reportFinished(previous)
            }
        }

        override fun onPlaybackStateChanged(playbackState: Int) {
            updateBuffering(player)
            if (playbackState == Player.STATE_READY) {
                errorSkips = 0
                errorRetries = 0
            }
            if (localMode) {
                // no autoplay offline: the queue simply ends
                if (playbackState == Player.STATE_ENDED) pushLocalState()
                return
            }
            // the last song of the queue ended (repeat off): the server stops, or autoplay goes on
            if (playbackState == Player.STATE_ENDED && !applying && isActive(lastState)) {
                currentRef?.let { reportFinished(it) }
            }
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            // the audio really started (after buffering): let the server clock follow it
            if (localMode) {
                localDirty = true
                pushLocalState()
                return
            }
            if (!isPlaying || !isActive(lastState)) return
            reportPosition(player)
        }

        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            updateBuffering(player)
            if (localMode) {
                localDirty = true
                pushLocalState()
                return
            }
            if (playWhenReady || applying || !isActive(lastState)) return
            if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY ||
                reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS
            ) {
                // the system paused us (headphones out, another app took the audio): tell the
                // server, or it would play on with nobody hearing it
                val position = player.currentPosition
                container?.playerSync?.command("Pause") { pause(position) }
            }
        }

        override fun onPlayerError(error: PlaybackException) {
            log("player error ${error.errorCodeName}: ${error.message}")
            if (localMode) {
                onLocalError(player, error)
                return
            }
            val network = isNetworkError(error)
            if (network) Offline.reportNetworkFailure()
            if (!isActive(lastState)) return
            if (network && errorRetries < MAX_ERROR_RETRIES) {
                // the stream dropped (a slow tailnet, a phone changing networks): load the same
                // song again where it stopped rather than skip it — the user picked this one
                errorRetries++
                val attempt = errorRetries
                retryJob?.cancel()
                retryJob = container?.appScope?.launch(Dispatchers.Main) {
                    delay(RETRY_DELAY_MS * attempt)
                    // offline mode took over meanwhile: it plays what is downloaded
                    if (localMode || player.playbackState != Player.STATE_IDLE || player.mediaItemCount == 0) return@launch
                    log("retrying the song after a network error (attempt $attempt)")
                    player.prepare()
                }
                return
            }
            val sync = container?.playerSync ?: return
            if (errorSkips < MAX_ERROR_SKIPS) {
                errorSkips++
                sync.command("Skip unplayable song") { next() }
            } else {
                // several in a row: the server or the network is gone, don't race through the queue
                sync.command("Pause after errors") { pause() }
            }
        }

        private fun isNetworkError(error: PlaybackException): Boolean {
            val status = (error.cause as? HttpDataSource.InvalidResponseCodeException)?.responseCode
            if (status != null) return status in 502..504
            return error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED ||
                error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT ||
                error.errorCode == PlaybackException.ERROR_CODE_IO_UNSPECIFIED ||
                error.errorCode == PlaybackException.ERROR_CODE_TIMEOUT ||
                error.cause is IOException && error.errorCode != PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND
        }

        private fun reportFinished(ref: Pair<Int, Long>) {
            if (localMode) return
            val (queueIndex, trackId) = ref
            container?.playerSync?.command("Finished") { finished(trackId, queueIndex) }
        }
    }

    /**
     * What the session (Android Auto, notification, lock screen, steering wheel) drives.
     * Transport commands go to the server; the reply moves ExoPlayer through [applyState].
     */
    private class ServerControlledPlayer(private val player: ExoPlayer) : ForwardingPlayer(player) {

        private fun sync() = container?.playerSync

        override fun play() {
            if (localMode) return localPlay(player)
            if (isActive(lastState)) {
                pressPlay()
            } else {
                // play pressed in the car: the music should come out of the car, so move it here
                sync()?.command("Play here") { playHere() }
            }
        }

        override fun pause() = pressPause()

        override fun setPlayWhenReady(playWhenReady: Boolean) {
            if (playWhenReady) play() else pause()
        }

        override fun stop() = pause()

        override fun seekToNext() = pressNext()

        override fun seekToNextMediaItem() = seekToNext()

        override fun seekToPrevious() = pressPrevious(skip = false)

        override fun seekToPreviousMediaItem() = seekToPrevious()

        override fun seekTo(positionMs: Long) = seek(positionMs)

        /**
         * A song picked in the car's queue (Android Auto's and Android Automotive's now-playing
         * queue list): jump to that queue entry on the server, as the app's queue screen does.
         */
        override fun seekTo(mediaItemIndex: Int, positionMs: Long) {
            if (mediaItemIndex == player.currentMediaItemIndex) {
                seekTo(if (positionMs == C.TIME_UNSET) 0 else positionMs)
                return
            }
            jumpTo(mediaItemIndex)
        }

        override fun seekToDefaultPosition(mediaItemIndex: Int) {
            if (mediaItemIndex == player.currentMediaItemIndex) seekTo(0) else jumpTo(mediaItemIndex)
        }

        private fun jumpTo(mediaItemIndex: Int) {
            if (mediaItemIndex !in 0 until player.mediaItemCount) return
            val queueIndex = parseMediaId(player.getMediaItemAt(mediaItemIndex).mediaId)?.first ?: return
            val c = container ?: return
            dev.mousa.automotive.feature.queue.jumpInQueue(c, queueIndex)
        }

        /**
         * Media3 sets the items [PlaybackService] resolved for a song chosen in the car. By
         * then the server's queue is already on the player (the state was applied first), and
         * setting it again would restart the song: only a different list goes through.
         */
        override fun setMediaItems(mediaItems: MutableList<MediaItem>, startIndex: Int, startPositionMs: Long) {
            if (sameAsPlayer(mediaItems)) return
            super.setMediaItems(mediaItems, startIndex, startPositionMs)
        }

        override fun setMediaItems(mediaItems: MutableList<MediaItem>, resetPosition: Boolean) {
            if (sameAsPlayer(mediaItems)) return
            super.setMediaItems(mediaItems, resetPosition)
        }

        override fun setMediaItems(mediaItems: MutableList<MediaItem>) {
            if (sameAsPlayer(mediaItems)) return
            super.setMediaItems(mediaItems)
        }

        private fun sameAsPlayer(mediaItems: List<MediaItem>): Boolean =
            mediaItems.isEmpty() ||
                mediaItems.map { it.mediaId } == (0 until player.mediaItemCount).map { player.getMediaItemAt(it).mediaId }

        override fun seekToDefaultPosition() {
            // Media3 sends this before play() on a queue that ended; the server's play
            // starts a finished queue again by itself
        }

        override fun getAvailableCommands(): Player.Commands =
            super.getAvailableCommands().buildUpon()
                .addAll(
                    Player.COMMAND_PLAY_PAUSE,
                    Player.COMMAND_SEEK_TO_NEXT,
                    Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
                    Player.COMMAND_SEEK_TO_PREVIOUS,
                    Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
                    // the car's queue list: picking a song jumps to it (see seekTo above)
                    Player.COMMAND_SEEK_TO_MEDIA_ITEM,
                    Player.COMMAND_SET_SHUFFLE_MODE,
                    Player.COMMAND_SET_REPEAT_MODE,
                )
                .build()

        override fun setShuffleModeEnabled(shuffleModeEnabled: Boolean) {
            sync()?.command("Shuffle") { setShuffle(shuffleModeEnabled) }
        }

        override fun setRepeatMode(repeatMode: Int) {
            val mode = when (repeatMode) {
                Player.REPEAT_MODE_ONE -> "one"
                Player.REPEAT_MODE_ALL -> "all"
                else -> "off"
            }
            sync()?.command("Repeat") { setRepeat(mode) }
        }

        override fun isCommandAvailable(command: Int): Boolean = availableCommands.contains(command)
    }

    // ------------------------------------------------------------ presses (the app, the car, the notification)

    /** This phone plays the audio: a press acts on ExoPlayer at once. */
    private fun playsHere(player: ExoPlayer?): Boolean =
        player != null && !localMode && isActive(lastState) && player.mediaItemCount > 0

    /** Run [block] on the player as the server's doing, not the user's (the listener reports nothing). */
    private inline fun quietly(block: () -> Unit) {
        val was = applying
        applying = true
        try {
            block()
        } finally {
            applying = was
        }
    }

    private fun sync(): PlayerSync? = container?.playerSync

    /** Play/pause as the screen shows it (remote controls never send toggle; see docs/API.md). Main thread. */
    fun pressToggle() {
        if (localMode) {
            runLocal("Toggle")
            return
        }
        val playing = sync()?.state?.value?.isPlaying == true
        if (playing) pressPause() else pressPlay()
    }

    /** Main thread. */
    fun pressPlay() {
        val player = exoPlayer
        if (localMode && player != null) return localPlay(player)
        if (playsHere(player) && player!!.playbackState != Player.STATE_ENDED) {
            quietly {
                if (player.playbackState == Player.STATE_IDLE) player.prepare()
                player.play()
            }
        }
        // a stopped queue (nothing current) starts again from the server's play
        sync()?.command("Play", offline = { runLocal("Play") }) { play() }
    }

    /** Main thread. */
    fun pressPause() {
        val player = exoPlayer
        if (localMode && player != null) return localPause(player)
        if (playsHere(player)) {
            val position = player!!.currentPosition
            quietly { player.pause() }
            sync()?.command("Pause") { pause(position) }
        } else {
            sync()?.command("Pause") { pause() }
        }
    }

    /** Main thread. */
    fun pressNext() {
        val player = exoPlayer
        if (localMode && player != null) return localNext(player)
        if (playsHere(player) && pendingFinish == null) stepTarget(player!!, 1)?.let { moveHere(player, it) }
        sync()?.command("Next") { next() }
    }

    /** [skip]: the previous song even well into this one (a swipe); else a song a few seconds in restarts. Main thread. */
    fun pressPrevious(skip: Boolean) {
        val player = exoPlayer
        if (localMode && player != null) return localPrevious(player, skip)
        if (playsHere(player) && pendingFinish == null) {
            // decided here, by what is heard, and sent as exactly that (web stepTrack)
            if (!skip && player!!.currentPosition > RESTART_THRESHOLD_MS) return seek(0)
            val target = stepTarget(player!!, -1)
            if (target != null) {
                moveHere(player, target)
                sync()?.command("Previous") { previous(skip = true) }
                return
            }
        }
        sync()?.command("Previous") { previous(skip) }
    }

    /** The next (1) or previous (-1) song in play order that has a file; null at either end. */
    private fun stepTarget(player: ExoPlayer, step: Int): Int? {
        val missing = lastState?.queue?.filter { it.track.missing }?.map { it.index }?.toSet().orEmpty()
        var at = player.currentMediaItemIndex + step
        while (at in 0 until player.mediaItemCount) {
            val ref = parseMediaId(player.getMediaItemAt(at).mediaId)
            if (ref != null && ref.first !in missing) return at
            at += step
        }
        return null
    }

    /** Start the song at [index] now; states still naming the one left don't pull the player back. */
    private fun moveHere(player: ExoPlayer, index: Int) {
        val from = player.currentMediaItem?.let { parseMediaId(it.mediaId) } ?: return
        pendingFinish = from.first to SystemClock.elapsedRealtime() + PENDING_FINISH_MS
        quietly {
            player.seekTo(index, 0)
            if (player.playbackState == Player.STATE_IDLE) player.prepare()
        }
    }

    /** Seek (the seek bar, the car). On the phone that plays the audio moves at once. Main thread. */
    fun seek(positionMs: Long) {
        val target = positionMs.coerceAtLeast(0)
        val player = exoPlayer
        if (localMode && player != null) {
            localDirty = true
            player.seekTo(target)
            pushLocalState()
            return
        }
        if (playsHere(player)) {
            seekHold = target to SystemClock.elapsedRealtime() + HOLD_MS
            quietly { player!!.seekTo(target) }
        }
        sync()?.command("Seek", offline = { exoPlayer?.seekTo(target) }) { seek(target) }
    }

    /**
     * The volume slider: heard at once on the phone that plays, while it is dragged; [commit]
     * (the finger lifted) sends it to the server, whose states then leave it alone until they
     * carry it. Main thread.
     */
    fun setVolume(volume: Float, commit: Boolean) {
        val level = volume.coerceIn(0f, 1f)
        volumeHold = level to SystemClock.elapsedRealtime() + HOLD_MS
        exoPlayer?.let { if (localMode || isActive(lastState)) it.volume = level }
        if (commit) sync()?.command("Volume", offline = {}) { setVolume(level) }
    }

    /** Mute / unmute; heard at once here, like the volume. Main thread. */
    fun setMuted(muted: Boolean) {
        val level = if (muted) 0f else (lastState?.volume ?: DEFAULT_VOLUME).coerceIn(0f, 1f)
        volumeHold = level to SystemClock.elapsedRealtime() + HOLD_MS
        exoPlayer?.let { if (localMode || isActive(lastState)) it.volume = level }
        sync()?.command("Mute", offline = {}) { setMuted(muted) }
    }

    private fun updateBuffering(player: ExoPlayer) {
        _buffering.value = player.playWhenReady && player.playbackState == Player.STATE_BUFFERING
    }

    // ------------------------------------------------------------ offline mode

    /** Main thread: the server became (un)reachable. */
    private fun onReachability(reachable: Boolean) {
        if (!reachable) {
            enterLocalMode()
        } else {
            flushLogs()
            if (localMode) reconcile()
        }
    }

    private fun enterLocalMode() {
        if (localMode) return
        val player = exoPlayer ?: return
        if (lastState == null) return
        // nothing loaded: nothing to drive
        if (player.mediaItemCount == 0) return
        goLocal()
        pushLocalState()
    }

    /** The phone drives itself from now on (a press the server did not answer may start it with nothing loaded). Main thread. */
    fun goLocal() {
        if (localMode) return
        localMode = true
        localDirty = false
        localQueue = null
        errorSkips = 0
        retryJob?.cancel()
        log("server unreachable (${Offline.reachabilityReason()}): playing what is downloaded on this device until it answers")
        refreshLocalItems()
    }

    /** True while the phone drives itself (any thread). */
    val inLocalMode: Boolean get() = localMode

    /**
     * What a transport command from the app's own buttons means offline, by its label; null
     * for a command with no offline version (queue edits, shuffle, a list started without one).
     */
    fun localVersion(label: String): (() -> Unit)? = when (label) {
        "Toggle", "Pause", "Pause for preview", "Next", "Previous", "Listen here", "Play here" -> {
            { runLocal(label) }
        }
        else -> null
    }

    /**
     * As far as the server last said, another device was the one playing: this phone is its
     * remote, and a press here on a stale "offline" would start the music on both (web backOnline).
     */
    fun anotherDeviceWasPlaying(): Boolean {
        val active = lastState?.activeDevice ?: return false
        return active.id != container?.settings?.deviceId
    }

    /** The server answers again: wait (a little) for the hand-back, so a command goes to the server after it. */
    suspend fun awaitServerMode() {
        withContext(Dispatchers.Main) { if (localMode && Offline.serverReachable.value) reconcile() }
        withTimeoutOrNull(HAND_BACK_WAIT_MS) {
            while (localMode) delay(100)
        }
    }

    private fun trackIdOf(item: MediaItem): Long? = parseMediaId(item.mediaId)?.second

    private fun isLocalItem(item: MediaItem): Boolean = trackIdOf(item)?.let { Offline.localFile(it) != null } == true

    /** Songs coming up that are on the phone now play from the file (the one playing keeps what it has). */
    private fun refreshLocalItems() {
        val player = exoPlayer ?: return
        if (player.mediaItemCount == 0) return
        val playing = player.currentMediaItemIndex
        applying = true
        try {
            for (i in 0 until player.mediaItemCount) {
                if (i == playing) continue
                val item = player.getMediaItemAt(i)
                val uri = item.localConfiguration?.uri ?: continue
                if (uri.scheme == "file") continue
                val id = trackIdOf(item) ?: continue
                val file = Offline.localFile(id) ?: continue
                player.replaceMediaItem(i, item.buildUpon().setUri(Uri.fromFile(file)).build())
            }
        } finally {
            applying = false
        }
    }

    /**
     * The next (step 1) or previous (step -1) item the phone can play: downloaded. [wrap] goes round
     * the end of the list (repeat all), and then the walk ends on the current item itself.
     */
    private fun localIndex(player: ExoPlayer, step: Int, wrap: Boolean): Int? {
        val count = player.mediaItemCount
        if (count == 0) return null
        val from = player.currentMediaItemIndex
        for (k in 1..count) {
            var position = from + k * step
            if (position < 0 || position >= count) {
                if (!wrap) return null
                position = ((position % count) + count) % count
            }
            if (isLocalItem(player.getMediaItemAt(position))) return position
        }
        return null
    }

    private fun startLocal(player: ExoPlayer, index: Int) {
        localDirty = true
        player.seekTo(index, 0)
        if (player.playbackState == Player.STATE_IDLE) player.prepare()
        player.play()
    }

    private fun localPlay(player: ExoPlayer) {
        if (player.mediaItemCount == 0) return
        localDirty = true
        val current = player.getMediaItemAt(player.currentMediaItemIndex)
        if (isLocalItem(current) && player.playbackState != Player.STATE_ENDED) {
            if (player.playbackState == Player.STATE_IDLE) player.prepare()
            player.play()
            return
        }
        // not on this phone (or finished): the next song that is, going round if need be
        val index = localIndex(player, 1, wrap = true)
        if (index == null) {
            Toasts.show(NOT_DOWNLOADED)
            return
        }
        startLocal(player, index)
    }

    private fun localPause(player: ExoPlayer) {
        localDirty = true
        player.pause()
    }

    private fun localNext(player: ExoPlayer) {
        val index = localIndex(player, 1, wrap = player.repeatMode == Player.REPEAT_MODE_ALL)
        if (index == null) {
            Toasts.show(
                if (player.mediaItemCount > 1) "Nothing further in the queue is downloaded on this device"
                else "Nothing further in the queue",
            )
            return
        }
        startLocal(player, index)
    }

    /** [skip]: back to the previous song even well into this one (a swipe). */
    private fun localPrevious(player: ExoPlayer, skip: Boolean) {
        if (player.mediaItemCount == 0) return
        if (!skip && player.currentPosition > RESTART_THRESHOLD_MS) {
            localDirty = true
            player.seekTo(0)
            return
        }
        val index = localIndex(player, -1, wrap = false)
        if (index == null) {
            localDirty = true
            player.seekTo(0)
        } else {
            startLocal(player, index)
        }
    }

    /**
     * Offline: play [tracks] starting at [startId] (null: the top), as a queue of the ones
     * downloaded on this phone (web localPlayer.playTracks). Main thread.
     */
    fun playLocal(tracks: List<Track>, startId: Long?) {
        val context = appContext ?: return
        val c = container ?: return
        val held = tracks.filter { !it.missing && Offline.localFile(it.id) != null }
        val start = if (startId == null) 0 else held.indexOfFirst { it.id == startId }
        if (start < 0) {
            Toasts.show(NOT_DOWNLOADED)
            return
        }
        if (held.isEmpty()) {
            Toasts.show("Nothing here is downloaded on this device")
            return
        }
        val player = get(context)
        goLocal()
        val items = held.mapIndexed { index, track -> QueueItem(index, track) }
        localQueue = items
        localDirty = true
        quietly {
            player.setMediaItems(items.map { mediaItem(c.api, it) }, start, 0)
            player.prepare()
            player.play()
        }
        pushLocalState()
    }

    /** [playLocal] for a list known only by ids: what is downloaded is looked up on the phone. */
    fun playLocalIds(ids: List<Long>, startId: Long?) {
        val known = Offline.storedTracks().associateBy { it.id } + Offline.manifestTracks()
        playLocal(ids.mapNotNull { known[it] }, startId)
    }

    /** A queue command from the app's own buttons while offline; true when it was handled here (Main thread). */
    fun runLocal(label: String): Boolean {
        if (!localMode) return false
        val player = exoPlayer ?: return false
        when (label) {
            "Play", "Listen here", "Play here" -> localPlay(player)
            "Pause", "Pause for preview" -> localPause(player)
            "Toggle" -> if (player.playWhenReady && player.playbackState != Player.STATE_ENDED) localPause(player) else localPlay(player)
            "Next" -> localNext(player)
            "Previous" -> localPrevious(player, skip = false)
            else -> Toasts.show(NEEDS_SERVER)
        }
        return true
    }

    /** Offline: jump to a queue entry ([QueueItem.index]) when it is downloaded; the queue stays as it is. Main thread. */
    fun localJump(queueIndex: Int) {
        val player = exoPlayer ?: return
        val at = (0 until player.mediaItemCount).firstOrNull { parseMediaId(player.getMediaItemAt(it).mediaId)?.first == queueIndex }
        if (at == null) {
            Toasts.show(NEEDS_SERVER)
            return
        }
        if (!isLocalItem(player.getMediaItemAt(at))) {
            Toasts.show(NOT_DOWNLOADED)
            return
        }
        goLocal()
        startLocal(player, at)
        pushLocalState()
    }

    /** ExoPlayer moved on (or was moved) offline: a song that is not downloaded is skipped; the UI follows. */
    private fun onLocalTransition(player: ExoPlayer, mediaItem: MediaItem?) {
        localDirty = true
        if (mediaItem != null && !isLocalItem(mediaItem)) {
            val index = localIndex(player, 1, wrap = player.repeatMode == Player.REPEAT_MODE_ALL)
            if (index != null) {
                player.seekTo(index, 0)
            } else {
                player.pause()
            }
        }
        pushLocalState()
    }

    private fun onLocalError(player: ExoPlayer, error: PlaybackException) {
        val id = player.currentMediaItem?.let { trackIdOf(it) }
        // a broken download is deleted (and fetched again once); a stream that failed may mean the server is gone
        if (id != null && Offline.localFile(id) != null) Offline.evictBroken(id) else Offline.reportNetworkFailure()
        if (errorSkips >= MAX_ERROR_SKIPS) {
            player.pause()
            return
        }
        errorSkips++
        val index = localIndex(player, 1, wrap = false)
        if (index == null) {
            player.pause()
            return
        }
        startLocal(player, index)
    }

    /** What the player holds, as a server state, so the app's screens follow what plays offline. */
    private fun pushLocalState() {
        val c = container ?: return
        val player = exoPlayer ?: return
        val held = lastState
        val base = held ?: PlayerState()
        val ref = player.currentMediaItem?.let { parseMediaId(it.mediaId) } ?: return
        val made = localQueue
        val queue = made ?: base.queue
        val track = queue.firstOrNull { it.index == ref.first }?.track ?: base.track
        val state = base.copy(
            queue = queue,
            playOrder = if (made != null) made.map { it.index } else base.playOrder,
            queued = if (made != null) emptyList() else base.queued,
            sessionId = if (made != null) LOCAL_SESSION else base.sessionId,
            context = if (made != null) null else base.context,
            track = track,
            queueIndex = ref.first,
            playOrderIndex = player.currentMediaItemIndex,
            isPlaying = player.playWhenReady && player.playbackState != Player.STATE_ENDED,
            positionMs = player.currentPosition.coerceAtLeast(0),
            positionUpdatedAt = System.currentTimeMillis(),
            durationMs = track?.durationMs ?: base.durationMs,
            activeDevice = Device(c.settings.deviceId, c.settings.deviceName),
        )
        c.appScope.launch { c.playerSync.publish(state) }
    }

    private class LocalSnapshot(
        val sessionId: String,
        val trackIds: List<Long>,
        val index: Int,
        val queueIndex: Int,
        val trackId: Long,
        val positionMs: Long,
        val isPlaying: Boolean,
    ) {
        val key get() = "$queueIndex:$trackId:$isPlaying"
    }

    private fun snapshotLocal(): LocalSnapshot? {
        val player = exoPlayer ?: return null
        if (player.mediaItemCount == 0) return null
        // a queue made up here is handed back as a new one (no session: never synced into the server's)
        val sessionId = if (localQueue != null) "" else (lastState ?: return null).sessionId
        val ref = player.currentMediaItem?.let { parseMediaId(it.mediaId) } ?: return null
        val ids = (0 until player.mediaItemCount).mapNotNull { trackIdOf(player.getMediaItemAt(it)) }
        return LocalSnapshot(
            sessionId = sessionId,
            trackIds = ids,
            index = player.currentMediaItemIndex,
            queueIndex = ref.first,
            trackId = ref.second,
            positionMs = player.currentPosition.coerceAtLeast(0),
            isPlaying = player.playWhenReady && player.playbackState != Player.STATE_ENDED,
        )
    }

    /** The server answers again: hand back what happened here (or take its state), then leave local mode. */
    private fun reconcile() {
        val c = container ?: return
        if (reconcileJob?.isActive == true) return
        reconcileJob = c.appScope.launch {
            while (true) {
                try {
                    var server = c.api.player()
                    var result = server
                    // the phone may move on while the requests are out (a song ends): hand back again then
                    for (round in 0 until 3) {
                        val local = withContext(Dispatchers.Main) { snapshotLocal() }
                        result = if (local != null && localDirty) handBack(c, local, server) else server
                        val after = withContext(Dispatchers.Main) { snapshotLocal() }
                        if (after?.key == local?.key) break
                        server = result
                    }
                    withContext(Dispatchers.Main) {
                        localMode = false
                        localDirty = false
                        localQueue = null
                    }
                    log("the server drives playback again")
                    c.playerSync.publish(result)
                    return@launch
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    // out of reach again: stay local; the next time it answers, this runs again
                    log("could not hand playback back to the server: ${error.message}")
                    if (error is IOException && error !is ApiException) Offline.reportNetworkFailure()
                    delay(RECONCILE_RETRY_MS)
                    if (!localMode || !Offline.serverReachable.value) return@launch
                }
            }
        }
    }

    private suspend fun handBack(c: AppContainer, local: LocalSnapshot, server: PlayerState): PlayerState {
        val elsewhere = server.activeDevice != null && server.activeDevice.id != c.settings.deviceId
        val sameSession = local.sessionId.isNotEmpty() && local.sessionId == server.sessionId
        suspend fun sync() = c.api.playerSync(local.sessionId, local.trackId, local.queueIndex, local.positionMs, local.isPlaying)
        if (local.isPlaying) {
            // what this phone played is what is heard now: it becomes the device that plays (the server
            // takes reports only from that one), and the others fall silent
            if (elsewhere) c.api.transfer()
            if (!sameSession) return replay(c, local)
            return try {
                sync()
            } catch (error: ApiException) {
                // the queue moved on elsewhere meanwhile: a playing phone brings its own back
                if (error.status != 409) throw error
                replay(c, local)
            }
        }
        // paused here: the other device has someone listening to it, and this phone was only its remote
        if (elsewhere) return server
        val itemChanged = server.queueIndex != local.queueIndex || server.track?.id != local.trackId
        if (sameSession && (server.isPlaying || itemChanged)) {
            return try {
                sync()
            } catch (error: ApiException) {
                if (error.status != 409) throw error
                server
            }
        }
        return server
    }

    /** The phone's queue as a fresh server queue: PUT /play in queue order, then the position. */
    private suspend fun replay(c: AppContainer, local: LocalSnapshot): PlayerState {
        val context = if (localQueue != null) null else lastState?.context
        var next = c.api.playQueue(local.trackIds, context, startIndex = local.index, keepOrder = true)
        if (local.positionMs > 1000 && next.track?.id == local.trackId) next = c.api.seek(local.positionMs)
        return next
    }

    // ------------------------------------------------------------ snapshot (the app opens offline)

    private fun snapshotFile(): File? = appContext?.let { File(it.filesDir, SNAPSHOT_FILE) }

    /** Keep the last state the server gave, so the app opens on it with the server out of reach. */
    private fun saveSnapshot(state: PlayerState) {
        val c = container ?: return
        snapshotJob?.cancel()
        snapshotJob = c.appScope.launch {
            delay(SNAPSHOT_DELAY_MS)
            if (localMode) return@launch
            runCatching {
                val frozen = state.copy(isPlaying = false, positionMs = state.livePosition(), positionUpdatedAt = System.currentTimeMillis())
                snapshotFile()?.writeText(snapshotJson.encodeToString(PlayerState.serializer(), frozen))
            }
        }
    }

    /** The last state saved, for a start with the server out of reach (null when there is none). */
    fun loadSnapshot(): PlayerState? = runCatching {
        snapshotFile()?.takeIf { it.exists() }?.let { snapshotJson.decodeFromString(PlayerState.serializer(), it.readText()) }
    }.getOrNull()

    // ------------------------------------------------------------ media items

    /** `q:<queueIndex>:<trackId>`: the same song can sit in the queue twice. */
    private fun mediaId(item: QueueItem) = "q:${item.index}:${item.track.id}"

    private fun parseMediaId(id: String): Pair<Int, Long>? {
        val parts = id.split(':')
        if (parts.size != 3 || parts[0] != "q") return null
        val index = parts[1].toIntOrNull() ?: return null
        val track = parts[2].toLongOrNull() ?: return null
        return index to track
    }

    /** The downloaded file when the song is on this phone, else the server's stream. */
    private fun sourceUri(api: MousaApi, trackId: Long): Uri =
        Offline.localFile(trackId)?.let { Uri.fromFile(it) } ?: Uri.parse(api.streamUrl(trackId))

    private fun mediaItem(api: MousaApi, item: QueueItem): MediaItem = MediaItem.Builder()
        .setMediaId(mediaId(item))
        .setUri(sourceUri(api, item.track.id))
        .setMediaMetadata(metadata(api, item.track, playable = true))
        .build()

    fun metadata(api: MousaApi, track: Track, playable: Boolean): MediaMetadata =
        MediaMetadata.Builder()
            .setTitle(track.title)
            .setArtist(track.artist.ifBlank { "Unknown artist" })
            .setAlbumTitle(track.album)
            .setIsBrowsable(false)
            .setIsPlayable(playable)
            .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC)
            .apply {
                // the car loads only content:// covers (ArtworkProvider); the web URL elsewhere
                val cover = api.coverUrl(track) ?: return@apply
                val context = appContext
                setArtworkUri(context?.let { Artwork.uriFor(it, cover) } ?: Uri.parse(cover))
            }
            .build()

    /** The phone and the server's clock agree within this (web DRIFT_TOLERANCE_MS). */
    private const val DRIFT_TOLERANCE_MS = 1500L
    /** Off by more than this while playing: the server's clock is put right (web REPORT_DRIFT_MS) … */
    private const val REPORT_DRIFT_MS = 2500L
    /** … at most this often (web REPORT_EVERY_MS). */
    private const val REPORT_EVERY_MS = 15_000L
    /** A song loaded with the server's clock below this starts at its top (web FRESH_START_MS). */
    private const val FRESH_START_MS = 5000L
    /** How long the echo of a `/sync` is expected (web OWN_REPORT_ECHO_MS). */
    private const val OWN_ECHO_MS = 10_000L
    /** A seek or volume set here holds this long against states that don't show it yet. */
    private const val HOLD_MS = 4000L
    /** A pause from elsewhere this close to where the music is here stops it in place (web PAUSE_IN_PLACE_MS). */
    private const val PAUSE_IN_PLACE_MS = 10_000L
    private const val PENDING_FINISH_MS = 5000L
    private const val MAX_ERROR_SKIPS = 3
    private const val MAX_ERROR_RETRIES = 2
    private const val RETRY_DELAY_MS = 1500L
    private const val WATCHDOG_MS = 15_000L
    private const val HAND_BACK_WAIT_MS = 6000L
    private const val DEFAULT_VOLUME = 0.8f
    private const val LOCAL_SESSION = "local"
    const val NOT_DOWNLOADED = "Not downloaded on this device"
    const val NEEDS_SERVER = "Needs the server"
    private const val RESTART_THRESHOLD_MS = 3000L
    private const val RECONCILE_RETRY_MS = 10_000L
    private const val SNAPSHOT_DELAY_MS = 1500L
    const val SNAPSHOT_FILE = "player-snapshot.json"
}
