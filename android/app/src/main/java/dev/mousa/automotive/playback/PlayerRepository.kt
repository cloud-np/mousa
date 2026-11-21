package dev.mousa.automotive.playback

import dev.mousa.automotive.data.ApiException
import dev.mousa.automotive.data.LiveEvent
import dev.mousa.automotive.data.MousaApi
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.data.QueueItem
import dev.mousa.automotive.data.Track
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Whether the car can talk to the server right now. */
sealed interface Connection {
    data object Connecting : Connection
    data object Online : Connection
    data class Offline(val reason: String) : Connection
    data class Unauthorized(val reason: String) : Connection
}

/**
 * The server-owned player, held for the whole process.
 *
 * It used to live in the screen's ViewModel, so with the screen closed — or blocked by the
 * car while driving — nothing listened to the server: the car's media panel showed stale
 * songs and the buttons did nothing. Now the playback service starts it, and the car's
 * media centre, the steering-wheel buttons and the app's own screens all share it.
 *
 * Every command goes through one queue ([commandLock]) so that, for example, "play this
 * playlist" and the "play" the car sends right after it reach the server in that order.
 */
class PlayerRepository(
    private val api: MousaApi,
    private val scope: CoroutineScope,
) {
    private val _state = MutableStateFlow<PlayerState?>(null)
    val state: StateFlow<PlayerState?> = _state.asStateFlow()

    private val _connection = MutableStateFlow<Connection>(Connection.Connecting)
    val connection: StateFlow<Connection> = _connection.asStateFlow()

    private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 8)
    /** Short, human messages for a failed command ("Next failed: …"). */
    val messages: SharedFlow<String> = _messages.asSharedFlow()

    private val commandLock = Mutex()
    private var liveJob: Job? = null
    /** Shows "offline" only when a dropped stream stays down; a quick reopen goes unnoticed. */
    private var offlineTimer: Job? = null

    val deviceId: String get() = api.deviceId

    /** Whether this car is the device that plays [state]. */
    fun isActiveHere(state: PlayerState? = _state.value): Boolean =
        state?.activeDevice?.id != null && state.activeDevice.id == api.deviceId

    // ------------------------------------------------------------ live state

    /** Open the event stream if it is not open. Safe to call any number of times. */
    @Synchronized
    fun start() {
        if (liveJob?.isActive == true) return
        liveJob = scope.launch {
            api.playerEvents().collect { event -> handle(event) }
        }
    }

    /** Drop everything and reconnect: after the server address, token or car name changed. */
    @Synchronized
    fun restart() {
        liveJob?.cancel()
        liveJob = null
        _state.value = null
        _connection.value = Connection.Connecting
        start()
    }

    private fun handle(event: LiveEvent) {
        when (event) {
            LiveEvent.Connected -> online()
            is LiveEvent.State -> {
                online()
                accept(event.state)
            }
            is LiveEvent.Clock -> {
                val held = _state.value ?: return
                val frame = event.frame
                if (frame.updatedAt == held.updatedAt && frame.trackId == held.track?.id) {
                    _state.value = held.copy(
                        isPlaying = frame.isPlaying,
                        positionMs = frame.positionMs,
                        positionUpdatedAt = frame.positionUpdatedAt,
                        durationMs = frame.durationMs,
                    )
                } else if (frame.updatedAt > held.updatedAt) {
                    // a state frame was missed: catch up
                    refresh()
                }
            }
            is LiveEvent.Devices -> {
                val held = _state.value ?: return
                _state.value = held.copy(devices = event.devices)
            }
            is LiveEvent.Disconnected -> {
                val error = event.error
                if (error is ApiException && error.status == 401) {
                    offlineTimer?.cancel()
                    _connection.value = Connection.Unauthorized(error.message)
                } else if (_connection.value !is Connection.Offline && offlineTimer?.isActive != true) {
                    val reason = error.message ?: error.javaClass.simpleName
                    offlineTimer = scope.launch {
                        kotlinx.coroutines.delay(OFFLINE_AFTER_MS)
                        _connection.value = Connection.Offline(reason)
                    }
                }
            }
        }
    }

    private fun online() {
        offlineTimer?.cancel()
        offlineTimer = null
        _connection.value = Connection.Online
    }

    /**
     * Take a state unless it is older than the one held: `updatedAt` only grows, so a reply
     * that arrives after a newer broadcast must not undo it.
     */
    fun accept(state: PlayerState) {
        val held = _state.value
        if (held != null && state.updatedAt > 0 && state.updatedAt < held.updatedAt) return
        // a reply carries no device list changes of its own; keep the freshest list
        _state.value = if (state.devices.isEmpty() && held != null && held.devices.isNotEmpty()) {
            state.copy(devices = held.devices)
        } else {
            state
        }
    }

    /** Read the player once (start-up, or after a missed frame). */
    fun refresh(): Job = scope.launch {
        runCatching { api.player() }
            .onSuccess {
                if (_connection.value !is Connection.Unauthorized) online()
                accept(it)
            }
            .onFailure { error ->
                if (error is ApiException && error.status == 401) {
                    _connection.value = Connection.Unauthorized(error.message)
                }
            }
    }

    /** The current state, reading it from the server if none has arrived yet. */
    suspend fun current(): PlayerState? {
        _state.value?.let { return it }
        return runCatching { api.player() }.getOrNull()?.also { accept(it) }
    }

    // ------------------------------------------------------------ commands

    /**
     * Run one server command in order with the others and take the state it returns.
     * [claim]: play it in this car (a play pressed in the car is a play in the car).
     * [quiet]: the engine's own reports; a failure is not worth a message.
     */
    suspend fun run(
        label: String,
        claim: Boolean = false,
        quiet: Boolean = false,
        block: suspend () -> PlayerState,
    ): PlayerState? = commandLock.withLock {
        try {
            if (claim) claimPlayback()
            block().also { accept(it) }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Throwable) {
            if (!quiet) _messages.tryEmit("$label failed: ${error.message ?: error.javaClass.simpleName}")
            if (error is ApiException && error.status == 401) {
                _connection.value = Connection.Unauthorized(error.message)
            }
            null
        }
    }

    fun launch(label: String, claim: Boolean = false, block: suspend () -> PlayerState): Job =
        scope.launch { run(label, claim, block = block) }

    /** Make this car the device that plays, when another one is. */
    private suspend fun claimPlayback() {
        val held = _state.value ?: runCatching { api.player() }.getOrNull()?.also { accept(it) }
        val active = held?.activeDevice
        if (active != null && active.id != api.deviceId) {
            accept(api.transfer())
        }
    }

    suspend fun resume(): PlayerState? = run("Play") {
        val held = _state.value
        val active = held?.activeDevice
        if (active != null && active.id != api.deviceId) api.transfer(play = true) else api.play()
    }

    suspend fun pause(positionMs: Long?): PlayerState? = run("Pause") {
        api.pause(positionMs?.takeIf { isActiveHere() })
    }

    suspend fun next(): PlayerState? = run("Next") { api.next() }

    suspend fun previous(skip: Boolean = false): PlayerState? = run("Previous") { api.previous(skip) }

    suspend fun seek(positionMs: Long): PlayerState? = run("Seek") { api.seek(positionMs) }

    suspend fun setShuffle(enabled: Boolean): PlayerState? = run("Shuffle") { api.setShuffle(enabled) }

    suspend fun setRepeat(mode: String): PlayerState? = run("Repeat") { api.setRepeat(mode) }

    suspend fun cycleRepeat(): PlayerState? {
        val next = when (_state.value?.repeat ?: "off") {
            "off" -> "all"
            "all" -> "one"
            else -> "off"
        }
        return setRepeat(next)
    }

    suspend fun setVolume(volume: Float): PlayerState? = run("Volume") { api.setVolume(volume) }

    suspend fun setMuted(muted: Boolean): PlayerState? = run("Mute") { api.setMuted(muted) }

    /** Play [tracks] from [startIndex] in this car, as the queue for [context]. */
    suspend fun playList(
        tracks: List<Track>,
        context: String?,
        startIndex: Int = 0,
        shuffle: Boolean? = null,
    ): PlayerState? {
        val playable = tracks.filter { !it.missing }
        if (playable.isEmpty()) {
            _messages.tryEmit("Nothing here can be played")
            return null
        }
        // indices shift when missing songs are left out: start on the song that was picked
        val picked = tracks.getOrNull(startIndex)
        val start = picked?.let { p -> playable.indexOfFirst { it.id == p.id } }?.takeIf { it >= 0 } ?: 0
        return run("Play", claim = true) {
            api.playQueue(
                trackIds = playable.map { it.id },
                context = context,
                startIndex = if (shuffle == true) null else start,
                shuffle = shuffle,
            )
        }
    }

    suspend fun playTrack(trackId: Long): PlayerState? = run("Play", claim = true) { api.playTrack(trackId) }

    suspend fun queueAdd(trackId: Long, next: Boolean = true): PlayerState? =
        run(if (next) "Play next" else "Add to queue") { api.queueAdd(trackId, next) }

    suspend fun queueRemove(queueIndex: Int): PlayerState? = run("Remove") { api.queueRemove(queueIndex) }

    /** "Play here": move playback to this car, resuming it. */
    suspend fun transferHere(): PlayerState? = run("Play here") { api.transfer(play = true) }

    /** Move playback to another device; [audibleMs] is where this car's audio is, when it plays here. */
    suspend fun transferTo(deviceId: String, audibleMs: Long?): PlayerState? = run("Move playback") {
        api.transfer(deviceId = deviceId, play = true, positionMs = audibleMs?.takeIf { isActiveHere() })
    }

    /**
     * Jump to the queue entry with [queueIndex], as the web app's queue does: the queue is
     * rebuilt from that song on in play order, so skipped songs are not played again, and the
     * songs the user queued stay next (those queued above a picked queued song are skipped).
     */
    suspend fun jumpTo(queueIndex: Int): PlayerState? {
        val state = current() ?: return null
        if (state.track != null && state.queueIndex == queueIndex) return seek(0)
        val ordered = state.inPlayOrder()
        val from = ordered.indexOfFirst { it.index == queueIndex }
        val target = ordered.getOrNull(from) ?: return null
        if (target.track.missing) {
            _messages.tryEmit("That song's file is not on the server")
            return null
        }
        val currentPos = state.currentPlayPosition(ordered)
        val upcoming = if (currentPos >= 0) ordered.drop(currentPos + 1) else ordered
        val queuedSet = state.queued.toSet()
        val mine: List<QueueItem> = upcoming.takeWhile { it.index in queuedSet }
        val picked = mine.indexOf(target)
        val stillQueued = (if (picked >= 0) mine.drop(picked + 1) else mine).filter { !it.track.missing }
        val rest = ordered.drop(from + 1).filter { !it.track.missing && it !in mine }
        val tracks = listOf(target) + stillQueued + rest
        return run("Play", claim = true) {
            api.playQueue(
                trackIds = tracks.map { it.track.id },
                context = state.context,
                startIndex = 0,
                keepOrder = true,
                queued = stillQueued.size,
            )
        }
    }

    // ------------------------------------------------------------ the engine's reports

    /** This car's audio for that item ended on its own. */
    suspend fun reportFinished(trackId: Long, queueIndex: Int): PlayerState? =
        run("Finished", quiet = true) { api.finished(trackId, queueIndex) }

    /** Make the server clock follow what this car actually plays. */
    suspend fun reportPosition(state: PlayerState, positionMs: Long, isPlaying: Boolean): PlayerState? {
        val track = state.track ?: return null
        if (state.sessionId.isBlank()) return null
        return run("Sync", quiet = true) {
            api.sync(state.sessionId, track.id, state.queueIndex, positionMs, isPlaying, state.updatedAt)
        }
    }

    private companion object {
        const val OFFLINE_AFTER_MS = 4_000L
    }
}
