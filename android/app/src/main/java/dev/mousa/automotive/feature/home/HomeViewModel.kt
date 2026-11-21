package dev.mousa.automotive.feature.home

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.offline.Offline
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.state.LibraryEvents
import dev.mousa.automotive.state.listStartIndex
import dev.mousa.automotive.ui.Toasts
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

const val MISSING_MESSAGE = "That file is missing right now — it stays listed and plays again once it is back"

data class HomeData(
    val tracks: List<Track> = emptyList(),
    val total: Int = 0,
    val artists: List<Pair<String, Int>> = emptyList(),
    val recent: List<Track> = emptyList(),
    val loaded: Boolean = false,
    /** The library could not be loaded and nothing was ever loaded: show a retry, not the empty state. */
    val failed: Boolean = false,
)

/** Home reads its own unfiltered copy of the library (newest first), the artists and the recent list. */
class HomeViewModel(private val container: AppContainer) : ViewModel() {
    private val _data = MutableStateFlow(HomeData())
    val data: StateFlow<HomeData> = _data.asStateFlow()
    private val _refreshing = MutableStateFlow(false)
    val refreshing: StateFlow<Boolean> = _refreshing.asStateFlow()

    private var inFlight = false

    init {
        refresh()
        viewModelScope.launch { LibraryEvents.changed.collect { refresh(silent = true) } }
        // opened offline before the phone's downloads were read: show them once they are
        viewModelScope.launch {
            Offline.downloaded.collect { if (it.isNotEmpty() && _data.value.failed) refresh(silent = true) }
        }
        // the recently played shelf follows the song that plays (web main.ts refreshRecent on a track change)
        viewModelScope.launch {
            container.playerSync.state.map { it?.track?.id }.distinctUntilChanged().drop(1).collect { refreshRecent() }
        }
    }

    /** [silent]: no pull-to-refresh spinner (entering the page, library events). */
    fun refresh(silent: Boolean = false) {
        if (inFlight) return
        inFlight = true
        if (!silent) _refreshing.value = true
        viewModelScope.launch {
            try {
                val api = container.api
                val library = runCatching { api.tracks(limit = 1000, sort = "added", order = "desc") }
                val artists = runCatching { api.artists().artists }.getOrNull()
                val recent = runCatching { api.recent(24).tracks }
                val previous = _data.value
                if (library.isFailure && recent.isFailure) {
                    // keep what is shown. A first load with the server out of reach shows the songs
                    // downloaded on this phone (web: the offline snapshot); only with none of those
                    // either does it say it failed (not "your library is empty")
                    val stored = if (previous.tracks.isEmpty()) Offline.storedTracks() else emptyList()
                    _data.value = if (stored.isNotEmpty()) {
                        HomeData(
                            tracks = stored,
                            total = stored.size,
                            artists = stored.filter { it.artist.isNotBlank() }.groupingBy { it.artist }.eachCount()
                                .toList().sortedByDescending { it.second },
                            loaded = true,
                        )
                    } else {
                        previous.copy(loaded = true, failed = previous.tracks.isEmpty())
                    }
                    return@launch
                }
                val tracks = library.getOrNull()?.tracks ?: previous.tracks
                val total = library.getOrNull()?.total ?: previous.total
                val byArtist = artists?.map { it.name to it.trackCount }
                    ?: tracks.filter { it.artist.isNotBlank() }.groupingBy { it.artist }.eachCount().toList()
                _data.value = HomeData(
                    tracks = tracks,
                    total = total,
                    artists = byArtist.filter { it.first.isNotBlank() }.sortedByDescending { it.second },
                    recent = recent.getOrNull() ?: previous.recent,
                    loaded = true,
                    failed = library.isFailure && tracks.isEmpty(),
                )
            } finally {
                inFlight = false
                _refreshing.value = false
            }
        }
    }

    /** Only the "recently played" shelf. */
    private fun refreshRecent() {
        viewModelScope.launch {
            runCatching { container.api.recent(24).tracks }.onSuccess { recent -> _data.value = _data.value.copy(recent = recent) }
        }
    }

    fun scan() {
        viewModelScope.launch {
            runCatching { container.api.scan() }
                .onSuccess {
                    Toasts.show("Scanned ${it.files} files (+${it.added} new)")
                    LibraryEvents.emit()
                }
                .onFailure { Toasts.show(it.message ?: "Scan failed") }
        }
    }

    /** Play a list from a song (or from the top / a random song when [startId] is null). */
    fun play(list: List<Track>, startId: Long?, context: String?, shuffle: Boolean? = null) {
        val track = startId?.let { id -> list.firstOrNull { it.id == id } }
        if (track?.missing == true) {
            Toasts.show(MISSING_MESSAGE)
            return
        }
        val playable = list.filter { !it.missing }
        if (playable.isEmpty()) return
        var index = startId?.let { id -> playable.indexOfFirst { it.id == id }.takeIf { it >= 0 } }
        if (startId != null && index == null) {
            container.playerSync.command("Play", offline = { PlayerHolder.playLocal(list, startId) }) { playTrack(startId) }
            return
        }
        if (index == null) index = listStartIndex(playable.size, shuffle ?: container.playerSync.state.value?.shuffle ?: false)
        val ids = playable.map { it.id }
        val start = index
        val startTrackId = ids.getOrNull(start)
        container.playerSync.command("Play", offline = { PlayerHolder.playLocal(playable, startTrackId) }) { playQueue(ids, context, start, shuffle) }
    }

    /** Play an artist's songs: the loaded copy first, else the server's search (web main.ts:1031). */
    fun playArtist(name: String) {
        val loaded = _data.value.tracks.filter { it.artist == name }
        if (loaded.any { !it.missing }) {
            play(loaded, null, "artist:$name")
            return
        }
        viewModelScope.launch {
            val found = runCatching { container.api.tracks(query = name, limit = 1000).tracks }.getOrNull().orEmpty()
                .filter { it.artist == name && !it.missing }
            if (found.isEmpty()) Toasts.show("Nothing to play") else play(found, null, "artist:$name")
        }
    }
}
