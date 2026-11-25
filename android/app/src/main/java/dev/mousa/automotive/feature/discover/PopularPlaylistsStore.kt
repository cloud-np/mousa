package dev.mousa.automotive.feature.discover

import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.ApiException
import dev.mousa.automotive.data.PopularCard
import dev.mousa.automotive.data.PopularShelf
import dev.mousa.automotive.data.PopularTrack
import dev.mousa.automotive.feature.search.Preview
import dev.mousa.automotive.offline.Offline
import dev.mousa.automotive.state.AppData
import dev.mousa.automotive.ui.ToastKind
import dev.mousa.automotive.ui.Toasts
import dev.mousa.automotive.ui.nav.Route
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

// ---- discover playlists / covers ----

/** A popular shelf with the place it takes among Discover's others (web discover-playlists.ts loadPopular). */
data class PopularRow(val shelf: PopularShelf, val order: Int)

/** A page opened from the popular shelves; they stack, and back pops one. */
sealed interface PopularPage {
    data class ShelfPage(val row: PopularRow) : PopularPage

    /** one playlist's preview: its tracks (null until they arrive), the cover and count from the playlist itself */
    data class PlaylistPage(
        val card: PopularCard,
        val tracks: List<PopularTrack>?,
        val truncated: Boolean,
        val error: String?,
    ) : PopularPage
}

data class PopularState(
    /** null until the first answer */
    val rows: List<PopularRow>? = null,
    val loading: Boolean = false,
    val stack: List<PopularPage> = emptyList(),
    /** the card whose import is starting (the import button is busy) */
    val importing: String? = null,
)

internal fun importKey(card: PopularCard) = "${card.source}:${card.id}"

/**
 * Discover's popular playlists (web/src/discover-playlists.ts): Spotify's and YouTube Music's
 * well-known playlists as shelves, a preview page for one, and "Import to library". Loaded in a
 * request of its own, apart from the other shelves, so a slow source never holds the page up.
 */
class PopularStore private constructor(private val container: AppContainer) {
    private val api get() = container.api
    private val scope get() = container.appScope
    private val _state = MutableStateFlow(PopularState())
    val state: StateFlow<PopularState> = _state.asStateFlow()

    private var loadedAt = 0L
    private var loading: Job? = null
    private var tokenSeen = container.settings.token

    private fun networkError(err: Throwable) = err !is ApiException

    /** The popular shelves (own request). Whatever fails leaves the page as it was; it never toasts. */
    fun load(force: Boolean = false) {
        if (container.settings.token != tokenSeen) {
            tokenSeen = container.settings.token
            loadedAt = 0
            _state.value = PopularState()
        }
        if (loading?.isActive == true) return
        if (!force && _state.value.rows != null && System.currentTimeMillis() - loadedAt < STALE_AFTER_MS) return
        if (!Offline.serverReachable.value) {
            _state.update { it.copy(loading = false) }
            return
        }
        _state.update { it.copy(loading = true) }
        loading = scope.launch {
            try {
                val rows = api.discoverPlaylists().shelves.mapIndexed { i, shelf ->
                    PopularRow(shelf, HEADLINE_ORDER[shelf.id] ?: (ORDER_BASE + i))
                }
                _state.update { it.copy(rows = rows, loading = false) }
                loadedAt = System.currentTimeMillis()
            } catch (err: CancellationException) {
                throw err
            } catch (err: Exception) {
                _state.update { it.copy(loading = false) }
                if (!networkError(err)) android.util.Log.w("mousa", "discover playlists: ${err.message}")
            }
        }
    }

    /** The server came back: fetch if nothing is here yet. */
    fun serverBack() {
        if (_state.value.rows.isNullOrEmpty()) load(force = true)
    }

    /** The Discover tab was chosen: back to its top page. */
    fun enter() {
        if (_state.value.stack.isNotEmpty()) {
            Preview.stop()
            _state.update { it.copy(stack = emptyList()) }
        }
    }

