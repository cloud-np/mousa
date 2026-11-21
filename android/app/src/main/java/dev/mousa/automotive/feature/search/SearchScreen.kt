package dev.mousa.automotive.feature.search

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.ApiException
import dev.mousa.automotive.data.DownloadItem
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.data.SearchResult
import dev.mousa.automotive.offline.Offline
import dev.mousa.automotive.state.LibraryEvents
import dev.mousa.automotive.state.SearchIntent
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.EmptyState
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaDanger
import dev.mousa.automotive.ui.MousaLine
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.ScreenHeader
import dev.mousa.automotive.ui.SectionHeader
import dev.mousa.automotive.ui.ToastKind
import dev.mousa.automotive.ui.Toasts
import dev.mousa.automotive.ui.TrackRow
import dev.mousa.automotive.ui.formatDuration
import dev.mousa.automotive.ui.menu.Menus
import dev.mousa.automotive.ui.nav.LocalContainer
import dev.mousa.automotive.ui.nav.LocalNavigator
import dev.mousa.automotive.ui.nav.Route
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.io.IOException

/**
 * Search state, kept across leaving and coming back to the page (the web keeps it in its
 * global state). Searches run on the app scope, debounced as in web/src/main.ts.
 */
private object SearchModel {
    var query by mutableStateOf("")
    var results by mutableStateOf<List<SearchResult>>(emptyList())
    var suggestions by mutableStateOf<List<String>>(emptyList())
    var loading by mutableStateOf(false)
    var failed by mutableStateOf<String?>(null)
    /** The request never reached a server that was reachable a moment ago: not "No results". */
    var unreachable by mutableStateOf(false)
    /** Query the shown results answer, for the "No results" text. */
    var searched by mutableStateOf("")
    var downloadBlocked by mutableStateOf("")

    private var searchJob: Job? = null
    private var suggestJob: Job? = null

    fun onInput(container: AppContainer, value: String) {
        query = value
        searchJob?.cancel()
        suggestJob?.cancel()
        if (value.isBlank()) {
            results = emptyList()
            suggestions = emptyList()
            loading = false
            failed = null
            unreachable = false
            searched = ""
            return
        }
        suggestJob = container.appScope.launch { delay(150); suggest(container, value) }
        searchJob = container.appScope.launch { delay(350); search(container, value) }
    }

    fun submit(container: AppContainer, value: String) {
        searchJob?.cancel()
        suggestJob?.cancel()
        suggestions = emptyList()
        searchJob = container.appScope.launch { search(container, value) }
    }

    fun pick(container: AppContainer, value: String) {
        query = value
        submit(container, value)
    }

    fun clear() {
        searchJob?.cancel()
        suggestJob?.cancel()
        query = ""
        results = emptyList()
        suggestions = emptyList()
        loading = false
        failed = null
        unreachable = false
        searched = ""
    }

    fun retry(container: AppContainer) {
        val value = query.trim()
        if (value.isNotEmpty()) submit(container, value)
    }

    private suspend fun search(container: AppContainer, value: String) {
        loading = true
        failed = null
        unreachable = false
        try {
            val response = container.api.search(value, 20)
            // only the query still in the box may write results
            if (query.trim() == value.trim()) {
                results = response.results
                searched = value.trim()
            }
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: ApiException) {
            // ApiException is an IOException too: the server answered, with an error
            failed = e.message
            Toasts.show("Search failed: ${e.message}", ToastKind.Error)
        } catch (e: IOException) {
            // offline: the banner already says why nothing comes back; with the server
            // reachable the failure is its own state, not an empty result (main.ts search)
            if (Offline.serverReachable.value) unreachable = true
        } catch (e: Exception) {
            failed = e.message ?: "unknown error"
            Toasts.show("Search failed: ${e.message}", ToastKind.Error)
        } finally {
            loading = false
        }
    }

    /** Completions are best-effort and stale-guarded; never surfaced as a failure. */
    private suspend fun suggest(container: AppContainer, value: String) {
        val trimmed = value.trim()
        if (trimmed.length < 2) {
            suggestions = emptyList()
            return
        }
        try {
            val response = container.api.suggest(trimmed)
            if (query.trim() == trimmed) suggestions = response.suggestions
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Exception) {
        }
    }

    /** Ask again without the spinner or the page changing: only the marks for songs now in the library matter. */
    suspend fun refreshQuietly(container: AppContainer, value: String) {
        try {
            val response = container.api.search(value, 20)
            if (query.trim() == value) results = response.results
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Exception) {
        }
    }

    fun markDownloaded(videoId: String, trackId: Long) {
        results = results.map { if (it.videoId == videoId) it.copy(downloaded = true, trackId = trackId) else it }
    }
}

