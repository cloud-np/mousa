package dev.mousa.automotive.feature.library

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Shuffle
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.feature.home.MISSING_MESSAGE
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.state.LibraryEvents
import dev.mousa.automotive.state.listStartIndex
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.EmptyState
import dev.mousa.automotive.ui.MousaOnAccent
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.ScreenHeader
import dev.mousa.automotive.ui.Toasts
import dev.mousa.automotive.ui.TrackRowFor
import dev.mousa.automotive.ui.formatDuration
import dev.mousa.automotive.ui.menu.Menus
import dev.mousa.automotive.ui.menu.TrackMenuContext
import dev.mousa.automotive.ui.nav.LocalContainer
import kotlinx.coroutines.delay
import java.text.Normalizer

private val SORTS = listOf("added", "title", "artist", "album", "plays")

private fun sortLabel(sort: String) = if (sort == "added") "Recently added" else sort.replaceFirstChar { it.uppercase() }

/** Lower case, accents dropped (text-filter.ts foldText). */
private fun fold(text: String): String =
    Normalizer.normalize(text, Normalizer.Form.NFD).replace(Regex("\\p{Mn}+"), "").lowercase()

private fun formatBytes(bytes: Long): String {
    if (bytes < 1024) return "$bytes B"
    val units = listOf("KB", "MB", "GB", "TB")
    var value = bytes.toDouble() / 1024
    var unit = 0
    while (value >= 1024 && unit < units.lastIndex) {
        value /= 1024
        unit++
    }
    return "%.${if (value >= 10) 0 else 1}f %s".format(value, units[unit])
}

private fun formatTotal(ms: Long): String {
    val minutes = ms / 60_000
    val hours = minutes / 60
    return if (hours > 0) "${hours}h ${minutes % 60}m" else "${minutes}m"
}

/** "3", or "2·03" on a multi-disc album. */
private fun albumNumber(track: Track): String {
    val number = track.trackNumber ?: return "–"
    val disc = track.discNumber ?: 1
    return if (disc > 1) "$disc·${number.toString().padStart(2, '0')}" else number.toString()
}

private fun albumKey(track: Track) = "${track.album?.trim() ?: ""}\n${track.albumArtist?.trim() ?: ""}"

/** Album order (the server's sort=album): album, album artist, disc, track. Unknowns last. */
private val albumOrder = Comparator<Track> { a, b ->
    val albumA = a.album?.trim().orEmpty()
    val albumB = b.album?.trim().orEmpty()
    if (albumA.isEmpty() != albumB.isEmpty()) return@Comparator if (albumA.isNotEmpty()) -1 else 1
    albumA.compareTo(albumB, ignoreCase = true).takeIf { it != 0 }
        ?: a.albumArtist?.trim().orEmpty().compareTo(b.albumArtist?.trim().orEmpty(), ignoreCase = true).takeIf { it != 0 }
        ?: (a.discNumber ?: 1).compareTo(b.discNumber ?: 1).takeIf { it != 0 }
        ?: (a.trackNumber ?: 1_000_000_000).compareTo(b.trackNumber ?: 1_000_000_000).takeIf { it != 0 }
        ?: a.title.compareTo(b.title, ignoreCase = true)
}

