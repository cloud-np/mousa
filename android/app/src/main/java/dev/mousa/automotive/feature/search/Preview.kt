package dev.mousa.automotive.feature.search

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.ui.Toasts

enum class PreviewStatus { Loading, Playing, Paused }

/**
 * Listening to a search result before downloading it (web/src/preview.ts). The server fetches
 * its audio into a short-lived cache, which takes a few seconds the first time: the row says
 * "Loading…" meanwhile. Own ExoPlayer, apart from the player's: it is not in the queue, the
 * server's player knows nothing of it. Starting one pauses the server's player when this device
 * plays; the player playing again stops the preview. One preview at a time; it stops at its
 * end or when the search page is left.
 */
object Preview {
    /** The song being previewed and what it is doing; null when none. */
    var videoId by mutableStateOf<String?>(null)
        private set
    var status by mutableStateOf(PreviewStatus.Loading)
        private set

    private var player: ExoPlayer? = null

    private fun player(context: Context): ExoPlayer {
        player?.let { return it }
        val exo = ExoPlayer.Builder(context.applicationContext).build()
        exo.setAudioAttributes(
            androidx.media3.common.AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                .build(),
            /* handleAudioFocus = */ true,
        )
        exo.setHandleAudioBecomingNoisy(true)
        exo.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(state: Int) {
                if (videoId == null) return
                when (state) {
                    Player.STATE_BUFFERING -> if (exo.playWhenReady) status = PreviewStatus.Loading
                    Player.STATE_READY -> status = if (exo.playWhenReady) PreviewStatus.Playing else PreviewStatus.Paused
                    Player.STATE_ENDED -> stop()
                    else -> Unit
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (videoId == null) return
                if (isPlaying) status = PreviewStatus.Playing
                else if (exo.playbackState == Player.STATE_READY) status = PreviewStatus.Paused
            }

            override fun onPlayerError(error: PlaybackException) {
                if (videoId == null) return
                Toasts.show("Can't play this one before downloading it — try Download")
                stop()
            }
        })
        player = exo
        return exo
    }

    fun isPreviewing(id: String): Boolean = videoId == id && status != PreviewStatus.Paused

    /** Play or pause the preview of [id]; another one playing stops. */
    fun toggle(context: Context, container: AppContainer, id: String) {
        val exo = player(context)
        if (videoId == id) {
            if (exo.isPlaying || exo.playWhenReady) {
                exo.pause()
                status = PreviewStatus.Paused
            } else {
                exo.play()
                status = PreviewStatus.Loading
            }
            return
        }
        stop()
        // the player, if it makes sound here, pauses as it would for the pause button
        val state = container.playerSync.state.value
        if (state?.isPlaying == true && state.activeDevice?.id == container.settings.deviceId) {
            container.playerSync.command("Pause for preview") { pause() }
        }
        videoId = id
        status = PreviewStatus.Loading
        // Discover's Spotify rows pass Spotify's own 30-second clip, a URL, as the id (web preview.ts)
        exo.setMediaItem(MediaItem.fromUri(if (id.startsWith("https://")) id else container.api.previewUrl(id)))
        exo.prepare()
        exo.play()
    }

    /** Stop listening (the end of the song, the page left, the player playing again). */
    fun stop() {
        if (videoId == null) return
        videoId = null
        player?.let {
            it.stop()
            it.clearMediaItems()
        }
    }

    fun positionRatio(): Float {
        val exo = player ?: return 0f
        val duration = exo.duration
        if (duration <= 0 || duration == C.TIME_UNSET) return 0f
        return (exo.currentPosition.toFloat() / duration).coerceIn(0f, 1f)
    }

    fun release() {
        stop()
        player?.release()
        player = null
    }
}
