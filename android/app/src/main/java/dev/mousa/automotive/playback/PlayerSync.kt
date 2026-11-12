package dev.mousa.automotive.playback

import dev.mousa.automotive.data.ApiException
import dev.mousa.automotive.data.MousaApi
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.offline.Offline
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException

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
            runCatching { publish(api.player()) }.onFailure {
                // the server can't be reached: open on the last state it gave (the phone then drives itself)
                if (_state.value == null) PlayerHolder.loadSnapshot()?.let { snapshot -> publish(snapshot) }
            }
            api.playerEvents().collect { publish(it) }
        }
    }

    fun stop() {
        stream?.cancel()
        stream = null
    }

    /** Server address or token changed: forget what the old one said and reconnect. */
    /**
     * Reconnect. [forget] drops the last state first: right for a new server or account, wrong
     * for a reconnect under a new device name (the screen would blank until the stream answers).
     */
    fun restart(forget: Boolean = true) {
        val wasRunning = stream?.isActive == true
        stop()
        if (forget) _state.value = null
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
            // with the server out of reach the phone drives itself: the same buttons act on the player
            if (withContext(Dispatchers.Main) { PlayerHolder.runLocal(label) }) return@launch
            runCatching { publish(api.action()) }
                .onFailure {
                    PlayerHolder.log("$label failed: ${it.message}")
                    if (it is IOException && it !is ApiException) {
                        Offline.reportNetworkFailure()
                    } else {
                        // the server refused: say why, as the web app's toast does
                        dev.mousa.automotive.ui.Toasts.show(it.message?.takeIf { m -> m.isNotBlank() } ?: "$label failed")
                    }
                }
        }
    }
}
