package dev.mousa.automotive.vm

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.mousa.automotive.MousaApplication
import dev.mousa.automotive.data.DownloadJob
import dev.mousa.automotive.data.HealthResponse
import dev.mousa.automotive.data.Playlist
import dev.mousa.automotive.data.PlaylistDetail
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.data.SearchResult
import dev.mousa.automotive.data.Track
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

enum class Screen { Home, Search, Library, Playlists, Playlist, Queue, Settings }

data class UiState(
    val screen: Screen = Screen.Home,
    val health: HealthResponse? = null,
    val tracks: List<Track> = emptyList(),
    val playlists: List<Playlist> = emptyList(),
    val selectedPlaylist: PlaylistDetail? = null,
    val searchQuery: String = "",
    val searchResults: List<SearchResult> = emptyList(),
    val searching: Boolean = false,
    val downloads: List<DownloadJob> = emptyList(),
    val activeDownloads: Int = 0,
    val player: PlayerState? = null,
    val connected: Boolean = false,
    val busy: Boolean = false,
    val message: String? = null,
    val serverUrl: String = "",
    val token: String = "",
)

class MousaViewModel(application: Application) : AndroidViewModel(application) {

    private val container = (application as MousaApplication).container
    private val api = container.api

    private val _ui = MutableStateFlow(
        UiState(
            serverUrl = container.settings.serverUrl,
            token = container.settings.token,
        ),
    )
    val ui: StateFlow<UiState> = _ui.asStateFlow()

    init {
        // the playback service owns the server's event stream; show what it hears
        viewModelScope.launch {
            container.playerSync.state.collect { state ->
                if (state != null) _ui.update { it.copy(player = state, connected = true) }
            }
        }
        viewModelScope.launch {
            while (isActive) {
                if (_ui.value.activeDownloads > 0) refreshDownloads()
                delay(if (_ui.value.activeDownloads > 0) 1_200 else 6_000)
            }
        }
        viewModelScope.launch { loadAll() }
    }

    // ------------------------------------------------------------ helpers

    private suspend fun applyServerState(state: PlayerState) {
        container.playerSync.publish(state)
    }

    private fun report(error: Throwable) {
        _ui.update { it.copy(message = error.message ?: error.javaClass.simpleName, busy = false) }
    }

    fun clearMessage() = _ui.update { it.copy(message = null) }

    fun setScreen(screen: Screen) = _ui.update { it.copy(screen = screen) }

    val deviceName: String get() = container.settings.deviceName

    /** Whether this phone is the device that plays (the others are remote controls). */
    fun thisDevicePlays(player: PlayerState?): Boolean =
        player?.activeDevice?.id == container.settings.deviceId

    /** Cover-art URL for a track, with the auth token appended when one is set. */
    fun coverUrl(track: Track?): String? = track?.let { container.api.coverUrl(it) }

    suspend fun loadAll() {
        refreshHealth()
        refreshLibrary()
        refreshPlaylists()
        refreshDownloads()
        runCatching { applyServerState(api.player()) }
    }

    fun refreshHealth() = viewModelScope.launch {
        runCatching { api.health() }
            .onSuccess { health -> _ui.update { it.copy(health = health, connected = true) } }
            .onFailure { error ->
                _ui.update { it.copy(connected = false, message = "Cannot reach the mousa server: ${error.message}") }
            }
    }

    fun refreshLibrary() = viewModelScope.launch {
        runCatching { api.tracks(limit = 800) }
            .onSuccess { response -> _ui.update { it.copy(tracks = response.tracks) } }
            .onFailure { report(it) }
    }

    fun refreshPlaylists() = viewModelScope.launch {
        runCatching { api.playlists() }
            .onSuccess { response -> _ui.update { it.copy(playlists = response.playlists) } }
            .onFailure { report(it) }
    }

    fun refreshDownloads() = viewModelScope.launch {
        runCatching { api.downloads() }
            .onSuccess { response ->
                _ui.update { it.copy(downloads = response.jobs, activeDownloads = response.active) }
            }
            .onFailure { /* keep the previous list; downloads are not critical */ }
    }

    private fun playerAction(label: String, action: suspend () -> PlayerState) {
        viewModelScope.launch {
            try {
                applyServerState(action())
            } catch (error: Throwable) {
                report(error)
                _ui.update { it.copy(message = "$label failed: ${error.message}") }
            }
        }
    }

    // ------------------------------------------------------------ transport

    /** Play/pause sent as what it means (remote controls never send toggle; see docs/API.md). */
    fun toggle() {
        val playing = _ui.value.player?.isPlaying ?: false
        playerAction("Play/pause") { if (playing) api.pause() else api.play() }
    }

