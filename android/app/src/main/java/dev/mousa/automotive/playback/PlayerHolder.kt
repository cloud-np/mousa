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
import androidx.media3.exoplayer.ExoPlayer
import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.MousaApi
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.data.QueueItem
import dev.mousa.automotive.data.Track
import kotlinx.coroutines.launch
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

    fun attach(context: Context, container: AppContainer) {
        appContext = context.applicationContext
        this.container = container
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
        return state?.activeDevice?.id == c.settings.deviceId
    }

    fun log(message: String) {
        Log.i("mousa", message)
        val c = container ?: return
        c.appScope.launch { runCatching { c.api.clientLog(message) } }
    }

    // ------------------------------------------------------------ server -> player

    /** Mirror server state onto the player. Must be called on the main thread. */
    fun applyState(state: PlayerState) {
        val context = appContext ?: return
        val c = container ?: return
        val player = get(context)
        lastState = state
        val active = isActive(state)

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

            // the server still names the song ExoPlayer just finished: wait for /finished
            if (pendingFinish != null) return

            val wanted = items.map { mediaId(it) }
            val have = (0 until player.mediaItemCount).map { player.getMediaItemAt(it).mediaId }
            val expected = state.livePosition().coerceAtLeast(0)

            when {
                have == wanted -> {
                    if (player.currentMediaItemIndex != current) {
                        player.seekTo(current, expected)
                    } else if (abs(player.currentPosition - expected) > DRIFT_TOLERANCE_MS) {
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
                    if (abs(player.currentPosition - expected) > DRIFT_TOLERANCE_MS) player.seekTo(expected)
                }

                else -> player.setMediaItems(items.map { mediaItem(c.api, it) }, current, expected)
            }

            if (active) {
                if (player.playbackState == Player.STATE_IDLE) player.prepare()
                if (state.isPlaying) {
                    if (!player.playWhenReady) player.play()
                } else if (player.playWhenReady) {
                    player.pause()
                }
            } else if (player.playWhenReady) {
                // another device plays (or nothing does): this one stays silent
                player.pause()
            }
        } finally {
            applying = false
        }
    }

    private fun applyVolume(player: ExoPlayer, state: PlayerState) {
        val target = if (state.muted) 0f else state.volume.coerceIn(0f, 1f)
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
            if (applying || previous == null || !isActive(lastState)) return
            if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO) {
                pendingFinish = previous.first to SystemClock.elapsedRealtime() + PENDING_FINISH_MS
                reportFinished(previous)
            } else if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT) {
                reportFinished(previous)
            }
        }

        override fun onPlaybackStateChanged(playbackState: Int) {
            if (playbackState == Player.STATE_READY) errorSkips = 0
            // the last song of the queue ended (repeat off): the server stops, or autoplay goes on
            if (playbackState == Player.STATE_ENDED && !applying && isActive(lastState)) {
                currentRef?.let { reportFinished(it) }
            }
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            // the audio really started (after buffering): let the server clock follow it
            if (!isPlaying || !isActive(lastState)) return
            val state = lastState ?: return
            val (queueIndex, trackId) = currentRef ?: return
            val position = player.currentPosition
            val c = container ?: return
            c.appScope.launch {
                runCatching { c.playerSync.publish(c.api.sync(state, trackId, queueIndex, position, true)) }
                // 409: the queue moved on meanwhile; the event stream brings the new state
            }
        }

        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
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
            if (!isActive(lastState)) return
            val sync = container?.playerSync ?: return
            if (errorSkips < MAX_ERROR_SKIPS) {
                errorSkips++
                sync.command("Skip unplayable song") { next() }
            } else {
                // several in a row: the server or the network is gone, don't race through the queue
                sync.command("Pause after errors") { pause() }
            }
        }

        private fun reportFinished(ref: Pair<Int, Long>) {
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
            val sync = sync() ?: return
            if (isActive(lastState)) {
                sync.command("Play") { play() }
            } else {
                // play pressed in the car: the music should come out of the car, so move it here
                sync.command("Play here") { transferHere(play = true) }
            }
        }

        override fun pause() {
            val sync = sync() ?: return
            if (isActive(lastState)) {
                val position = player.currentPosition
                sync.command("Pause") { pause(position) }
            } else {
                sync.command("Pause") { pause() }
            }
        }

        override fun setPlayWhenReady(playWhenReady: Boolean) {
            if (playWhenReady) play() else pause()
        }

        override fun stop() = pause()

        override fun seekToNext() {
            sync()?.command("Next") { next() }
        }

        override fun seekToNextMediaItem() = seekToNext()

        override fun seekToPrevious() {
            sync()?.command("Previous") { previous() }
        }

        override fun seekToPreviousMediaItem() = seekToPrevious()

        override fun seekTo(positionMs: Long) {
            sync()?.command("Seek") { seek(positionMs.coerceAtLeast(0)) }
        }

        override fun seekTo(mediaItemIndex: Int, positionMs: Long) {
            // jumping to another queue entry is not offered (see availableCommands)
            if (mediaItemIndex == player.currentMediaItemIndex) seekTo(positionMs)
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
                )
                .remove(Player.COMMAND_SEEK_TO_MEDIA_ITEM)
                .build()

        override fun isCommandAvailable(command: Int): Boolean = availableCommands.contains(command)
    }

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

    private fun mediaItem(api: MousaApi, item: QueueItem): MediaItem = MediaItem.Builder()
        .setMediaId(mediaId(item))
        .setUri(api.streamUrl(item.track.id))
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
            .apply { api.coverUrl(track)?.let { setArtworkUri(Uri.parse(it)) } }
            .build()

    private const val DRIFT_TOLERANCE_MS = 3000L
    private const val PENDING_FINISH_MS = 5000L
    private const val MAX_ERROR_SKIPS = 3
}