/** Sort and filter, kept across leaving and coming back to the page (the web keeps them in its global state). */
private object LibraryView {
    var sort by mutableStateOf("added")
    var filter by mutableStateOf("")
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun LibraryScreen() {
    val container = LocalContainer.current
    val api = container.api
    val player by container.playerSync.state.collectAsState()
    var sort by LibraryView::sort
    var filter by LibraryView::filter
    var tracks by remember { mutableStateOf<List<Track>>(emptyList()) }
    var total by remember { mutableStateOf(0) }
    var loaded by remember { mutableStateOf(false) }
    // the first load failed and nothing is shown: say so instead of "Nothing here"
    var failed by remember { mutableStateOf(false) }
    var sortMenu by remember { mutableStateOf(false) }

    // the server filters and sorts (as the web does); typing waits 300 ms like the web
    var reload by remember { mutableStateOf(0) }
    LaunchedEffect(Unit) { LibraryEvents.changed.collect { reload++ } }
    LaunchedEffect(sort, filter, reload) {
        if (loaded && filter.isNotEmpty()) delay(300)
        val result = runCatching {
            api.tracks(
                limit = 1000,
                query = filter.ifBlank { null },
                sort = sort,
                order = if (sort == "added" || sort == "plays") "desc" else "asc",
            )
        }
        result.onSuccess {
            tracks = if (sort == "album") it.tracks.sortedWith(albumOrder) else it.tracks
            total = it.total
        }
        // a failed reload keeps the previous songs
        failed = result.isFailure && tracks.isEmpty()
        loaded = true
    }

    // the server matches a substring; every typed word has to match title/artist/album here too
    val words = remember(filter) { fold(filter).split(Regex("\\s+")).filter { it.isNotEmpty() } }
    val shown = remember(tracks, words) {
        if (words.isEmpty()) tracks
        else tracks.filter { t ->
            val hay = fold("${t.title}\n${t.artist}\n${t.album.orEmpty()}")
            words.all { hay.contains(it) }
        }
    }

    /** Missing files are never queued (web playableTracks); [startIndex] is a row of [shown]. */
    fun play(startIndex: Int?, shuffle: Boolean?) {
        val playable = shown.filter { !it.missing }
        if (playable.isEmpty()) {
            if (shown.isNotEmpty()) Toasts.show(MISSING_MESSAGE)
            return
        }
        val tapped = startIndex?.let { shown[it] }
        if (tapped?.missing == true) {
            Toasts.show(MISSING_MESSAGE)
            return
        }
        val start = tapped?.let { t -> playable.indexOfFirst { it.id == t.id } }
            ?: listStartIndex(playable.size, shuffle ?: player?.shuffle ?: false)
        val startId = playable[start].id
        container.playerSync.command("Play library", offline = { PlayerHolder.playLocal(playable, startId) }) {
            playQueue(playable.map { it.id }, "library", start, shuffle)
        }
    }

    Box(Modifier.fillMaxSize().padding(horizontal = Dims.gutter)) {
        LazyColumn(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            item {
                ScreenHeader(
                    title = "Library",
                    subtitle = "$total tracks · ${formatBytes(tracks.sumOf { it.fileSize })} on disk · " +
                        "${formatTotal(tracks.sumOf { it.durationMs })} of music",
                ) {
                    Box {
                        OutlinedButton(onClick = { sortMenu = true }) { Text(sortLabel(sort)) }
                        DropdownMenu(expanded = sortMenu, onDismissRequest = { sortMenu = false }) {
                            SORTS.forEach { s ->
                                DropdownMenuItem(text = { Text(sortLabel(s)) }, onClick = { sort = s; sortMenu = false })
                            }
                        }
                    }
                    Button(
                        onClick = { play(null, null) },
                        colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                    ) {
                        Icon(Icons.Filled.PlayArrow, null)
                        Text("Play all")
                    }
                    OutlinedButton(onClick = { play(null, true) }) {
                        Icon(Icons.Filled.Shuffle, null)
                        Text("Shuffle")
                    }
                }
            }
            item {
                OutlinedTextField(
                    value = filter,
                    onValueChange = { filter = it },
                    placeholder = { Text("Filter your library…") },
                    leadingIcon = { Icon(Icons.Filled.Search, null) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp),
                )
            }
            if (failed) {
                item {
                    Column(Modifier.fillMaxWidth().padding(vertical = 24.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Text("Couldn't load your library", style = MaterialTheme.typography.titleLarge, color = MousaText)
                        Text("The server could not be reached.", color = MousaTextDim, modifier = Modifier.padding(top = 6.dp, bottom = 12.dp))
                        Button(
                            onClick = { reload++ },
                            colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                        ) { Text("Retry") }
                    }
                }
            } else if (loaded && shown.isEmpty()) {
                item {
                    Text(
                        if (filter.isBlank()) "Nothing here. Download something from Search, or rescan the folder."
                        else "No songs match \"${filter.trim()}\"",
                        color = MousaTextDim,
                        modifier = Modifier.padding(vertical = 24.dp),
                    )
                }
            }
            itemsIndexed(shown, key = { _, t -> t.id }) { index, track ->
                if (sort == "album" && (index == 0 || albumKey(shown[index - 1]) != albumKey(track))) {
                    val by = track.albumArtist?.trim().orEmpty()
                    Text(
                        (track.album?.trim().takeUnless { it.isNullOrEmpty() } ?: "No album").uppercase() +
                            if (by.isNotEmpty()) " · ${by.uppercase()}" else "",
                        style = MaterialTheme.typography.labelMedium,
                        color = MousaTextDim,
                        modifier = Modifier.padding(top = 14.dp, bottom = 2.dp),
                    )
                }
                run {
                    TrackRowFor(
                        track = track,
                        coverUrl = api.coverUrl(track),
                        isCurrent = player?.track?.id == track.id,
                        onClick = { play(index, null) },
                        onLongClick = { Menus.track(track, TrackMenuContext(source = "library")) },
                        leading = if (sort == "album") albumNumber(track) else null,
                        trailing = {
                            IconButton(onClick = { Menus.track(track, TrackMenuContext(source = "library")) }) {
                                Icon(Icons.Filled.MoreVert, "More", tint = MousaTextDim)
                            }
                        },
                    )
                }
            }
        }
    }
}
