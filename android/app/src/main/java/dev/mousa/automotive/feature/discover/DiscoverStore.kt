package dev.mousa.automotive.feature.discover

import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.ApiException
import dev.mousa.automotive.data.DownloadItem
import dev.mousa.automotive.state.LibraryEvents
import dev.mousa.automotive.state.listStartIndex
import dev.mousa.automotive.data.Shelf
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.data.YtItem
import dev.mousa.automotive.offline.Offline
import dev.mousa.automotive.state.AppData
import dev.mousa.automotive.data.PlaylistCard
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.ui.ToastKind
import dev.mousa.automotive.ui.Toasts
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.io.IOException

/** A page opened from Discover; they stack, and back pops one. */
sealed interface DiscoverDetail {
    data class ShelfPage(val shelf: Shelf) : DiscoverDetail

    /** an album, a playlist, or a radio ("Because you listened to ...") */
    data class ListPage(
        val listType: String, // "album" | "playlist" | "radio"
        val title: String,
        val subtitle: String,
        val thumbnailUrl: String?,
        val playlistId: String,
        val videoId: String?,
        val items: List<YtItem>?,
        val error: String?,
    ) : DiscoverDetail

    data class MoodPage(
        val title: String,
        val params: String,
        val color: String?,
        val shelves: List<Shelf>?,
        val error: String?,
    ) : DiscoverDetail
}

enum class DiscoverFilter { All, Library, Youtube, Popular } // Popular: discover playlists (PopularPlaylists.kt)

data class DiscoverState(
    /** null until the first load */
    val library: List<Shelf>? = null,
    /** the library shelves were built on this device (server out of reach) */
    val libraryLocal: Boolean = false,
    val youtube: List<Shelf>? = null,
    val youtubeError: String? = null,
    val youtubeLoading: Boolean = false,
    val filter: DiscoverFilter = DiscoverFilter.All,
    val stack: List<DiscoverDetail> = emptyList(),
    /** why downloading cannot work (yt-dlp missing on the server), or null */
    val downloadBlocked: String? = null,
)

/**
 * The Discover page's data and actions (DiscoverScreen draws it): web/src/discover.ts. Lives for
 * the whole app run so the page keeps its shelves between tab switches; an account change resets it.
 */
class DiscoverStore private constructor(private val container: AppContainer) {
    private val api get() = container.api
    private val scope get() = container.appScope
    private val _state = MutableStateFlow(DiscoverState())
    val state: StateFlow<DiscoverState> = _state.asStateFlow()

    private var loadedAt = 0L
    private var loading: Job? = null
    private var tokenSeen = container.settings.token

    /** Video ids to play as soon as their download lands (id to title). */
    private val playWhenReady = linkedMapOf<String, String>()
    private var watcher: Job? = null

    private fun toast(message: String, kind: ToastKind = ToastKind.Info) = Toasts.show(message, kind)

    private fun networkError(err: Throwable) = err !is ApiException

    private fun describe(err: Throwable): String =
        if (networkError(err)) "The server is out of reach." else (err.message ?: "error")

    // ------------------------------------------------------------ loading

    /** Library shelves from what the device holds (the playlists): the server is out of reach. */
    private fun localLibraryShelves(): List<Shelf> {
        val playlists = AppData.playlists.value.filter { it.trackCount > 0 }
        if (playlists.isEmpty()) return emptyList()
        return listOf(
            Shelf(
                id = "your-playlists", title = "Your playlists", source = "library", order = 40, layout = "playlists",
                playlists = playlists.map { PlaylistCard(it) },
            ),
        )
    }

    private suspend fun loadLibrary() {
        if (!Offline.serverReachable.value) {
            _state.update { it.copy(library = localLibraryShelves(), libraryLocal = true) }
            return
        }
        try {
            val shelves = api.discover().shelves
            _state.update { it.copy(library = shelves, libraryLocal = false) }
        } catch (err: CancellationException) {
            throw err
        } catch (err: Exception) {
            _state.update { it.copy(library = localLibraryShelves(), libraryLocal = true) }
            if (!networkError(err)) toast("Discover: ${err.message}", ToastKind.Error)
        }
    }

