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
import dev.mousa.automotive.data.QueueItem
import dev.mousa.automotive.data.SearchResult
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.playback.Connection
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.playback.PlayerRepository
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

enum class Screen { Home, NowPlaying, Search, Library, Playlists, Playlist, Queue, Settings }

data class UiState(
    val screen: Screen = Screen.Home,
    val health: HealthResponse? = null,
    val tracks: List<Track> = emptyList(),
    val recent: List<Track> = emptyList(),
    val playlists: List<Playlist> = emptyList(),
    val selectedPlaylist: PlaylistDetail? = null,
    val searchQuery: String = "",
    val searchResults: List<SearchResult> = emptyList(),
    val librarySearch: List<Track> = emptyList(),
    val searching: Boolean = false,
    val downloads: List<DownloadJob> = emptyList(),
    val activeDownloads: Int = 0,
    val player: PlayerState? = null,
    val connection: Connection = Connection.Connecting,
    val busy: Boolean = false,
    val message: String? = null,
    val serverUrl: String = "",
    val token: String = "",
    val deviceName: String = "",
    val deviceId: String = "",
) {
    val connected: Boolean get() = connection == Connection.Online

    /** Whether this car plays the audio (as opposed to remote-controlling another device). */
    val playsHere: Boolean get() = player?.activeDevice?.id != null && player.activeDevice.id == deviceId

    /** The device that plays, when it is not this car. */
    val playingElsewhere: String? get() = player?.activeDevice?.takeIf { it.id != deviceId }?.name
}

/**
 * The screens' state. Playback itself lives in [PlayerRepository] (process-wide), so the car's
 * media centre and these screens always show — and control — the same thing.
 */
class MousaViewModel(application: Application) : AndroidViewModel(application) {

    private val container = (application as MousaApplication).container
    private val api = container.api
    private val repository = container.repository

    private val _ui = MutableStateFlow(
        UiState(
            serverUrl = container.settings.serverUrl,
            token = container.settings.token,
            deviceName = container.settings.deviceName,
            deviceId = container.settings.deviceId,
        ),
    )
    val ui: StateFlow<UiState> = _ui.asStateFlow()

    private val history = ArrayDeque<Screen>()
    private var messageJob: Job? = null

    init {
        repository.start()
        viewModelScope.launch { repository.state.collect { state -> _ui.update { it.copy(player = state) } } }
        viewModelScope.launch {
            var wasOnline = false
            repository.connection.collect { connection ->
                _ui.update { it.copy(connection = connection) }
                // back online after a drop (Wi-Fi regained, server restarted): re-read the library
                if (connection == Connection.Online && !wasOnline) loadLibrary()
                wasOnline = connection == Connection.Online
            }
        }
        viewModelScope.launch { repository.messages.collect { show(it) } }
        viewModelScope.launch {
            while (isActive) {
                if (_ui.value.activeDownloads > 0) refreshDownloads()
                delay(if (_ui.value.activeDownloads > 0) 1_200 else 6_000)
            }
        }
    }

    // ------------------------------------------------------------ helpers

    private fun show(message: String) {
        _ui.update { it.copy(message = message) }
        messageJob?.cancel()
        messageJob = viewModelScope.launch {
            delay(MESSAGE_MS)
            _ui.update { if (it.message == message) it.copy(message = null) else it }
        }
    }

    private fun report(error: Throwable) {
        _ui.update { it.copy(busy = false) }
        show(error.message ?: error.javaClass.simpleName)
    }

    fun clearMessage() = _ui.update { it.copy(message = null) }

    /** Go to [screen], remembering where we came from for Back. */
    fun setScreen(screen: Screen) {
        val current = _ui.value.screen
        if (current == screen) return
        if (screen in ROOTS) history.clear() else history.addLast(current)
        _ui.update { it.copy(screen = screen) }
    }

    /** Back: true when it was handled inside the app. */
    fun back(): Boolean {
        val previous = history.removeLastOrNull()
        if (previous != null) {
            _ui.update { it.copy(screen = previous) }
            return true
        }
        if (_ui.value.screen != Screen.Home) {
            _ui.update { it.copy(screen = Screen.Home) }
            return true
        }
        return false
    }

