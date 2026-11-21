package dev.mousa.automotive.playback

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import dev.mousa.automotive.data.MousaApi
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.data.QueueItem
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlin.math.abs

/**
 * The car's speakers. Plays the server's current song — and has the next few loaded, so the
 * change of song is gapless and needs no round trip — but only while this car is the device
 * that plays (`activeDevice`). When the phone or a browser plays, the car stays silent and is
 * a remote control.
 *
 * The server owns the queue. When a song ends here, the engine moves on by itself and tells
 * the server (`/finished`); after buffering it reports where the audio really is (`/sync`), so
 * the server clock — and every other screen — follows what is heard.
 *
 * All methods run on the main thread.
 */
@OptIn(UnstableApi::class)
class AudioEngine(
    context: Context,
    private val api: MousaApi,
    private val repository: PlayerRepository,
    private val scope: CoroutineScope,
    private val onChange: () -> Unit,
) {
    private val appContext = context.applicationContext
    private val main = Handler(Looper.getMainLooper())

    val exo: ExoPlayer = ExoPlayer.Builder(appContext)
        // keep the Wi-Fi/mobile radio and CPU awake while streaming with the screen off
        .setWakeMode(C.WAKE_MODE_NETWORK)
        .setHandleAudioBecomingNoisy(true)
        .setAudioAttributes(
            AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                .build(),
            /* handleAudioFocus = */ true,
        )
        .build()

    /** The state last applied. */
    private var applied: PlayerState? = null

    /** Whether this car is the device that plays right now. */
    var active: Boolean = false
        private set

    /** Set while [apply] changes the player, so its callbacks are not taken for the user's. */
    private var applying = false

    private var failuresOnItem = 0
    private var failedItemId: String? = null
    private var lastSyncAt = 0L

    private val positionCheck = object : Runnable {
        override fun run() {
            checkDrift()
            main.postDelayed(this, DRIFT_CHECK_MS)
        }
    }

    init {
        exo.addListener(object : Player.Listener {
            override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
                if (applying) return
                if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO || reason == Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT) {
                    // a song ended here: the server applies the natural-end rules
                    val ended = applied ?: return
                    val track = ended.track ?: return
                    val from = ended.queueIndex
                    log("advance from=$from reason=${if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO) "ended" else "repeat"}")
                    scope.launch { repository.reportFinished(track.id, from) }
                }
                onChange()
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_ENDED && !applying && active) {
                    // the last song we had loaded ended: let the server decide what is next
                    val ended = applied
                    val track = ended?.track
                    if (track != null) scope.launch { repository.reportFinished(track.id, ended.queueIndex) }
                }
                if (playbackState == Player.STATE_READY) failuresOnItem = 0
                onChange()
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (isPlaying && active) {
                    // audio just started (after buffering): let the server clock follow it
                    main.postDelayed({ checkDrift(force = true) }, 1_500)
                }
                onChange()
            }

            override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                if (applying || !active || playWhenReady) return
                // the car took the audio away for good (another source, unplugged output):
                // the music stopped, so pause it for everyone
                if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS ||
                    reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY
                ) {
                    val position = exo.currentPosition
                    log("paused by the system reason=$reason")
                    scope.launch { repository.pause(position) }
                }
            }

            override fun onIsLoadingChanged(isLoading: Boolean) = onChange()

            override fun onPlayerError(error: PlaybackException) {
                val id = exo.currentMediaItem?.mediaId
                failuresOnItem = if (id == failedItemId) failuresOnItem + 1 else 1
                failedItemId = id
                log("error on $id (${error.errorCodeName}) attempt=$failuresOnItem")
                if (!active) return
                val gone = error.errorCode == PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS ||
                    error.errorCode == PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND
                if (gone) {
                    // the server has no such file (or refused it): retrying will not help
                    failuresOnItem = 0
                    main.postDelayed({ if (active) scope.launch { repository.next() } }, SKIP_DELAY_MS)
                } else if (failuresOnItem < MAX_RETRIES) {
                    // usually the network: try the same song again where it was
                    main.postDelayed({
                        if (active && exo.playerError != null) {
                            exo.prepare()
                        }
                    }, RETRY_DELAY_MS)
                } else {
                    failuresOnItem = 0
                    scope.launch { repository.next() }
                }
                onChange()
            }
        })
        main.postDelayed(positionCheck, DRIFT_CHECK_MS)
    }

    /** Where the car's audio is, when it plays; null otherwise. */
    fun positionMs(): Long? =
        if (active && exo.mediaItemCount > 0) exo.currentPosition.coerceAtLeast(0) else null

    val isBuffering: Boolean get() = active && exo.playbackState == Player.STATE_BUFFERING
    val isLoading: Boolean get() = active && exo.isLoading

    /** Follow the server's state. */
    fun apply(state: PlayerState?) {
        val previous = applied
        applied = state
        val here = state != null && state.track != null && repository.isActiveHere(state)
        applying = true
        try {
            if (!here) {
                if (active || exo.mediaItemCount > 0) {
                    log("silent: ${state?.activeDevice?.name?.let { "plays on $it" } ?: "nothing to play here"}")
                    exo.pause()
                    exo.stop()
                    exo.clearMediaItems()
                }
                active = false
                return
            }
            active = true
            state!!

            val ordered = state.inPlayOrder()
            val pos = ordered.indexOfFirst { it.index == state.queueIndex }
            if (pos < 0) return
            val wanted = ordered.subList(pos, minOf(ordered.size, pos + 1 + LOOKAHEAD))
            val wantedIds = wanted.map { itemId(state, it) }
            val currentId = exo.currentMediaItem?.mediaId
            val target = state.livePosition()

            if (currentId == wantedIds.first() && exo.playerError == null) {
                // the same song: keep it playing, refresh what follows it
                val current = exo.currentMediaItemIndex
                if (current > 0) exo.removeMediaItems(0, current)
                val followingIds = (1 until exo.mediaItemCount).map { exo.getMediaItemAt(it).mediaId }
                if (followingIds != wantedIds.drop(1)) {
                    if (exo.mediaItemCount > 1) exo.removeMediaItems(1, exo.mediaItemCount)
                    exo.addMediaItems(wanted.drop(1).map { mediaItem(state, it) })
                }
                if (isSeek(previous, state)) {
                    log("seek to ${target}ms (from ${exo.currentPosition}ms)")
                    exo.seekTo(0, target)
                }
            } else {
                log("load ${wantedIds.first()} at ${target}ms")
                exo.setMediaItems(wanted.map { mediaItem(state, it) }, 0, target)
                exo.prepare()
            }

            exo.repeatMode = if (state.repeat == "one") Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
            val volume = if (state.muted) 0f else state.volume.coerceIn(0f, 1f)
            if (abs(exo.volume - volume) > 0.01f) exo.volume = volume
            if (exo.playbackState == Player.STATE_IDLE) exo.prepare()
            if (state.isPlaying != exo.playWhenReady) exo.playWhenReady = state.isPlaying
        } finally {
            applying = false
            onChange()
        }
    }

    /**
     * Whether [state] moved the clock itself (a seek, a restart, a jump), as opposed to the
     * server clock simply running a little ahead of what is heard. Only a real move is
     * worth interrupting the audio for; drift is fixed the other way, by [checkDrift].
     */
    private fun isSeek(previous: PlayerState?, state: PlayerState): Boolean {
        val heard = exo.currentPosition
        val target = state.livePosition()
        if (previous == null) return abs(heard - target) > SEEK_TOLERANCE_MS
        val sameItem = previous.track?.id == state.track?.id && previous.queueIndex == state.queueIndex &&
            previous.sessionId == state.sessionId
        if (!sameItem) {
            // we moved on to this song ourselves and the server confirms it: only a big gap
            // (someone restarted or picked the song again) is a move
            return abs(heard - target) > 5_000
        }
        val clockJumped = abs(previous.livePosition() - target) > SEEK_TOLERANCE_MS
        return clockJumped && abs(heard - target) > SEEK_TOLERANCE_MS
    }

    /** Report where the audio is when the server clock has drifted away from it. */
    private fun checkDrift(force: Boolean = false) {
        val state = applied ?: return
        if (!active || !exo.isPlaying || state.track == null) return
        if (exo.currentMediaItem?.mediaId != itemId(state, null)) return
        val now = System.currentTimeMillis()
        if (!force && now - lastSyncAt < MIN_SYNC_INTERVAL_MS) return
        val heard = exo.currentPosition
        if (abs(heard - state.livePosition(now)) < SYNC_TOLERANCE_MS) return
        lastSyncAt = now
        log("sync heard=${heard}ms clock=${state.livePosition(now)}ms")
        scope.launch { repository.reportPosition(state, heard, true) }
    }

    private fun itemId(state: PlayerState, item: QueueItem?): String {
        val index = item?.index ?: state.queueIndex
        val trackId = item?.track?.id ?: state.track?.id
        return "${state.sessionId}:$index:$trackId"
    }

    private fun mediaItem(state: PlayerState, item: QueueItem): MediaItem {
        val track = item.track
        val metadata = MediaMetadata.Builder()
            .setTitle(track.title)
            .setArtist(track.artist.ifBlank { null })
            .setAlbumTitle(track.album)
            .build()
        return MediaItem.Builder()
            .setMediaId(itemId(state, item))
            .setUri(api.streamUrl(track.id))
            .setMediaMetadata(metadata)
            .build()
    }

    fun release() {
        main.removeCallbacks(positionCheck)
        exo.release()
    }

    private fun log(message: String) = Log.i(TAG, message)

    private companion object {
        const val TAG = "mousa.audio"
        /** Songs loaded after the current one. */
        const val LOOKAHEAD = 2
        const val SEEK_TOLERANCE_MS = 2_000L
        const val SYNC_TOLERANCE_MS = 1_500L
        const val MIN_SYNC_INTERVAL_MS = 10_000L
        const val DRIFT_CHECK_MS = 15_000L
        const val MAX_RETRIES = 3
        const val RETRY_DELAY_MS = 2_000L
        const val SKIP_DELAY_MS = 1_000L
    }
}
