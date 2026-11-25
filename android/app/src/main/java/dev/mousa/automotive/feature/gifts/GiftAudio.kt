package dev.mousa.automotive.feature.gifts

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.feature.search.Preview
import dev.mousa.automotive.ui.Toasts
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

enum class ClipStatus { Idle, Loading, Playing, Paused }

/**
 * Playing a gift's song, or the chosen part of it (web/src/gift-audio.ts). Its own ExoPlayer,
 * like the search [Preview]: not in the queue, unknown to the server's player and never seen by
 * the media session (Android Auto, the notification), which stays the main player's. Starting a
 * clip pauses the main player when it makes sound on this device; the main player starting
 * again here stops the clip. One clip at a time; it fades in, and out at the end of its range.
 */
object GiftAudio {
    var status by mutableStateOf(ClipStatus.Idle)
        private set

    /** Where the clip is, absolute in the song (about 10×/s while it plays). */
    var positionMs by mutableLongStateOf(0L)
        private set

    /** The track of the loaded clip, if any. */
    var trackId by mutableStateOf<Long?>(null)
        private set

    private var startMs = 0L
    private var endMs: Long? = null
    private var onEnded: (() -> Unit)? = null
    private var player: ExoPlayer? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var ticker: Job? = null
    private var fade: Job? = null
    private var installed = false

    /** The main player playing here again stops the clip (once, at start; installPreview's twin). */
    fun install(container: AppContainer) {
        if (installed) return
        installed = true
        scope.launch {
            container.playerSync.state
                .map { it?.isPlaying == true && it.activeDevice?.id == container.settings.deviceId }
                .distinctUntilChanged()
                .collect { playingHere -> if (playingHere) stop() }
        }
    }

    private fun player(context: Context): ExoPlayer {
        player?.let { return it }
        val exo = ExoPlayer.Builder(context.applicationContext).build()
        exo.setAudioAttributes(
            AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(),
            /* handleAudioFocus = */ true,
        )
        exo.setHandleAudioBecomingNoisy(true)
        exo.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(state: Int) {
                if (trackId == null) return
                when (state) {
                    Player.STATE_BUFFERING -> if (exo.playWhenReady) status = ClipStatus.Loading
                    Player.STATE_READY -> status = if (exo.playWhenReady) ClipStatus.Playing else ClipStatus.Paused
                    Player.STATE_ENDED -> finish()
                    else -> Unit
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (trackId == null) return
                if (isPlaying) status = ClipStatus.Playing
                else if (exo.playbackState == Player.STATE_READY) status = ClipStatus.Paused
            }

            override fun onPlayerError(error: PlaybackException) {
                if (trackId == null) return
                Toasts.show("Can't play this song right now")
                stop()
            }
        })
        player = exo
        return exo
    }

    /**
     * Start the clip of [trackId] from [startMs] to [endMs] (null: the song's start / end).
     * [onEnded] runs when the range has played out (not on [stop]).
     */
    fun play(
        context: Context,
        container: AppContainer,
        trackId: Long,
        startMs: Long?,
        endMs: Long?,
        fadeIn: Boolean = true,
        onEnded: (() -> Unit)? = null,
    ) {
        val exo = player(context)
        Preview.stop()
        // the main player, if it makes sound here, pauses as it would for the pause button
        val state = container.playerSync.state.value
        if (state?.isPlaying == true && state.activeDevice?.id == container.settings.deviceId) {
            container.playerSync.command("Pause for a gift") { pause() }
        }
        this.startMs = startMs ?: 0L
        this.endMs = endMs
        this.onEnded = onEnded
        if (this.trackId != trackId || exo.mediaItemCount == 0) {
            exo.setMediaItem(MediaItem.fromUri(container.api.streamUrl(trackId)), this.startMs)
            exo.prepare()
        } else {
            exo.seekTo(this.startMs)
        }
        this.trackId = trackId
        positionMs = this.startMs
        status = ClipStatus.Loading
        fade?.cancel()
        exo.volume = if (fadeIn) 0f else 1f
        exo.play()
        if (fadeIn) fadeTo(1f, 900)
        tick()
    }

    /** Pause or resume; a clip that played out starts over. */
    fun toggle() {
        val exo = player ?: return
        if (trackId == null) return
        if (exo.playWhenReady && exo.playbackState != Player.STATE_ENDED) {
            fade?.cancel()
            exo.pause()
            status = ClipStatus.Paused
            return
        }
        val end = endMs
        if (exo.playbackState == Player.STATE_ENDED || (end != null && exo.currentPosition >= end - 250)) {
            exo.seekTo(startMs)
            positionMs = startMs
        }
        exo.volume = 1f
        exo.play()
        status = ClipStatus.Loading
        tick()
    }

    /** Stop the clip, if any (a quick fade, then silence). */
    fun stop() {
        if (trackId == null) return
        val exo = player
        trackId = null
        onEnded = null
        status = ClipStatus.Idle
        ticker?.cancel()
        fade?.cancel()
        exo?.let {
            it.stop()
            it.clearMediaItems()
            it.volume = 1f
        }
    }

    /** The share of the clip played, 0..1, for [durationMs] when the clip runs to the song's end. */
    fun progress(durationMs: Long): Float {
        val end = endMs ?: durationMs
        if (end <= startMs) return 0f
        return ((positionMs - startMs).toFloat() / (end - startMs)).coerceIn(0f, 1f)
    }

    private fun tick() {
        ticker?.cancel()
        ticker = scope.launch {
            while (isActive) {
                val exo = player ?: break
                if (trackId == null) break
                val position = exo.currentPosition
                positionMs = position
                val end = endMs
                if (end != null && exo.playWhenReady && position >= end) {
                    positionMs = end
                    finishRange(exo)
                    break
                }
                delay(100)
            }
        }
    }

    /** The range played out: fade, pause on its end, tell whoever listens. */
    private suspend fun finishRange(exo: ExoPlayer) {
        val from = exo.volume
        for (step in 1..6) {
            exo.volume = from * (1f - step / 6f)
            delay(40)
        }
        exo.pause()
        exo.volume = 1f
        status = ClipStatus.Paused
        val done = onEnded
        done?.invoke()
    }

    /** The song itself ended (a clip open to the end). */
    private fun finish() {
        ticker?.cancel()
        status = ClipStatus.Paused
        val dur = player?.duration ?: 0L
        if (dur > 0) positionMs = dur
        onEnded?.invoke()
    }

    private fun fadeTo(target: Float, ms: Long) {
        fade?.cancel()
        fade = scope.launch {
            val exo = player ?: return@launch
            val from = exo.volume
            val steps = (ms / 30).coerceAtLeast(1)
            for (step in 1..steps) {
                exo.volume = from + (target - from) * step / steps
                delay(30)
            }
        }
    }

    fun release() {
        stop()
        player?.release()
        player = null
    }
}