    private suspend fun loadYoutube() {
        if (!Offline.serverReachable.value) {
            _state.update { it.copy(youtubeLoading = false) }
            return
        }
        _state.update { it.copy(youtubeLoading = true) }
        try {
            val answer = api.discoverYoutube()
            _state.update { it.copy(youtube = answer.shelves, youtubeError = answer.error, youtubeLoading = false) }
        } catch (err: CancellationException) {
            throw err
        } catch (err: Exception) {
            // keep what was shown before; only say why there is nothing when there is nothing
            _state.update { it.copy(youtubeLoading = false, youtubeError = if (networkError(err)) null else err.message) }
        }
    }

    private suspend fun loadHealth() {
        runCatching { api.health() }.onSuccess { h ->
            val blocked = if (h.ytdlpAvailable) null
            else "Downloading is unavailable: ${h.ytdlpError?.takeIf { it.isNotEmpty() } ?: "yt-dlp is not installed on the server"}"
            _state.update { it.copy(downloadBlocked = blocked) }
        }
    }

    /** Load both halves (at most one load at a time; [force] ignores the freshness window). */
    fun load(force: Boolean = false) {
        if (container.settings.token != tokenSeen) {
            tokenSeen = container.settings.token
            loadedAt = 0
            playWhenReady.clear()
            _state.value = DiscoverState()
        }
        if (loading?.isActive == true) return
        if (!force && _state.value.library != null && System.currentTimeMillis() - loadedAt < STALE_AFTER_MS) return
        loading = scope.launch {
            coroutineScope {
                launch { loadLibrary() }
                launch { loadYoutube() }
                launch { loadHealth() }
            }
            loadedAt = System.currentTimeMillis()
        }
    }

    /** The server came back: the device-built shelves give way to the real ones. */
    fun serverBack() {
        val s = _state.value
        if (s.libraryLocal || s.youtube == null) load(force = true)
    }

    /** The Discover tab was chosen: back to its top page, fresh if it has gone stale. */
    fun enter() {
        if (_state.value.stack.isNotEmpty()) _state.update { it.copy(stack = emptyList()) }
        load()
    }

    fun setFilter(filter: DiscoverFilter) = _state.update { it.copy(filter = filter) }

    fun back(): Boolean {
        if (_state.value.stack.isEmpty()) return false
        _state.update { it.copy(stack = it.stack.dropLast(1)) }
        return true
    }

    fun showAll(shelf: Shelf) {
        // a radio lists all of itself (50 songs), not just the shelf's 20
        if (shelf.layout == "youtube" && !shelf.playlistId.isNullOrEmpty()) {
            openList(
                DiscoverDetail.ListPage(
                    "radio", shelf.title, shelf.subtitle ?: "", shelf.items.firstOrNull()?.thumbnailUrl,
                    shelf.playlistId, shelf.seedVideoId, null, null,
                ),
            )
            return
        }
        _state.update { it.copy(stack = it.stack + DiscoverDetail.ShelfPage(shelf)) }
    }

    fun openItemList(item: YtItem) {
        val playlistId = item.playlistId ?: return
        openList(
            DiscoverDetail.ListPage(
                if (item.type == "album") "album" else "playlist",
                item.title, item.subtitle, item.thumbnailUrl, playlistId, null, null, null,
            ),
        )
    }

    private fun patchList(playlistId: String, change: (DiscoverDetail.ListPage) -> DiscoverDetail.ListPage) {
        _state.update { s ->
            s.copy(stack = s.stack.map { if (it is DiscoverDetail.ListPage && it.playlistId == playlistId) change(it) else it })
        }
    }

    private fun openList(detail: DiscoverDetail.ListPage) {
        _state.update { it.copy(stack = it.stack + detail) }
        scope.launch {
            try {
                val items = api.discoverList(detail.playlistId, detail.videoId).items
                patchList(detail.playlistId) { it.copy(items = items, error = null) }
            } catch (err: CancellationException) {
                throw err
            } catch (err: Exception) {
                patchList(detail.playlistId) { it.copy(items = emptyList(), error = describe(err)) }
            }
        }
    }

