package dev.mousa.automotive.state

import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.FriendsOverview
import dev.mousa.automotive.data.Playlist
import kotlinx.coroutines.flow.MutableStateFlow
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

    /** Another account (or sign-out): a different set of friends. */
    fun clear() {
        _overview.value = null
        _shared.value = emptyList()
    }
}