    /** Cover-art URL for a track, with the auth token appended when one is set. */
    fun coverUrl(track: Track?): String? = track?.let { api.coverUrl(it) }

    /** A server path such as a playlist cover, made absolute. */
    fun coverUrl(path: String?): String? = when {
        path.isNullOrBlank() -> null
        path.startsWith("http://") || path.startsWith("https://") -> path
        else -> api.coverUrl(Track(id = 0, title = "", artUrl = path))
    }

    /** Commands outlive this screen: they run in the process scope. */
    private fun act(block: suspend PlayerRepository.() -> Unit) {
        container.appScope.launch { repository.block() }
    }

    fun refreshAll() = viewModelScope.launch { loadAll() }

    private suspend fun loadAll() {
        refreshHealth()
        loadLibrary()
        refreshDownloads()
        repository.refresh()
    }

    private fun loadLibrary() {
        refreshLibrary()
        refreshPlaylists()
        refreshRecent()
    }

    fun refreshHealth() = viewModelScope.launch {
        runCatching { api.health() }
            .onSuccess { health -> _ui.update { it.copy(health = health) } }
    }

    fun refreshLibrary() = viewModelScope.launch {
        runCatching { api.tracks(limit = 800, sort = "added") }
            .onSuccess { response -> _ui.update { it.copy(tracks = response.tracks.filter { t -> !t.missing }) } }
    }

    fun refreshRecent() = viewModelScope.launch {
        runCatching { api.recent(30) }
            .onSuccess { response -> _ui.update { it.copy(recent = response.tracks.filter { t -> !t.missing }) } }
    }

    fun refreshPlaylists() = viewModelScope.launch {
        runCatching { api.playlists() }
            .onSuccess { response -> _ui.update { it.copy(playlists = response.playlists) } }
    }

    fun refreshDownloads() = viewModelScope.launch {
        runCatching { api.downloads() }
            .onSuccess { response ->
                _ui.update { it.copy(downloads = response.jobs, activeDownloads = response.active) }
            }
    }

    // ------------------------------------------------------------ transport

    fun togglePlay() {
        val playing = _ui.value.player?.isPlaying == true
        // play and pause, never toggle: a toggle sent before the latest state arrived would
        // turn a "play" into a pause somewhere else
        if (playing) {
            // read the car's audio position here, on the main thread (the player lives there)
            val audible = PlayerHolder.audiblePositionMs()
            act { pause(audible) }
        } else {
            act { resume() }
        }
    }

    fun next() = act { next() }
    fun previous() = act { previous() }

    fun seek(positionMs: Long) = act { seek(positionMs) }

    fun setVolume(volume: Float) = act { setVolume(volume) }
    fun toggleMute() {
        val muted = _ui.value.player?.muted == true
        act { setMuted(!muted) }
    }

    fun toggleShuffle() {
        val shuffle = _ui.value.player?.shuffle == true
        act { setShuffle(!shuffle) }
    }

    fun cycleRepeat() = act { cycleRepeat() }

    fun playHere() = act { transferHere() }

    fun playOn(deviceId: String) {
        val audible = PlayerHolder.audiblePositionMs()
        act { transferTo(deviceId, audible) }
    }

    fun playNext(track: Track) {
        act { queueAdd(track.id, next = true) }
        show("\"${track.title}\" plays next")
    }

    fun addToQueue(track: Track) {
        act { queueAdd(track.id, next = false) }
        show("Added \"${track.title}\" to the queue")
    }

    fun jumpTo(item: QueueItem) = act { jumpTo(item.index) }

    fun removeFromQueue(item: QueueItem) = act { queueRemove(item.index) }

    // ------------------------------------------------------------ library & playback

    /** Play [tracks] from [index] as the queue for [context] — a playlist from the song tapped. */
    fun playList(tracks: List<Track>, context: String?, index: Int = 0) =
        act { playList(tracks, context, index) }

