package dev.mousa.automotive.playback

import dev.mousa.automotive.data.ApiException
import dev.mousa.automotive.data.MousaApi
import dev.mousa.automotive.data.PlayerEvent
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.state.FriendsData
import dev.mousa.automotive.state.GiftsData
import dev.mousa.automotive.offline.Offline
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import dev.mousa.automotive.ui.ToastKind
import dev.mousa.automotive.ui.Toasts
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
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
            api.events().collect { event ->
                when (event) {
                    is PlayerEvent.State -> publish(event.state)
                    // a friend request came in or was answered; `hello` opens every stream, so a
                    // reconnect catches up on whatever changed while it was down
                    PlayerEvent.Friends -> FriendsData.changed()
                    is PlayerEvent.Hello -> {
                        FriendsData.changed()
                        GiftsData.changed() // ---- song gifts ----
                    }
                    // ---- song gifts ---- a song came in, or one I sent was opened / reacted to / unsent
                    is PlayerEvent.Gifts -> GiftsData.event(event.event)
                    else -> Unit
                }
            }
        }
    }

    fun stop() {
        stream?.cancel()
        stream = null
    }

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

    private val _starting = MutableStateFlow(0)

    /** A command that starts or changes the song is on its way: the UI shows it was heard. */
    val starting: StateFlow<Boolean> = _starting.map { it > 0 }.stateIn(scope, SharingStarted.Eagerly, false)

    /**
     * Run a player command and apply the state it returns; failures are reported, not thrown.
     * [offline] is what the command means with the server out of reach (web main.ts command's
     * `offline`), e.g. `{ PlayerHolder.playLocal(tracks, startId) }` for a list started here.
     * Transport commands from the app's own buttons have one by their label
     * ([PlayerHolder.localVersion]); a command with neither says it needs the server.
     */
    fun command(label: String, offline: (() -> Unit)? = null, action: suspend MousaApi.() -> PlayerState) {
        scope.launch {
            val starts = label in STARTS
            if (starts) _starting.update { it + 1 }
            try {
                run(label, offline ?: PlayerHolder.localVersion(label), action)
            } finally {
                if (starts) _starting.update { it - 1 }
            }
        }
    }

    private suspend fun run(label: String, offline: (() -> Unit)?, action: suspend MousaApi.() -> PlayerState) {
        if (PlayerHolder.inLocalMode) {
            // A stale "offline" must not swallow the press: ask the server first where acting
            // here could be wrong (web backOnline) — a remote control for another device, or a
            // command with no offline version. Otherwise act at once.
            if ((offline == null || PlayerHolder.anotherDeviceWasPlaying()) && Offline.checkServer()) {
                PlayerHolder.awaitServerMode()
            }
            if (PlayerHolder.inLocalMode) {
                withContext(Dispatchers.Main) { offline?.invoke() ?: Toasts.show(PlayerHolder.NEEDS_SERVER) }
                return
            }
        }
        try {
            publish(api.action())
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            PlayerHolder.log("$label failed: ${error.message}")
            if (error !is IOException || error is ApiException) {
                // the server refused: say why, as the web app's toast does
                Toasts.show(error.message?.takeIf { it.isNotBlank() } ?: "$label failed", ToastKind.Error)
                runCatching { publish(api.player()) }
                return
            }
            // No answer. Either the server is gone (then the command still happens, on the phone)
            // or one answer got lost on the way (then the server may well have done it).
            if (!Offline.checkServer()) {
                withContext(Dispatchers.Main) {
                    if (offline != null) {
                        PlayerHolder.goLocal()
                        offline()
                    } else {
                        Toasts.show("Can't reach the server", ToastKind.Error)
                    }
                }
                return
            }
            val again = if (label in IDEMPOTENT) runCatching { publish(api.action()) }.isSuccess else false
            if (!again) runCatching { publish(api.player()) }
        }
    }

    private companion object {
        /** Commands that start a song or move to another: the player shows they are on their way. */
        val STARTS = setOf(
            "Play", "Play library", "Play playlist", "Play download", "Play artist", "Jump",
            "Listen here", "Play here", "Transfer", "Next", "Previous",
        )

        /** Commands that mean the same sent twice: sent again when only the answer got lost. */
        val IDEMPOTENT = setOf(
            "Play", "Play library", "Play playlist", "Play download", "Play artist", "Pause", "Seek",
            "Volume", "Mute", "Repeat", "Shuffle", "Autoplay", "Listen here", "Play here",
        )
    }
}
