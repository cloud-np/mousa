package dev.mousa.automotive.ui.menu

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.mousa.automotive.data.Playlist
import dev.mousa.automotive.data.SearchResult
import dev.mousa.automotive.data.Track

/** Where a track menu was opened, which decides its entries (remove from playlist / queue ...). */
data class TrackMenuContext(
    val playlistId: Long? = null,
    val queueIndex: Int? = null,
    val source: String = "library",
)

sealed interface MenuRequest {
    data class Track(val track: dev.mousa.automotive.data.Track, val context: TrackMenuContext) : MenuRequest
    data class Playlist(val playlist: dev.mousa.automotive.data.Playlist) : MenuRequest
    data class PickPlaylist(val trackIds: List<Long>, val video: SearchResult? = null) : MenuRequest
}

/** The open menu, if any. Features call these; `MenuHost` renders `request`. */
object Menus {
    var request by mutableStateOf<MenuRequest?>(null)
        private set

    fun track(track: Track, context: TrackMenuContext = TrackMenuContext()) {
        request = MenuRequest.Track(track, context)
    }

    fun playlist(playlist: Playlist) {
        request = MenuRequest.Playlist(playlist)
    }

    fun pickPlaylist(trackIds: List<Long>, video: SearchResult? = null) {
        request = MenuRequest.PickPlaylist(trackIds, video)
    }

    fun dismiss() {
        request = null
    }
}