    fun openMood(title: String, params: String, color: String?) {
        _state.update { it.copy(stack = it.stack + DiscoverDetail.MoodPage(title, params, color, null, null)) }
        fun patch(change: (DiscoverDetail.MoodPage) -> DiscoverDetail.MoodPage) = _state.update { s ->
            s.copy(stack = s.stack.map { if (it is DiscoverDetail.MoodPage && it.params == params) change(it) else it })
        }
        scope.launch {
            try {
                val page = api.discoverMood(params)
                // shelf ids repeat from one mood page to the next: make them this page's own
                val shelves = page.shelves.map { it.copy(id = "${it.id}-$params") }
                patch { it.copy(title = page.title ?: title, shelves = shelves, error = null) }
            } catch (err: CancellationException) {
                throw err
            } catch (err: Exception) {
                patch { it.copy(shelves = emptyList(), error = describe(err)) }
            }
        }
    }

    // ------------------------------------------------------------ playing

    /** Play [tracks] as a queue from [startId] (null: the first). */
    fun playTracks(tracks: List<Track>, startId: Long?, context: String) {
        val playable = tracks.filter { !it.missing }
        if (playable.isEmpty()) {
            toast("Nothing to play")
            return
        }
        val index = startId?.let { id -> playable.indexOfFirst { it.id == id }.takeIf { it >= 0 } }
            ?: listStartIndex(playable.size, container.playerSync.state.value?.shuffle ?: false)
        container.playerSync.command("Play", offline = { PlayerHolder.playLocal(playable, startId) }) {
            playQueue(playable.map { it.id }, context, index)
        }
    }

    fun playTrack(id: Long) =
        container.playerSync.command("Play", offline = { PlayerHolder.playLocalIds(listOf(id), id) }) { playTrack(id) }

    /** Play library tracks known only by id (a YouTube list's downloaded songs). */
    fun playIds(ids: List<Long>, context: String) {
        if (ids.isEmpty()) {
            toast("Nothing to play")
            return
        }
        val start = listStartIndex(ids.size, container.playerSync.state.value?.shuffle ?: false)
        container.playerSync.command("Play", offline = { PlayerHolder.playLocalIds(ids, null) }) { playQueue(ids, context, start) }
    }

    fun playShelf(shelf: Shelf, startId: Long? = null) = playTracks(shelf.tracks, startId, "discover:${shelf.id}")

    fun playArtist(name: String) {
        scope.launch {
            runCatching {
                val tracks = api.tracks(limit = 1000, query = name).tracks.filter { it.artist == name }
                playTracks(tracks, null, "artist:$name")
            }.onFailure { toast("Play: ${it.message}", ToastKind.Error) }
        }
    }

    fun playPlaylist(id: Long) {
        scope.launch {
            runCatching {
                val tracks = api.playlist(id).tracks
                playTracks(tracks, null, "playlist:$id")
            }.onFailure { toast("Play: ${it.message}", ToastKind.Error) }
        }
    }

    fun playList(list: DiscoverDetail.ListPage) {
        // the songs of the open list that are already here
        val ids = (list.items ?: emptyList()).mapNotNull { it.trackId }
        playIds(ids, "discover:${list.playlistId}")
    }

    // ------------------------------------------------------------ downloads

    private data class Downloaded(val queued: Int, val ready: Map<String, Long>)

    private fun markDownloaded(done: Map<String, Long>) {
        if (done.isEmpty()) return
        fun mark(items: List<YtItem>) = items.map { item ->
            val trackId = item.videoId?.let { done[it] }
            if (trackId == null || item.trackId == trackId) item else item.copy(downloaded = true, trackId = trackId)
        }
        fun markShelf(shelf: Shelf) = if (shelf.layout == "youtube") shelf.copy(items = mark(shelf.items)) else shelf
        _state.update { s ->
            s.copy(
                youtube = s.youtube?.map(::markShelf),
                stack = s.stack.map { d ->
                    when (d) {
                        is DiscoverDetail.ShelfPage -> d.copy(shelf = markShelf(d.shelf))
                        is DiscoverDetail.MoodPage -> d.copy(shelves = d.shelves?.map(::markShelf))
                        is DiscoverDetail.ListPage -> d.copy(items = d.items?.let(::mark))
                    }
                },
            )
        }
    }

