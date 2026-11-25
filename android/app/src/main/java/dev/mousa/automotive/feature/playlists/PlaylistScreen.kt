package dev.mousa.automotive.feature.playlists

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Sort
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.DragHandle
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.DownloadDone
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Shuffle
import androidx.compose.material3.AlertDialog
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
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.mousa.automotive.data.ApiException
import dev.mousa.automotive.data.PlaylistDetail
import dev.mousa.automotive.feature.friends.FriendsActions
import dev.mousa.automotive.feature.friends.ShareDialog
import dev.mousa.automotive.feature.friends.editable
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.offline.Offline
import dev.mousa.automotive.offline.formatBytes
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.state.AppData
import dev.mousa.automotive.state.listStartIndex
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.filled.AddPhotoAlternate
import dev.mousa.automotive.ui.CoverArt
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.EmptyState
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaAccentBright
import dev.mousa.automotive.ui.MousaDanger
import dev.mousa.automotive.ui.MousaOnAccent
import dev.mousa.automotive.ui.MousaSurface
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.ToastKind
import dev.mousa.automotive.ui.Toasts
import dev.mousa.automotive.ui.TrackRowFor
import dev.mousa.automotive.ui.formatDuration
import dev.mousa.automotive.ui.menu.Menus
import dev.mousa.automotive.ui.menu.TrackMenuContext
import dev.mousa.automotive.ui.nav.LocalContainer
import dev.mousa.automotive.ui.nav.Route
import kotlinx.coroutines.launch

private const val MISSING_MESSAGE = "That file is missing right now — it stays listed and plays again once it is back"

private fun songCount(count: Int) = "$count song${if (count == 1) "" else "s"}"

/** A playlist's Download button, from how its songs stand on this device (listDownloadState in offline.ts). */
private data class DownloadState(val total: Int, val stored: Int, val queued: Int)

private fun downloadState(tracks: List<Track>, stored: Set<Long>, queued: Set<Long>): DownloadState {
    var total = 0
    var have = 0
    var waiting = 0
    val seen = HashSet<Long>()
    for (t in tracks) {
        if (!seen.add(t.id)) continue
        if (t.id in stored) {
            total++
            have++
        } else if (!t.missing) {
            total++
            if (t.id in queued) waiting++
        }
    }
    return DownloadState(total, have, waiting)
}