@Composable
fun SearchScreen() {
    val container = LocalContainer.current
    val navigator = LocalNavigator.current
    val context = LocalContext.current
    val reachable by Offline.serverReachable.collectAsState()
    val playerState by container.playerSync.state.collectAsState()

    // a query another screen wants searched (an artist, a song): take it, search, clear it
    val wanted = SearchIntent.query
    LaunchedEffect(wanted) {
        if (wanted != null) {
            SearchModel.pick(container, wanted)
            SearchIntent.query = null
        }
    }

    // the library changed (a download finished ...): the results' "In library" marks follow
    LaunchedEffect(Unit) {
        LibraryEvents.changed.collect {
            val shown = SearchModel.searched
            if (shown.isNotBlank() && SearchModel.query.trim() == shown) SearchModel.refreshQuietly(container, shown)
        }
    }

    // its controls are on this page: leaving it stops the preview
    DisposableEffect(Unit) { onDispose { Preview.release() } }

    // the player making a sound again stops the preview
    var wasPlaying by remember { mutableStateOf(playerState?.isPlaying == true) }
    LaunchedEffect(playerState?.isPlaying) {
        val now = playerState?.isPlaying == true
        if (now && !wasPlaying) Preview.stop()
        wasPlaying = now
    }

    // why downloading cannot work (yt-dlp missing on the server)
    LaunchedEffect(reachable) {
        if (!reachable) return@LaunchedEffect
        runCatching { container.api.health() }.onSuccess { health ->
            SearchModel.downloadBlocked =
                if (health.ytdlpAvailable) ""
                else "Downloading is unavailable: ${health.ytdlpError ?: "yt-dlp is not installed on the server"}"
        }
    }

    if (!reachable) {
        EmptyState(
            "Needs the server — you're offline",
            "Searching YouTube Music happens on the server. This page comes back once the server is reachable; your downloaded songs keep playing meanwhile.",
        )
        return
    }

    val songs = SearchModel.results.filter { it.kind == "song" }
    val videos = SearchModel.results.filter { it.kind != "song" }
    val query = SearchModel.query

    fun download(result: SearchResult) {
        container.appScope.launch {
            try {
                val response = container.api.downloadItems(
                    listOf(DownloadItem(result.videoId, result.title, result.artist, result.thumbnailUrl)),
                )
                val ready = response.inLibrary.find { it.videoId == result.videoId }
                if (response.jobs.isEmpty() && ready != null) {
                    SearchModel.markDownloaded(result.videoId, ready.trackId)
                    LibraryEvents.emit()
                    Toasts.show("Added to your library")
                } else {
                    Toasts.show("Queued for download")
                    navigator.open(Route.Downloads)
                }
            } catch (e: Exception) {
                Toasts.show("Download failed: ${e.message}", ToastKind.Error)
            }
        }
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize().padding(horizontal = Dims.gutter),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        item {
            ScreenHeader(
                "Search",
                "Searches the YouTube Music catalogue. Play a song to listen before downloading it; downloading saves it to your library.",
            )
        }
        item {
            OutlinedTextField(
                value = query,
                onValueChange = { SearchModel.onInput(container, it) },
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
                placeholder = { Text("Songs, artists, albums…", color = MousaTextDim) },
                leadingIcon = { Icon(Icons.Filled.Search, null, tint = MousaTextDim) },
                trailingIcon = {
                    if (SearchModel.loading) {
                        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp, color = MousaAccent)
                    } else if (query.isNotEmpty()) {
                        IconButton(onClick = { SearchModel.clear() }) {
                            Icon(Icons.Filled.Close, "Clear", tint = MousaTextDim)
                        }
                    }
                },
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { SearchModel.submit(container, query) }),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedTextColor = MousaText,
                    unfocusedTextColor = MousaText,
                    focusedBorderColor = MousaAccent,
                    unfocusedBorderColor = MousaLine,
                    cursorColor = MousaAccent,
                ),
            )
        }
        if (SearchModel.suggestions.isNotEmpty()) {
            item {
                Text(
                    "SUGGESTIONS",
                    style = MaterialTheme.typography.labelSmall,
                    color = MousaTextDim,
                    modifier = Modifier.padding(top = 8.dp, start = 4.dp),
                )
            }
            items(SearchModel.suggestions, key = { "s:$it" }) { suggestion ->
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clickable { SearchModel.pick(container, suggestion) }
                        .padding(horizontal = 4.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Filled.Search, null, tint = MousaTextDim, modifier = Modifier.size(18.dp))
                    Text(suggestion, color = MousaText, modifier = Modifier.padding(start = 12.dp))
                }
            }
        }
        if (query.isNotBlank() && !SearchModel.loading && SearchModel.results.isEmpty()) {
            item {
                Box(Modifier.fillMaxWidth().padding(vertical = 40.dp), contentAlignment = Alignment.Center) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        val failed = SearchModel.failed
                        if (SearchModel.unreachable) {
                            Text("Can't reach the server — try again", style = MaterialTheme.typography.headlineSmall)
                            TextButton(onClick = { SearchModel.retry(container) }) { Text("Retry", color = MousaAccent) }
                        } else {
                            Text(if (failed != null) "Search failed" else "No results", style = MaterialTheme.typography.headlineSmall)
                            Text(
                                failed ?: "Nothing on YouTube Music matched “${query.trim()}”.",
                                color = if (failed != null) MousaDanger else MousaTextDim,
                                modifier = Modifier.padding(top = 6.dp),
                            )
                        }
                    }
                }
            }
        }
        if (songs.isNotEmpty()) {
            item { SectionHeader("Songs  ${songs.size}") }
            items(songs, key = { "song:${it.videoId}" }) { ResultRow(it, SearchModel.downloadBlocked, ::download) }
        }
        if (videos.isNotEmpty()) {
            item { SectionHeader("Videos  ${videos.size}") }
            items(videos, key = { "video:${it.videoId}" }) { ResultRow(it, SearchModel.downloadBlocked, ::download) }
        }
        if (query.isBlank()) {
            item {
                Column(
                    Modifier.fillMaxWidth().padding(vertical = 48.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Text("What do you want to listen to?", style = MaterialTheme.typography.headlineSmall)
                    Text("Type a song or artist above.", color = MousaTextDim, modifier = Modifier.padding(top = 6.dp))
                }
            }
        }
        item { Box(Modifier.size(24.dp)) }
    }
}