    fun back(): Boolean {
        if (_state.value.stack.isEmpty()) return false
        Preview.stop()
        _state.update { it.copy(stack = it.stack.dropLast(1)) }
        return true
    }

    fun showAll(row: PopularRow) = _state.update { it.copy(stack = it.stack + PopularPage.ShelfPage(row)) }

    private fun patchPage(card: PopularCard, change: (PopularPage.PlaylistPage) -> PopularPage.PlaylistPage) {
        _state.update { s ->
            s.copy(stack = s.stack.map { p ->
                if (p is PopularPage.PlaylistPage && p.card.source == card.source && p.card.id == card.id) change(p) else p
            })
        }
    }

    fun open(card: PopularCard) {
        _state.update { it.copy(stack = it.stack + PopularPage.PlaylistPage(card, null, false, null)) }
        scope.launch {
            try {
                val answer = api.discoverPlaylist(card.source, card.id)
                // the page's own card is fuller than the shelf's (title, cover and count from the playlist itself)
                patchPage(card) {
                    it.copy(
                        card = card.copy(
                            title = answer.playlist.title.ifEmpty { card.title },
                            description = answer.playlist.description.ifEmpty { card.description },
                            coverUrl = answer.playlist.coverUrl ?: card.coverUrl,
                            trackCount = answer.playlist.trackCount ?: card.trackCount,
                            url = answer.playlist.url.ifEmpty { card.url },
                        ),
                        tracks = answer.tracks, truncated = answer.truncated, error = null,
                    )
                }
            } catch (err: CancellationException) {
                throw err
            } catch (err: Exception) {
                patchPage(card) {
                    it.copy(tracks = emptyList(), error = if (networkError(err)) "The server is out of reach." else err.message ?: "error")
                }
            }
        }
    }

    /** The same import job as Import's own: Spotify by its link, YouTube Music by `{youtubePlaylistId}`; the Import page shows its progress. */
    fun import(card: PopularCard) {
        if (_state.value.importing != null) return
        _state.update { it.copy(importing = importKey(card)) }
        scope.launch {
            try {
                val result = if (card.source == "spotify") api.createImportJob(url = card.url) else api.createYoutubePlaylistImport(card.id)
                val job = result.job
                val plural = { n: Int -> if (n == 1) "" else "s" }
                when {
                    result.upgraded -> Toasts.show("“${job.name}” now imports the whole playlist: ${result.added} more track${plural(result.added)}", ToastKind.Ok)
                    result.existing -> Toasts.show("“${job.name}” is already being imported — here it is")
                    else -> Toasts.show("Importing “${job.name}”: ${job.total} track${plural(job.total)}, matched ${job.batchSize} at a time", ToastKind.Ok)
                }
                runCatching { AppData.refreshPlaylists(container) }
                // the Import page shows the job's progress (and what needs a look)
                Preview.stop()
                _state.update { it.copy(stack = emptyList()) }
                container.navigator.tab(Route.Import)
            } catch (err: CancellationException) {
                throw err
            } catch (err: Exception) {
                Toasts.show("Import: ${if (networkError(err)) "The server is out of reach." else err.message}", ToastKind.Error)
            } finally {
                _state.update { it.copy(importing = null) }
            }
        }
    }

    companion object {
        private const val STALE_AFTER_MS = 3 * 60_000L

        /** Where the shelves go among the others (library 10…70, YouTube Music 20…90): the two headline ones come early, the rest after. */
        private val HEADLINE_ORDER = mapOf("spotify-charts" to 15, "yt-trending" to 25)
        private const val ORDER_BASE = 100

        private var instance: PopularStore? = null

        fun of(container: AppContainer): PopularStore =
            instance?.takeIf { it.container === container } ?: PopularStore(container).also { instance = it }
    }
}

// ---- end discover playlists / covers ----