    fun shuffleList(tracks: List<Track>, context: String?) =
        act { playList(tracks, context, shuffle = true) }

    fun playTrack(trackId: Long) = act { playTrack(trackId) }

    fun playPlaylist(playlistId: Long, shuffle: Boolean = false) = viewModelScope.launch {
        try {
            val detail = api.playlist(playlistId)
            _ui.update { it.copy(selectedPlaylist = detail) }
            if (shuffle) shuffleList(detail.tracks, "playlist:$playlistId") else playList(detail.tracks, "playlist:$playlistId")
        } catch (error: Throwable) {
            report(error)
        }
    }

    fun openPlaylist(playlistId: Long) = viewModelScope.launch {
        // show what we have at once, then the full list
        val known = _ui.value.playlists.firstOrNull { it.id == playlistId }
        if (known != null && _ui.value.selectedPlaylist?.playlist?.id != playlistId) {
            _ui.update { it.copy(selectedPlaylist = PlaylistDetail(known, emptyList())) }
        }
        setScreen(Screen.Playlist)
        try {
            val detail = api.playlist(playlistId)
            _ui.update { it.copy(selectedPlaylist = detail, busy = false) }
        } catch (error: Throwable) {
            report(error)
        }
    }

    fun createPlaylist(name: String) = viewModelScope.launch {
        try {
            val playlist = api.createPlaylist(name)
            refreshPlaylists()
            show("Created \"${playlist.name}\"")
        } catch (error: Throwable) {
            report(error)
        }
    }

    fun deletePlaylist(playlistId: Long) = viewModelScope.launch {
        try {
            api.deletePlaylist(playlistId)
            _ui.update { it.copy(selectedPlaylist = null) }
            back()
            refreshPlaylists()
        } catch (error: Throwable) {
            report(error)
        }
    }

    fun addToPlaylist(playlistId: Long, trackId: Long) = viewModelScope.launch {
        try {
            api.addToPlaylist(playlistId, trackId)
            refreshPlaylists()
            show("Added to playlist")
        } catch (error: Throwable) {
            report(error)
        }
    }

    fun scan() = viewModelScope.launch {
        _ui.update { it.copy(busy = true) }
        try {
            val report = api.scan()
            refreshLibrary()
            _ui.update { it.copy(busy = false) }
            show("Scanned ${report.files} files (+${report.added} new)")
        } catch (error: Throwable) {
            report(error)
        }
    }

    // ------------------------------------------------------------ search & downloads

    private var searchJob: Job? = null

    fun onSearchQueryChange(query: String) {
        _ui.update { it.copy(searchQuery = query) }
        searchJob?.cancel()
        if (query.isBlank()) {
            _ui.update { it.copy(searchResults = emptyList(), librarySearch = emptyList(), searching = false) }
            return
        }
        searchJob = viewModelScope.launch {
            delay(350)
            _ui.update { it.copy(searching = true) }
            // your own songs first (they play at once), then YouTube Music
            runCatching { api.tracks(limit = 30, query = query) }
                .onSuccess { response -> _ui.update { it.copy(librarySearch = response.tracks.filter { t -> !t.missing }) } }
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
            show("Downloading \"${result.title}\"")
        } catch (error: Throwable) {
            report(error)
        }
    }

    // ------------------------------------------------------------ settings

    fun saveSettings(serverUrl: String, token: String, deviceName: String) = viewModelScope.launch {
        container.settings.save(serverUrl, token, deviceName)
        _ui.update {
            it.copy(
                serverUrl = container.settings.serverUrl,
                token = container.settings.token,
                deviceName = container.settings.deviceName,
                tracks = emptyList(),
                playlists = emptyList(),
                recent = emptyList(),
            )
        }
        PlayerHolder.catalog(getApplication()).invalidate()
        repository.restart()
        loadAll()
    }

    companion object {
        const val SEARCH_LIMIT = 20
        private const val MESSAGE_MS = 4_000L
        private val ROOTS = setOf(Screen.Home, Screen.Search, Screen.Library, Screen.Playlists, Screen.Settings)
    }
}
