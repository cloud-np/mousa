package dev.mousa.automotive.state

import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.Playlist
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** App-wide data several screens read (the playlists list, for menus and the library). */
object AppData {
    private val _playlists = MutableStateFlow<List<Playlist>>(emptyList())
    val playlists: StateFlow<List<Playlist>> = _playlists.asStateFlow()

    /** Reload the playlists from the server; keeps the old list when it can't be reached. */
    suspend fun refreshPlaylists(container: AppContainer) {
        runCatching { container.api.playlists().playlists }.onSuccess { _playlists.value = it }
    }
}
