package dev.mousa.automotive.playback

import dev.mousa.automotive.data.MousaApi
import dev.mousa.automotive.data.PlayerState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * The server's player state for this process: one event stream, opened by the playback
 * service and kept while it runs, so the car keeps following the server with no screen
 * open (Android Auto never shows the app's own activity).
 *
 * Every state, from the stream or from a command's reply, goes through [publish]: it drops
 * states older than the newest one seen (a slow reply must not undo a newer change) and
 * mirrors the rest onto the player on the main thread.
 */
class PlayerSync(private val api: MousaApi, private val scope: CoroutineScope) {

    private val _state = MutableStateFlow<PlayerState?>(null)
    val state: StateFlow<PlayerState?> = _state.asStateFlow()

    private var stream: Job? = null

    /** Open the event stream (idempotent). */
    fun start() {
        if (stream?.isActive == true) return
        stream = scope.launch {
            runCatching { publish(api.player()) }
            api.playerEvents().collect { publish(it) }
        }
    }

    fun stop() {
        stream?.cancel()
        stream = null
    }

    /** Server address or token changed: forget what the old one said and reconnect. */
    fun restart() {
        val wasRunning = stream?.isActive == true
        stop()
        _state.value = null
        if (wasRunning) start()
    }

    suspend fun publish(state: PlayerState) {
        val current = _state.value
        if (current != null && state.updatedAt < current.updatedAt) return
        _state.value = state
        withContext(Dispatchers.Main) { PlayerHolder.applyState(state) }
    }

    /** Run a player command and apply the state it returns; failures are reported, not thrown. */
    fun command(label: String, action: suspend MousaApi.() -> PlayerState) {
        scope.launch {
            runCatching { publish(api.action()) }
                .onFailure { PlayerHolder.log("$label failed: ${it.message}") }
        }
    }
}