    /** "Listen here": move playback to this phone. */
    fun listenHere() = playerAction("Listen here") { api.playHere() }
    fun next() = playerAction("Next") { api.next() }
    fun previous() = playerAction("Previous") { api.previous() }
    fun seek(positionMs: Long) = playerAction("Seek") { api.seek(positionMs) }
    fun setVolume(volume: Float) = playerAction("Volume") { api.setVolume(volume) }
    fun toggleShuffle() = playerAction("Shuffle") { api.setShuffle(!(_ui.value.player?.shuffle ?: false)) }
    fun cycleRepeat() {
        val current = _ui.value.player?.repeat ?: "off"
        val next = when (current) {
            "off" -> "all"
            "all" -> "one"
            else -> "off"
        }
        playerAction("Repeat") { api.setRepeat(next) }
    }

    fun queueAdd(trackId: Long) = playerAction("Queue") { api.queueAdd(trackId, next = true) }

    // ------------------------------------------------------------ library & playback

    fun playTrack(trackId: Long) = viewModelScope.launch {
        try {
            val tracks = _ui.value.tracks
            val index = tracks.indexOfFirst { it.id == trackId }
            val state = if (index >= 0) {
                api.playQueue(tracks.map { it.id }, "library", index)
            } else {
                api.playTrack(trackId)
            }
            applyServerState(state)
        } catch (error: Throwable) {
            report(error)
        }
    }

    fun playTracks(tracks: List<Track>, context: String) = viewModelScope.launch {
        if (tracks.isEmpty()) return@launch
        try {
            applyServerState(api.playQueue(tracks.map { it.id }, context, 0))
        } catch (error: Throwable) {
            report(error)
        }
    }

    fun playPlaylist(playlistId: Long) = viewModelScope.launch {
        try {
            val detail = api.playlist(playlistId)
            _ui.update { it.copy(selectedPlaylist = detail, screen = Screen.Playlist) }
            if (detail.tracks.isNotEmpty()) {
                applyServerState(api.playQueue(detail.tracks.map { it.id }, "playlist:$playlistId", 0))
            }
        } catch (error: Throwable) {
            report(error)
        }
    }

    fun openPlaylist(playlistId: Long) = viewModelScope.launch {
        try {
            val detail = api.playlist(playlistId)
            _ui.update { it.copy(selectedPlaylist = detail, screen = Screen.Playlist, busy = false) }
        } catch (error: Throwable) {
            report(error)
        }
    }

    fun createPlaylist(name: String) = viewModelScope.launch {
        try {
            val playlist = api.createPlaylist(name)
            refreshPlaylists()
            _ui.update { it.copy(message = "Created \"${playlist.name}\"") }
        } catch (error: Throwable) {
            report(error)
        }
    }

    fun deletePlaylist(playlistId: Long) = viewModelScope.launch {
        try {
            api.deletePlaylist(playlistId)
            _ui.update { it.copy(selectedPlaylist = null, screen = Screen.Playlists) }
            refreshPlaylists()
        } catch (error: Throwable) {
            report(error)
        }
    }

    fun addToPlaylist(playlistId: Long, trackId: Long) = viewModelScope.launch {
        try {
            api.addToPlaylist(playlistId, trackId)
            refreshPlaylists()
            _ui.update { it.copy(message = "Added to playlist") }
        } catch (error: Throwable) {
            report(error)
        }
    }

    fun scan() = viewModelScope.launch {
        _ui.update { it.copy(busy = true) }
        try {
            val report = api.scan()
            refreshLibrary()
            dev.mousa.automotive.state.LibraryEvents.emit()
            _ui.update { it.copy(busy = false, message = "Scanned ${report.files} files (+${report.added} new)") }
        } catch (error: Throwable) {
            report(error)
        }
    }

    // ------------------------------------------------------------ search & downloads

    fun onSearchQueryChange(query: String) {
        _ui.update { it.copy(searchQuery = query) }
        if (query.isBlank()) {
            _ui.update { it.copy(searchResults = emptyList(), searching = false) }
            return
        }
        search(query)
    }

    private var searchJob: kotlinx.coroutines.Job? = null

    private fun search(query: String) {
        searchJob?.cancel()
        searchJob = viewModelScope.launch {
            delay(350)
            _ui.update { it.copy(searching = true) }
            try {
                val response = api.search(query, SEARCH_LIMIT)
                _ui.update { it.copy(searchResults = response.results, searching = false) }
            } catch (error: Throwable) {
                _ui.update { it.copy(searching = false) }
                report(error)
            }
        }
    }

    fun download(result: SearchResult) = viewModelScope.launch {
        try {
            api.download(result.videoId, result.title, result.artist)
            refreshDownloads()
            _ui.update { it.copy(message = "Queued \"${result.title}\"") }
        } catch (error: Throwable) {
            report(error)
        }
    }

    // ------------------------------------------------------------ settings

    fun saveSettings(serverUrl: String, token: String) = viewModelScope.launch {
        container.settings.save(serverUrl, token)
        container.playerSync.restart()
        _ui.update { it.copy(serverUrl = container.settings.serverUrl, token = container.settings.token, connected = false) }
        loadAll()
    }

    companion object {
        const val SEARCH_LIMIT = 20
    }
}