@OptIn(ExperimentalFoundationApi::class, ExperimentalLayoutApi::class)
@Composable
fun PlaylistScreen(id: Long) {
    val container = LocalContainer.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val uriHandler = LocalUriHandler.current
    val player by container.playerSync.state.collectAsStateWithLifecycle()
    val playlists by AppData.playlists.collectAsStateWithLifecycle()
    val stored by Offline.downloaded.collectAsStateWithLifecycle()
    val queued by Offline.pending.collectAsStateWithLifecycle()

    var detail by remember(id) { mutableStateOf<PlaylistDetail?>(null) }
    var notFound by remember(id) { mutableStateOf(false) }
    var filter by remember(id) { mutableStateOf("") }
    var sort by remember(id) { mutableStateOf(PlaylistSorts.load(context, id)) }
    var sortMenu by remember { mutableStateOf(false) }
    var confirmRemove by remember { mutableStateOf(false) }
    var sharing by remember(id) { mutableStateOf(false) } // ---- friends & sharing ----
    // the order while rows are dragged; null the rest of the time (it follows `detail`)
    var dragOrder by remember(id) { mutableStateOf<List<Track>?>(null) }

    suspend fun load() {
        runCatching { container.api.playlist(id) }
            .onSuccess { detail = it; notFound = false; dragOrder = null }
            .onFailure {
                if (it is ApiException && it.status == 404) {
                    // deleted (here or elsewhere): leave the page rather than show stale data (main.ts)
                    val wasOpen = detail != null
                    detail = null
                    notFound = true
                    if (wasOpen && container.navigator.current == Route.Playlist(id)) container.navigator.back()
                } else if (detail == null) {
                    notFound = true
                }
            }
    }

    // opened, and again whenever the playlists change (a menu removed a song, renamed it, ...)
    LaunchedEffect(id, playlists) { load() }

    val data = detail
    if (data == null) {
        if (notFound) EmptyState("Playlist not found", "") else Box(Modifier.fillMaxSize())
        return
    }
    val playlist = data.playlist
    val own = dragOrder ?: data.tracks
    val shown = remember(own, data.addedAt, sort) { sortedTracks(own, data.addedAt, sort) }
    val words = remember(filter) { filterWords(filter) }
    val filtering = words.isNotEmpty()
    val visible = remember(shown, words) { shown.withIndex().filter { trackMatches(it.value, words) } }
    // ---- friends & sharing ---- someone else's playlist (followed, or opened from a friend) is read-only
    val readOnly = !playlist.editable
    val canDrag = !filtering && sort == null && !readOnly
    val playable = remember(shown) { shown.filter { !it.missing } }
    val dl = downloadState(data.tracks, stored, queued)
    val context_ = "playlist:$id"
    val currentId = player?.track?.id

    fun playFrom(startId: Long?, shuffle: Boolean) {
        val ids = playable.map { it.id }
        if (ids.isEmpty()) {
            Toasts.show("Nothing in that playlist can play right now")
            return
        }
        val index = startId?.let { ids.indexOf(it) }?.takeIf { it >= 0 }
            ?: listStartIndex(ids.size, shuffle || player?.shuffle == true)
        container.playerSync.command("Play playlist", offline = { PlayerHolder.playLocal(playable, startId) }) {
            playQueue(ids, context_, startIndex = index, shuffle = if (shuffle) true else null)
        }
    }

    val friendActions = remember(container) { FriendsActions(container) } // ---- friends & sharing ----
    val listState = rememberLazyListState()
    var draggingId by remember { mutableStateOf<Long?>(null) }
    var dragOffset by remember { mutableFloatStateOf(0f) }
    val dragging by remember { derivedStateOf { draggingId != null } }

    LazyColumn(
        state = listState,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = Dims.gutter, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        item(key = "head") {
            Column(Modifier.fillMaxWidth().padding(bottom = 8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    // ---- discover playlists / covers ---- its own picture, then the first song's art, then a generated one
                    val first = data.tracks.firstOrNull()
                    val pickCover = rememberCoverPicker(container, id)
                    Box {
                        CoverArt(playlist.coverUrl, playlist.name, Dims.artLarge, fallbackUrl = first?.let { container.api.coverUrl(it) })
                        // someone else's playlist (read-only): no cover change
                        if (!readOnly) IconButton(
                            onClick = pickCover,
                            modifier = Modifier.align(Alignment.BottomEnd).padding(4.dp).size(36.dp).background(MousaSurface.copy(alpha = 0.8f), CircleShape),
                        ) {
                            Icon(Icons.Filled.AddPhotoAlternate, contentDescription = "Change cover", tint = MousaText, modifier = Modifier.size(20.dp))
                        }
                    }
                    // ---- end discover playlists / covers ----
                    Column(Modifier.weight(1f).padding(start = 14.dp)) {
                        Text(
                            when {
                                readOnly -> "Playlist by ${playlist.owner?.name ?: "someone"}" // ---- friends & sharing ----
                                playlist.source == "spotify" -> "Imported from Spotify"
                                else -> "Playlist"
                            },
                            style = MaterialTheme.typography.labelSmall,
                            color = MousaTextDim,
                        )
                        Text(
                            playlist.name,
                            style = MaterialTheme.typography.titleLarge,
                            color = MousaText,
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            "${data.tracks.size} track${if (data.tracks.size == 1) "" else "s"} · " +
                                formatDuration(data.tracks.sumOf { it.durationMs }),
                            style = MaterialTheme.typography.bodySmall,
                            color = MousaTextDim,
                        )
                        val source = playlist.sourceUrl
                        if (!source.isNullOrBlank()) {
                            Text(
                                "source",
                                style = MaterialTheme.typography.bodySmall,
                                color = MousaAccentBright,
                                modifier = Modifier.clickable { runCatching { uriHandler.openUri(source) } },
                            )
                        }
                    }
                }
                FlowRow(
                    modifier = Modifier.padding(top = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Button(
                        onClick = { playFrom(null, false) },
                        colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                    ) {
                        Icon(Icons.Filled.PlayArrow, contentDescription = null)
                        Text("Play", modifier = Modifier.padding(start = 4.dp))
                    }
                    OutlinedButton(onClick = { playFrom(null, true) }) {
                        Icon(Icons.Filled.Shuffle, contentDescription = null, tint = MousaText)
                        Text("Shuffle", color = MousaText, modifier = Modifier.padding(start = 4.dp))
                    }
                    // the Download button: Download all / Downloading x / n / Downloaded
                    val busy = dl.queued > 0
                    val done = !busy && dl.total > 0 && dl.stored == dl.total
                    OutlinedButton(
                        enabled = dl.total > 0,
                        onClick = {
                            val ids = data.tracks.filter { !it.missing }.map { it.id }.distinct()
                            when {
                                busy -> {
                                    Offline.cancel(data.tracks.map { it.id })
                                    Toasts.show("Stopped — ${songCount(dl.total - dl.stored)} not downloaded")
                                }
                                done -> confirmRemove = true
                                else -> {
                                    val added = ids.count { it !in stored && it !in queued }
                                    Offline.download(ids)
                                    when {
                                        added > 0 -> Toasts.show("Downloading ${songCount(added)} to this device")
                                        dl.total == 0 -> Toasts.show("Nothing in this playlist can be downloaded right now")
                                        else -> Toasts.show("Already downloading")
                                    }
                                }
                            }
                        },
                    ) {
                        Icon(
                            if (done) Icons.Filled.DownloadDone else Icons.Filled.Download,
                            contentDescription = null,
                            tint = if (done || busy) MousaAccentBright else MousaText,
                        )
                        Text(
                            when {
                                busy -> "Downloading ${dl.stored} / ${dl.total}"
                                done -> "Downloaded"
                                else -> "Download all"
                            },
                            color = if (done || busy) MousaAccentBright else MousaText,
                            modifier = Modifier.padding(start = 4.dp),
                        )
                    }
                    // ---- friends & sharing ----
                    if (readOnly) {
                        OutlinedButton(onClick = { friendActions.follow(id, !playlist.following) }) {
                            Text(if (playlist.following) "Unfollow" else "Follow", color = MousaText)
                        }
                        OutlinedButton(onClick = { friendActions.copy(id) }) { Text("Save a copy", color = MousaText) }
                    } else {
                        OutlinedButton(onClick = { sharing = true }) {
                            Icon(Icons.Filled.Person, contentDescription = null, tint = MousaText)
                            Text(
                                when (playlist.visibility) { "network" -> "Shared: Everyone"; "friends" -> "Shared: Friends"; else -> "Share" },
                                color = MousaText,
                                modifier = Modifier.padding(start = 4.dp),
                            )
                        }
                    }
                    IconButton(onClick = { Menus.playlist(playlist) }) {
                        Icon(Icons.Filled.MoreVert, contentDescription = "More options for ${playlist.name}", tint = MousaText)
                    }
                }
            }
        }
        if (data.tracks.isNotEmpty()) {
            item(key = "tools") {
                Row(Modifier.fillMaxWidth().padding(bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(
                        value = filter,
                        onValueChange = { filter = it },
                        singleLine = true,
                        placeholder = { Text("Search in this playlist") },
                        leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
                        trailingIcon = {
                            if (filtering) Text("${visible.size} of ${shown.size}", style = MaterialTheme.typography.bodySmall, color = MousaTextDim, modifier = Modifier.padding(end = 10.dp))
                        },
                        modifier = Modifier.weight(1f),
                    )
                    Box {
                        TextButton(onClick = { sortMenu = true }) {
                            Text(sort?.by?.label ?: "Custom order", color = MousaText, maxLines = 1)
                            Icon(Icons.AutoMirrored.Filled.Sort, contentDescription = "Sort this playlist", tint = MousaText, modifier = Modifier.padding(start = 4.dp))
                        }
                        DropdownMenu(expanded = sortMenu, onDismissRequest = { sortMenu = false }) {
                            fun pick(next: TrackSort?) {
                                sort = next
                                PlaylistSorts.save(context, id, next)
                                sortMenu = false
                            }
                            DropdownMenuItem(
                                text = { Text("Custom order") },
                                trailingIcon = { if (sort == null) Icon(Icons.Filled.Check, contentDescription = null) },
                                onClick = { pick(null) },
                            )
                            SortKey.entries.forEach { by ->
                                val on = sort?.by == by
                                DropdownMenuItem(
                                    text = { Text(by.label) },
                                    // the field in use, picked again, turns round
                                    trailingIcon = { if (on) Text(sort!!.directionLabel(), style = MaterialTheme.typography.bodySmall, color = MousaTextDim) },
                                    onClick = { pick(TrackSort(by, if (on) !sort!!.desc else by.defaultDesc)) },
                                )
                            }
                            if (sort != null && !readOnly) {
                                DropdownMenuItem(
                                    text = { Text("Keep this order") },
                                    onClick = {
                                        sortMenu = false
                                        val ids = shown.map { it.id }
                                        scope.launch {
                                            runCatching { container.api.reorderPlaylist(id, ids) }
                                                .onSuccess {
                                                    sort = null
                                                    PlaylistSorts.save(context, id, null)
                                                    load()
                                                    AppData.refreshPlaylists(container)
                                                    Toasts.show("Saved as the playlist's order")
                                                }
                                                .onFailure { Toasts.show("Couldn't save the order: ${it.message}", ToastKind.Error) }
                                        }
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }
        if (data.tracks.isEmpty()) {
            item(key = "empty") {
                Column(Modifier.fillMaxWidth().padding(vertical = 28.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text("Nothing in this playlist yet", style = MaterialTheme.typography.titleMedium, color = MousaText)
                    Text(
                        "Downloads still in progress will appear here as they finish.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MousaTextDim,
                        modifier = Modifier.padding(top = 6.dp),
                    )
                }
            }
        } else if (filtering && visible.isEmpty()) {
            item(key = "nomatch") {
                Column(Modifier.fillMaxWidth().padding(vertical = 28.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text("No songs found", style = MaterialTheme.typography.titleMedium, color = MousaText)
                    Text(
                        "Nothing in this playlist matches “${filter.trim()}”.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MousaTextDim,
                        modifier = Modifier.padding(top = 6.dp),
                    )
                }
            }
        }
        items(visible.size, key = { visible[it].value.id }) { n ->
            val (index, track) = visible[n]
            val held = draggingId == track.id
            // the grip at the row's end starts the drag, so a long press is free for the menu
            val gripModifier = Modifier.pointerInput(track.id) {
                detectDragGestures(
                    onDragStart = {
                        draggingId = track.id
                        dragOffset = 0f
                        dragOrder = own
                    },
                    onDrag = { change, amount ->
                        change.consume()
                        dragOffset += amount.y
                        val infos = listState.layoutInfo.visibleItemsInfo
                        val me = infos.firstOrNull { it.key == track.id } ?: return@detectDragGestures
                        val center = me.offset + me.size / 2 + dragOffset
                        val target = infos.firstOrNull { it.key != track.id && it.key is Long && center >= it.offset && center < it.offset + it.size }
                        val list = dragOrder?.toMutableList()
                        if (target != null && list != null) {
                            val from = list.indexOfFirst { it.id == track.id }
                            val to = list.indexOfFirst { it.id == target.key }
                            if (from >= 0 && to >= 0 && from != to) {
                                list.add(to, list.removeAt(from))
                                dragOrder = list
                                dragOffset -= (target.offset - me.offset)
                            }
                        }
                        // near an edge the list scrolls under the finger
                        val top = listState.layoutInfo.viewportStartOffset
                        val bottom = listState.layoutInfo.viewportEndOffset
                        val step = if (center < top + 80) -24f else if (center > bottom - 80) 24f else 0f
                        if (step != 0f) {
                            scope.launch { listState.scrollBy(step) }
                            dragOffset += step
                        }
                    },
                    onDragEnd = {
                        draggingId = null
                        dragOffset = 0f
                        val moved = dragOrder
                        if (moved != null && moved.map { it.id } != data.tracks.map { it.id }) {
                            scope.launch {
                                runCatching { container.api.reorderPlaylist(id, moved.map { it.id }) }
                                    .onFailure { Toasts.show("Couldn't move the song: ${it.message}", ToastKind.Error) }
                                load()
                                AppData.refreshPlaylists(container)
                            }
                        } else {
                            dragOrder = null
                        }
                    },
                    onDragCancel = {
                        draggingId = null
                        dragOffset = 0f
                        dragOrder = null
                    },
                )
            }
            Box(
                Modifier
                    .zIndex(if (held) 1f else 0f)
                    .graphicsLayer { translationY = if (held) dragOffset else 0f; alpha = if (track.missing) 0.45f else 1f }
                    .then(if (held) Modifier.background(MousaSurface, RoundedCornerShape(12.dp)) else Modifier),
            ) {
                TrackRowFor(
                    track = track,
                    coverUrl = container.api.coverUrl(track),
                    isCurrent = track.id == currentId,
                    leading = "${index + 1}",
                    onClick = {
                        if (track.missing) Toasts.show(MISSING_MESSAGE) else playFrom(track.id, false)
                    },
                    onLongClick = { Menus.track(track, TrackMenuContext(playlistId = if (readOnly) null else id, source = "playlist")) },
                    // removing is in the song's menu ("Remove from this playlist"), not a button on every row
                    trailing = {
                        IconButton(onClick = {
                            Menus.track(track, TrackMenuContext(playlistId = if (readOnly) null else id, source = "playlist"))
                        }) {
                            Icon(Icons.Filled.MoreVert, contentDescription = "More options", tint = MousaTextDim)
                        }
                        if (canDrag) {
                            Box(gripModifier.size(40.dp), contentAlignment = Alignment.Center) {
                                Icon(Icons.Filled.DragHandle, contentDescription = "Drag to move", tint = MousaTextDim)
                            }
                        }
                    },
                )
            }
        }
    }

    if (sharing) ShareDialog(playlist, onDismiss = { sharing = false }) // ---- friends & sharing ----

    if (confirmRemove) {
        val here = data.tracks.filter { it.id in stored }
        AlertDialog(
            onDismissRequest = { confirmRemove = false },
            containerColor = MousaSurface,
            title = { Text("Remove downloads", color = MousaText) },
            text = {
                Text(
                    "Remove the ${songCount(here.size)} of this playlist from this device? Any of them in your other playlists stop being downloaded there too. Your music on the server stays.",
                    color = MousaTextDim,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    confirmRemove = false
                    if (here.isNotEmpty()) {
                        val freed = here.sumOf { Offline.localFile(it.id)?.length() ?: 0L }
                        Offline.remove(here.map { it.id })
                        Toasts.show("Removed ${songCount(here.size)} from this device, freeing ${formatBytes(freed)}", ToastKind.Ok)
                    }
                }) { Text("Remove", color = MousaDanger) }
            },
            dismissButton = { TextButton(onClick = { confirmRemove = false }) { Text("Cancel") } },
        )
    }
}