    private suspend fun download(items: List<YtItem>, playlistId: Long? = null): Downloaded {
        val wanted = items.filter { it.videoId != null && (playlistId != null || !it.downloaded) }
        if (wanted.isEmpty()) return Downloaded(0, emptyMap())
        val answer = api.downloadItems(
            wanted.map { DownloadItem(it.videoId!!, it.title, it.artist.ifEmpty { null }, it.thumbnailUrl) },
            playlistId,
        )
        val ready = linkedMapOf<String, Long>()
        for (job in answer.jobs) if (job.status == "done" && job.trackId != null) ready[job.videoId] = job.trackId
        // on the server already (another account downloaded it): in this library now
        for (entry in answer.inLibrary) ready[entry.videoId] = entry.trackId
        if (ready.isNotEmpty()) LibraryEvents.emit()
        return Downloaded(answer.jobs.size - ready.size, ready)
    }

    /** Watch the downloads while a song waits to play (the web client's downloads poll). */
    private fun startWatcher() {
        if (watcher?.isActive == true) return
        watcher = scope.launch {
            while (playWhenReady.isNotEmpty()) {
                delay(2000)
                val jobs = try { api.downloads().jobs } catch (e: CancellationException) { throw e } catch (e: Exception) { continue }
                val done = HashMap<String, Long>()
                for (job in jobs) {
                    if (job.status == "done" && job.trackId != null) done[job.videoId] = job.trackId
                    val title = playWhenReady[job.videoId] ?: continue
                    if (job.status == "done" && job.trackId != null) {
                        playWhenReady.remove(job.videoId)
                        LibraryEvents.emit()
                        playTrack(job.trackId)
                    } else if (job.status == "error" || job.status == "canceled") {
                        playWhenReady.remove(job.videoId)
                        if (job.status == "error") toast("“$title” could not be downloaded${job.error?.let { ": $it" } ?: ""}", ToastKind.Error)
                    }
                }
                markDownloaded(done)
            }
        }
    }

    private fun guarded(label: String, block: suspend () -> Unit) {
        scope.launch {
            try {
                block()
            } catch (err: CancellationException) {
                throw err
            } catch (err: Exception) {
                toast("$label: ${if (networkError(err)) "The server is out of reach." else err.message}", ToastKind.Error)
            }
        }
    }

    /** Download a YouTube song and play it as soon as it is in the library (at once if it already is). */
    fun downloadAndPlay(item: YtItem) = guarded("Download") {
        val known = item.trackId
        if (known != null) {
            playTrack(known)
            return@guarded
        }
        _state.value.downloadBlocked?.let { toast(it); return@guarded }
        val videoId = item.videoId ?: return@guarded
        val ready = download(listOf(item)).ready
        val trackId = ready[videoId]
        if (trackId != null) {
            markDownloaded(ready)
            playTrack(trackId)
            return@guarded
        }
        playWhenReady[videoId] = item.title
        startWatcher()
        toast("Downloading “${item.title}” — it plays as soon as it is ready")
    }

    fun downloadOnly(item: YtItem) = guarded("Download") {
        _state.value.downloadBlocked?.let { toast(it); return@guarded }
        val ready = download(listOf(item)).ready
        markDownloaded(ready)
        toast(if (ready.isNotEmpty()) "Already in your library" else "Downloading “${item.title}”")
    }

    /** Download every track of the open list (into a new playlist named after it, with [asPlaylist]). */
    fun downloadList(list: DiscoverDetail.ListPage, asPlaylist: Boolean) = guarded("Download") {
        val items = list.items ?: return@guarded
        val blocked = _state.value.downloadBlocked
        if (blocked != null && items.any { !it.downloaded }) {
            toast(blocked)
            return@guarded
        }
        val playlistId = if (asPlaylist) api.createPlaylist(list.title).id else null
        val result = download(items, playlistId)
        markDownloaded(result.ready)
        if (asPlaylist) AppData.refreshPlaylists(container)
        if (result.queued == 0) {
            toast(if (asPlaylist) "Saved “${list.title}” — every song was already in your library" else "Every song is already in your library")
        } else {
            toast("Downloading ${result.queued} song${if (result.queued == 1) "" else "s"}${if (asPlaylist) " into “${list.title}”" else ""}")
        }
    }

    companion object {
        private const val STALE_AFTER_MS = 3 * 60_000L
        private var instance: DiscoverStore? = null

        fun of(container: AppContainer): DiscoverStore =
            instance?.takeIf { it.container === container } ?: DiscoverStore(container).also { instance = it }
    }
}
