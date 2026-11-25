package dev.mousa.automotive.state

import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.FriendsOverview
import dev.mousa.automotive.data.Playlist
import dev.mousa.automotive.ui.Toasts
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

// ---- friends & sharing ---- (state.friends on the web)

/** What the Friends page shows and the nav badge counts; there is no offline friends list. */
object FriendsData {
    private val _overview = MutableStateFlow<FriendsOverview?>(null)
    val overview: StateFlow<FriendsOverview?> = _overview.asStateFlow()

    private val _shared = MutableStateFlow<List<Playlist>>(emptyList())
    val shared: StateFlow<List<Playlist>> = _shared.asStateFlow()

    /** Friend requests waiting for my answer (the nav badge). */
    val incomingCount: Int get() = _overview.value?.incoming?.size ?: 0

    /** Reload from the server; keeps what it has when the server can't be reached. */
    suspend fun refresh(container: AppContainer) {
        val api = container.api
        runCatching { api.friends() }.onSuccess { _overview.value = it }
        runCatching { api.sharedPlaylists().playlists }.onSuccess { _shared.value = it }
    }

    private val _changes = MutableSharedFlow<Unit>(extraBufferCapacity = 1, onBufferOverflow = BufferOverflow.DROP_OLDEST)
    /** The server said my friends or requests changed (AppContainer reloads on it). */
    val changes: SharedFlow<Unit> = _changes

    fun changed() {
        _changes.tryEmit(Unit)
    }

    /** [refresh], then a toast for anyone new asking: the badge alone is easy to miss (friendsChanged on the web). */
    suspend fun refreshAndAnnounce(container: AppContainer) {
        val before = _overview.value
        val known = before?.incoming?.map { it.id }?.toSet() ?: emptySet()
        refresh(container)
        if (before == null) return
        val fresh = _overview.value?.incoming.orEmpty().filter { it.id !in known }
        when {
            fresh.size == 1 -> Toasts.show("${fresh[0].name} wants to be friends")
            fresh.size > 1 -> Toasts.show("${fresh.size} new friend requests")
        }
    }

    /** Another account (or sign-out): a different set of friends. */
    fun clear() {
        _overview.value = null
        _shared.value = emptyList()
    }
}