@Composable
private fun ResultRow(result: SearchResult, downloadBlocked: String, onDownload: (SearchResult) -> Unit) {
    val container = LocalContainer.current
    val context = LocalContext.current
    val trackId = result.trackId
    val inLibrary = result.downloaded && trackId != null
    val mine = Preview.videoId == result.videoId
    val sounding = mine && Preview.status != PreviewStatus.Paused
    val loading = mine && Preview.status == PreviewStatus.Loading

    // the position of a preview, polled while it makes sound
    var progress by remember { mutableStateOf(0f) }
    LaunchedEffect(mine, sounding) {
        if (!mine) { progress = 0f; return@LaunchedEffect }
        while (sounding) {
            progress = Preview.positionRatio()
            delay(250)
        }
    }

    fun play() {
        if (inLibrary) {
            container.playerSync.command("Play", offline = { PlayerHolder.playLocalIds(listOf(trackId!!), trackId) }) { playTrack(trackId!!) }
        }
        else Preview.toggle(context, container, result.videoId)
    }

    val subtitle = buildList {
        if (loading) add("Loading…")
        add(result.artist.ifBlank { result.channel ?: "" })
        result.viewCount?.takeIf { it > 0 }?.let { add("${formatCount(it)} views") }
        add(if (result.durationMs > 0) formatDuration(result.durationMs) else "")
        add(if (result.downloaded) "In library" else if (result.kind == "song") "Song" else "Video")
    }.filter { it.isNotBlank() }.joinToString(" · ")

    Column {
        TrackRow(
            title = result.title,
            subtitle = subtitle,
            coverUrl = result.thumbnailUrl,
            isCurrent = mine,
            onClick = { play() },
            onLongClick = { Menus.video(result) },
            trailing = {
                val playDescription = when {
                    inLibrary -> "Play"
                    sounding -> "Pause"
                    else -> "Play without downloading"
                }
                IconButton(onClick = { play() }) {
                    if (loading) {
                        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp, color = MousaAccent)
                    } else {
                        Icon(
                            if (sounding) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                            "$playDescription: ${result.title}",
                            tint = if (mine) MousaAccent else MousaText,
                        )
                    }
                }
                // a phone row has no room for a button per action: "Add" is in the ⋮ menu there
                if (!Dims.phone) {
                    IconButton(onClick = {
                        // one not in the library is downloaded into the playlist picked
                        if (inLibrary) Menus.pickPlaylist(listOf(trackId!!))
                        else Menus.pickPlaylist(emptyList(), video = result)
                    }) {
                        Icon(
                            Icons.Filled.Add,
                            if (inLibrary) "Add to playlist" else "Add to playlist (downloads it)",
                            tint = MousaTextDim,
                        )
                    }
                }
                IconButton(onClick = { Menus.video(result) }) {
                    Icon(Icons.Filled.MoreVert, "More options for ${result.title}", tint = MousaTextDim)
                }
                if (inLibrary) {
                    Icon(Icons.Filled.Check, "In library", tint = MousaAccent, modifier = Modifier.padding(horizontal = 12.dp).size(20.dp))
                } else {
                    IconButton(
                        onClick = { if (downloadBlocked.isNotEmpty()) Toasts.show(downloadBlocked) else onDownload(result) },
                    ) {
                        Icon(
                            Icons.Filled.Download,
                            "Download",
                            tint = if (downloadBlocked.isNotEmpty()) MousaTextDim.copy(alpha = 0.4f) else MousaAccent,
                        )
                    }
                }
            },
        )
        if (mine) {
            LinearProgressIndicator(
                progress = { progress },
                modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp),
                color = MousaAccent,
                trackColor = MousaLine,
            )
        }
    }
}

/** web fmtCount */
private fun formatCount(n: Long): String = when {
    n >= 1_000_000 -> "%.1fM".format(n / 1_000_000.0)
    n >= 1_000 -> "%.${if (n >= 10_000) 0 else 1}fK".format(n / 1_000.0)
    else -> n.toString()
}
