package dev.mousa.automotive.playback

import android.content.Context
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.MousaApi
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.data.Track
import kotlinx.coroutines.launch
import kotlin.math.abs

/**
 * Owns the single ExoPlayer instance shared by the MediaSessionService (car media
 * panel, steering-wheel controls) and the Compose UI.
 *
 * The server owns playback state. This class mirrors server state onto the player
 * and pushes genuinely user-initiated changes (pause from the car UI) back to the
 * server, so the phone, the browser and the car never disagree.
 */
@OptIn(UnstableApi::class)
object PlayerHolder {

    private var appContext: Context? = null
    private var container: AppContainer? = null
    private var exoPlayer: ExoPlayer? = null

    /** While non-zero, player callbacks are our own doing, not the user's. */
    private var suppressCallbacksUntilMs = 0L
    private var lastKnownServerPlaying: Boolean? = null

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

        player.addListener(object : Player.Listener {
            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (System.currentTimeMillis() < suppressCallbacksUntilMs) return
                val serverPlaying = lastKnownServerPlaying ?: return
                if (serverPlaying == isPlaying) return
                val c = container ?: return
                // the user pressed play/pause in the car UI: make it authoritative
                c.appScope.launch {
                    runCatching { if (isPlaying) c.api.play() else c.api.pause() }
                }
            }
        })

        exoPlayer = player
        return player
    }

    val current: ExoPlayer? get() = exoPlayer

    /** Mirror server state onto the player. Must be called on the main thread. */
    fun applyState(state: PlayerState) {
        val context = appContext ?: return
        val c = container ?: return
        val player = get(context)

        suppressCallbacksUntilMs = System.currentTimeMillis() + 900
        lastKnownServerPlaying = state.isPlaying

        val expectedPosition = state.livePosition()
        val queueTracks = state.queue.map { it.track }

        if (state.track == null || queueTracks.isEmpty()) {
            if (player.mediaItemCount > 0) {
                player.stop()
                player.clearMediaItems()
            }
            applyVolume(player, state)
            return
        }

        val wantedIds = queueTracks.map { it.id.toString() }
        val currentIds = (0 until player.mediaItemCount).map { player.getMediaItemAt(it).mediaId }

        if (currentIds != wantedIds) {
            // the queue changed: replace the playlist so the car UI shows a real queue
            val items = queueTracks.map { mediaItem(c.api, it) }
            val index = queueTracks.indexOfFirst { it.id == state.track.id }.coerceAtLeast(0)
            player.setMediaItems(items, index, expectedPosition)
            player.prepare()
        } else {
            val index = queueTracks.indexOfFirst { it.id == state.track.id }
            if (index >= 0) {
                if (player.currentMediaItemIndex != index) {
                    player.seekTo(index, expectedPosition)
                } else if (abs(player.currentPosition - expectedPosition) > DRIFT_TOLERANCE_MS) {
                    player.seekTo(expectedPosition)
                }
            }
        }

        applyVolume(player, state)

        if (state.isPlaying) {
            if (!player.playWhenReady) player.play()
        } else if (player.playWhenReady) {
            player.pause()
        }
    }

    private fun applyVolume(player: ExoPlayer, state: PlayerState) {
        val target = if (state.muted) 0f else state.volume.coerceIn(0f, 1f)
        if (abs(player.volume - target) > 0.01f) player.volume = target
    }

    private fun mediaItem(api: MousaApi, track: Track): MediaItem {
        val metadata = MediaMetadata.Builder()
            .setTitle(track.title)
            .setArtist(track.artist.ifBlank { "Unknown artist" })
            .setAlbumTitle(track.album)
            .setIsBrowsable(false)
            .setIsPlayable(true)
            .apply { api.coverUrl(track)?.let { setArtworkUri(android.net.Uri.parse(it)) } }
            .build()
        return MediaItem.Builder()
            .setMediaId(track.id.toString())
            .setUri(api.streamUrl(track.id))
            .setMediaMetadata(metadata)
            .build()
    }

    private const val DRIFT_TOLERANCE_MS = 2500L
}
