package dev.mousa.automotive.playback

import android.content.Context
import android.os.Looper
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.SimpleBasePlayer
import androidx.media3.common.util.UnstableApi
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.SettableFuture
import dev.mousa.automotive.data.MousaApi
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.data.QueueItem
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * The player the car sees: its media centre, the home-screen media card, the steering-wheel
 * buttons and this app's own screens all drive this one.
 *
 * It shows the server's player as it is — the queue in play order, the song, the position,
 * playing or paused — whichever device plays the audio, and turns every button into a server
 * command: next, previous, play, pause, seek, shuffle, repeat, picking a song in the queue.
 * The [AudioEngine] makes the sound when this car is the device that plays.
 *
 * Next and previous are always on offer, so the car always shows both buttons.
 */
@OptIn(UnstableApi::class)
class MousaPlayer(
    context: Context,
    private val api: MousaApi,
    private val repository: PlayerRepository,
    private val catalog: LibraryCatalog,
) : SimpleBasePlayer(Looper.getMainLooper()) {

    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val engine = AudioEngine(appContext, api, repository, scope) { invalidateState() }

    /** The server state shown right now. */
    private var server: PlayerState? = null
    private var window: Window = Window.EMPTY
    /** [window] as the player's playlist, built once per state rather than on every refresh. */
    private var windowData: List<MediaItemData> = emptyList()
    /** A seek or jump the server made, reported once as a discontinuity. */
    private var pendingDiscontinuityMs: Long? = null

    /** Called with every state taken, for the session's buttons (shuffle, repeat, play here). */
    var onServerState: ((PlayerState?) -> Unit)? = null

    init {
        scope.launch {
            repository.state.collect { state -> take(state) }
        }
    }

    private fun take(state: PlayerState?) {
        val previous = server
        if (previous === state) return
        server = state
        val nextWindow = Window.of(state)
        if (nextWindow != window || previous?.durationMs != state?.durationMs) {
            window = nextWindow
            windowData = if (state == null) {
                emptyList()
            } else {
                nextWindow.items.mapIndexed { i, item -> itemData(state, item, i == nextWindow.current) }
            }
        }
        if (previous != null && state != null && movedClock(previous, state)) {
            pendingDiscontinuityMs = state.livePosition()
        }
        engine.apply(state)
        invalidateState()
        onServerState?.invoke(state)
    }

    /** A seek on the same song, which the car's progress bar would not notice on its own. */
    private fun movedClock(previous: PlayerState, state: PlayerState): Boolean {
        if (previous.track?.id != state.track?.id || previous.queueIndex != state.queueIndex) return false
        return kotlin.math.abs(previous.livePosition() - state.livePosition()) > 2_000
    }

    /** Where playback is: the car's audio when it plays here, else the server's clock. */
    fun livePositionMs(): Long = engine.positionMs() ?: server?.livePosition() ?: 0L

    // ------------------------------------------------------------ state

    override fun getState(): State {
        val state = server
        val builder = State.Builder()
            .setAvailableCommands(COMMANDS)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build())
            .setRepeatMode(
                when (state?.repeat) {
                    "one" -> Player.REPEAT_MODE_ONE
                    "all" -> Player.REPEAT_MODE_ALL
                    else -> Player.REPEAT_MODE_OFF
                },
            )
            .setShuffleModeEnabled(state?.shuffle == true)
            .setVolume(if (state?.muted == true) 0f else (state?.volume ?: 1f).coerceIn(0f, 1f))

        val items = window.items
        if (state == null || items.isEmpty()) {
            return builder
                .setPlaylist(emptyList())
                .setPlaybackState(Player.STATE_IDLE)
                .setPlayWhenReady(false, Player.PLAY_WHEN_READY_CHANGE_REASON_REMOTE)
                .build()
        }

        val playing = state.isPlaying && state.track != null
        builder
            .setPlaylist(windowData)
            .setCurrentMediaItemIndex(window.current)
            .setPlayWhenReady(playing, Player.PLAY_WHEN_READY_CHANGE_REASON_REMOTE)
            .setPlaybackState(if (engine.isBuffering) Player.STATE_BUFFERING else Player.STATE_READY)
            .setIsLoading(engine.isLoading)

        val here = engine.positionMs()
        if (here != null) {
            builder.setContentPositionMs { engine.positionMs() ?: server?.livePosition() ?: 0L }
        } else {
            val position = state.livePosition()
            builder.setContentPositionMs(
                if (playing) PositionSupplier.getExtrapolating(position, 1f) else PositionSupplier.getConstant(position),
            )
        }
        pendingDiscontinuityMs?.let {
            builder.setPositionDiscontinuity(Player.DISCONTINUITY_REASON_SEEK, it)
            pendingDiscontinuityMs = null
        }
        return builder.build()
    }

    private fun itemData(state: PlayerState, item: QueueItem, current: Boolean): MediaItemData {
        val duration = if (current && state.durationMs > 0) state.durationMs else item.track.durationMs
        return MediaItemData.Builder(uidOf(item))
            .setMediaItem(catalog.queueItem(item))
            .setDurationUs(if (duration > 0) duration * 1000 else C.TIME_UNSET)
            .setIsSeekable(true)
            .build()
    }

    private fun uidOf(item: QueueItem): String = "q:${item.index}:${item.track.id}"

    // ------------------------------------------------------------ commands

    /**
     * Commands from the car run one after another, in the order given: picking a playlist
     * song arrives as "set these items" followed at once by "play", and the play must not
     * overtake the pick (it would resume the old queue first).
     */
    private val order = Mutex()

    /** Run [block] on the server; the future completes once its answer is shown. */
    private fun serve(block: suspend () -> Unit): ListenableFuture<*> {
        val future = SettableFuture.create<Unit>()
        scope.launch {
            try {
                order.withLock { block() }
            } finally {
                // show the answer before the placeholder state is dropped, not a frame later
                take(repository.state.value)
                future.set(Unit)
            }
        }
        return future
    }

    override fun handleSetPlayWhenReady(playWhenReady: Boolean): ListenableFuture<*> = serve {
        if (playWhenReady) {
            repository.resume()
        } else {
            repository.pause(engine.positionMs())
        }
    }

    override fun handleSeek(mediaItemIndex: Int, positionMs: Long, seekCommand: Int): ListenableFuture<*> {
        val state = server
        val target = window.items.getOrNull(mediaItemIndex)
        return serve {
            when (seekCommand) {
                Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM -> repository.next()
                Player.COMMAND_SEEK_TO_PREVIOUS -> repository.previous(skip = false)
                Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM -> repository.previous(skip = true)
                Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM -> repository.seek(positionMs.coerceAtLeast(0))
                else -> {
                    // a song picked in the car's queue view, or "from the start"
                    if (target == null || state == null) return@serve
                    if (target.index == state.queueIndex && state.track != null) {
                        repository.seek(if (positionMs == C.TIME_UNSET) 0 else positionMs.coerceAtLeast(0))
                    } else {
                        repository.jumpTo(target.index)
                    }
                }
            }
        }
    }

    override fun handleSetShuffleModeEnabled(shuffleModeEnabled: Boolean): ListenableFuture<*> =
        serve { repository.setShuffle(shuffleModeEnabled) }

    override fun handleSetRepeatMode(repeatMode: Int): ListenableFuture<*> = serve {
        repository.setRepeat(
            when (repeatMode) {
                Player.REPEAT_MODE_ONE -> "one"
                Player.REPEAT_MODE_ALL -> "all"
                else -> "off"
            },
        )
    }

    override fun handleSetVolume(volume: Float): ListenableFuture<*> = serve { repository.setVolume(volume) }

    /**
     * Something was picked in the car's media centre (a playlist song, a recent song, a voice
     * search). [LibraryCatalog] encoded what to play in the media id.
     */
    override fun handleSetMediaItems(mediaItems: MutableList<MediaItem>, startIndex: Int, startPositionMs: Long): ListenableFuture<*> {
        val item = mediaItems.getOrNull(if (startIndex == C.INDEX_UNSET) 0 else startIndex) ?: return Futures.immediateVoidFuture()
        return serve { catalog.play(item) }
    }

    override fun handleAddMediaItems(index: Int, mediaItems: MutableList<MediaItem>): ListenableFuture<*> = serve {
        for (item in mediaItems) catalog.addToQueue(item)
    }

    override fun handleRemoveMediaItems(fromIndex: Int, toIndex: Int): ListenableFuture<*> {
        val doomed = window.items.subList(fromIndex.coerceIn(0, window.items.size), toIndex.coerceIn(0, window.items.size)).toList()
        return serve {
            // highest index first, so the ones still to go keep their indices
            for (item in doomed.sortedByDescending { it.index }) repository.queueRemove(item.index)
        }
    }

    override fun handlePrepare(): ListenableFuture<*> = Futures.immediateVoidFuture()

    override fun handleStop(): ListenableFuture<*> = serve {
        if (server?.isPlaying == true) repository.pause(engine.positionMs())
    }

    override fun handleRelease(): ListenableFuture<*> {
        engine.release()
        return Futures.immediateVoidFuture()
    }

    override fun getPlaceholderMediaItemData(mediaItem: MediaItem): MediaItemData =
        MediaItemData.Builder(mediaItem.mediaId.ifEmpty { "pending" })
            .setMediaItem(mediaItem)
            .setIsPlaceholder(true)
            .build()

    // ------------------------------------------------------------ the queue window

    /**
     * What the car shows as the queue: the play order around the current song. A queue can
     * hold 10 000 songs, far more than the car's queue view (or a binder transaction) can
     * take, so it is a window: a few played songs, the current one, and what comes next.
     */
    private data class Window(val items: List<QueueItem>, val current: Int) {
        companion object {
            val EMPTY = Window(emptyList(), 0)
            private const val BEFORE = 20
            private const val AFTER = 150

            fun of(state: PlayerState?): Window {
                if (state == null) return EMPTY
                val ordered = state.inPlayOrder()
                if (ordered.isEmpty()) return EMPTY
                val pos = ordered.indexOfFirst { it.index == state.queueIndex }.coerceAtLeast(0)
                val from = (pos - BEFORE).coerceAtLeast(0)
                val to = (pos + 1 + AFTER).coerceAtMost(ordered.size)
                return Window(ordered.subList(from, to).toList(), pos - from)
            }
        }
    }

    companion object {
        private val COMMANDS: Player.Commands = Player.Commands.Builder()
            .addAll(
                Player.COMMAND_PLAY_PAUSE,
                Player.COMMAND_PREPARE,
                Player.COMMAND_STOP,
                Player.COMMAND_SEEK_TO_DEFAULT_POSITION,
                Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM,
                Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
                Player.COMMAND_SEEK_TO_PREVIOUS,
                Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
                Player.COMMAND_SEEK_TO_NEXT,
                Player.COMMAND_SEEK_TO_MEDIA_ITEM,
                Player.COMMAND_SET_SHUFFLE_MODE,
                Player.COMMAND_SET_REPEAT_MODE,
                Player.COMMAND_GET_CURRENT_MEDIA_ITEM,
                Player.COMMAND_GET_TIMELINE,
                Player.COMMAND_GET_METADATA,
                Player.COMMAND_SET_MEDIA_ITEM,
                Player.COMMAND_CHANGE_MEDIA_ITEMS,
                Player.COMMAND_GET_AUDIO_ATTRIBUTES,
                Player.COMMAND_GET_VOLUME,
                Player.COMMAND_SET_VOLUME,
                Player.COMMAND_RELEASE,
            )
            .build()
    }
}
