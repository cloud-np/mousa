package dev.mousa.automotive.feature.home

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.state.LibraryEvents
import dev.mousa.automotive.state.listStartIndex
import dev.mousa.automotive.ui.Toasts
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

const val MISSING_MESSAGE = "That file is missing right now — it stays listed and plays again once it is back"

data class HomeData(
    val tracks: List<Track> = emptyList(),
    val total: Int = 0,
    val artists: List<Pair<String, Int>> = emptyList(),
    val recent: List<Track> = emptyList(),
    val loaded: Boolean = false,
)

/** Home reads its own unfiltered copy of the library (newest first), the artists and the recent list. */
class HomeViewModel(private val container: AppContainer) : ViewModel() {
    private val _data = MutableStateFlow(HomeData())
    val data: StateFlow<HomeData> = _data.asStateFlow()
    private val _refreshing = MutableStateFlow(false)
    val refreshing: StateFlow<Boolean> = _refreshing.asStateFlow()

    init {
        refresh()
        viewModelScope.launch { LibraryEvents.changed.collect { refresh() } }
    }

    fun refresh() {
        if (_refreshing.value) return
        _refreshing.value = true
        viewModelScope.launch {
            try {
                val api = container.api
                val library = runCatching { api.tracks(limit = 1000, sort = "added", order = "desc") }
                val artists = runCatching { api.artists().artists }.getOrNull()
                val recent = runCatching { api.recent(24).tracks }
                if (library.isFailure && recent.isFailure) {
                    if (!_data.value.loaded) _data.value = _data.value.copy(loaded = true)
                    return@launch
                }
                val tracks = library.getOrNull()?.tracks ?: _data.value.tracks
                val total = library.getOrNull()?.total ?: _data.value.total
                val byArtist = artists?.map { it.name to it.trackCount }
                    ?: tracks.filter { it.artist.isNotBlank() }.groupingBy { it.artist }.eachCount().toList()
                _data.value = HomeData(
                    tracks = tracks,
                    total = total,
                    artists = byArtist.filter { it.first.isNotBlank() }.sortedByDescending { it.second },
                    recent = recent.getOrNull() ?: _data.value.recent,
                    loaded = true,
                )
            } finally {
                _refreshing.value = false
            }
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
            container.playerSync.command("Play") { playTrack(startId) }
            return
        }
        if (index == null) index = listStartIndex(playable.size, shuffle ?: container.playerSync.state.value?.shuffle ?: false)
        val ids = playable.map { it.id }
        val start = index
        container.playerSync.command("Play") { playQueue(ids, context, start, shuffle) }
    }

    fun playArtist(name: String) {
        val list = _data.value.tracks.filter { it.artist == name }
        play(list, null, "artist:$name")
    }
}
