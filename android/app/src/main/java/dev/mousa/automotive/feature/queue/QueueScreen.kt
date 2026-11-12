package dev.mousa.automotive.feature.queue

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.DragHandle
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PlaylistAdd
import androidx.compose.material.icons.filled.QueuePlayNext
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import dev.mousa.automotive.data.QueueItem
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.state.AppData
import dev.mousa.automotive.offline.Offline
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaDanger
import dev.mousa.automotive.ui.MousaLine
import dev.mousa.automotive.ui.MousaSurfaceHigh
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.ScreenHeader
import dev.mousa.automotive.ui.Toasts
import dev.mousa.automotive.ui.TrackRow
import dev.mousa.automotive.ui.menu.Menus
import dev.mousa.automotive.ui.menu.TrackMenuContext
import dev.mousa.automotive.ui.nav.LocalContainer
import dev.mousa.automotive.ui.nav.LocalNavigator
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val MISSING_MESSAGE = "That file is missing right now — it stays listed and plays again once it is back"
private const val EDGE_PX = 120f
private const val SCROLL_STEP_PX = 28f

/** One line of the lazy list. */
private sealed interface Entry {
    val key: String

    data class Heading(val title: String, val note: String = "") : Entry {
        override val key get() = "h:$title"
    }

    data class Note(val id: String, val text: String) : Entry {
        override val key get() = "n:$id"
    }

    data class Row(
        val item: QueueItem,
        val current: Boolean = false,
        val removable: Boolean = false,
        val upcoming: Boolean = false,
        val dim: Boolean = false,
    ) : Entry {
        override val key get() = "r:${item.index}"
    }

    data class Empty(val dummy: Int = 0) : Entry {
        override val key get() = "empty"
    }
}

private val SORTS = listOf(
    Triple("title", "Title", "A–Z"),
    Triple("artist", "Artist", "A–Z"),
    Triple("album", "Album", "A–Z"),
    Triple("added", "Date added", "Newest first"),
    Triple("duration", "Duration", "Shortest first"),
)

/** An upcoming song moved by hand, shown in its new place until the server's answer is in. */
private data class PendingMove(val index: Int, val before: Int?)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun QueueScreen() {
    val container = LocalContainer.current
    val nav = LocalNavigator.current
    val scope = rememberCoroutineScope()
    val player by container.playerSync.state.collectAsState()
    val playlists by AppData.playlists.collectAsState()
    val reachable by Offline.serverReachable.collectAsState()

    var query by remember { mutableStateOf("") }
    var results by remember { mutableStateOf<List<Track>>(emptyList()) }
    var loading by remember { mutableStateOf(false) }
    var sortOpen by remember { mutableStateOf(false) }
    var pending by remember { mutableStateOf<PendingMove?>(null) }

    // The library's songs that match what is typed: newest search wins, 250 ms after the last key.
    LaunchedEffect(query, reachable) {
        if (query.isBlank()) {
            results = emptyList()
            loading = false
            return@LaunchedEffect
        }
        if (!reachable) return@LaunchedEffect
        delay(250)
        loading = true
        try {
            val found = container.api.tracks(limit = 12, query = query.trim()).tracks
            results = found
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            Toasts.show("Search failed: ${e.message}")
        } finally {
            loading = false
        }
    }

    fun send(label: String, okToast: String? = null, call: suspend dev.mousa.automotive.data.MousaApi.() -> dev.mousa.automotive.data.PlayerState) {
        scope.launch {
            runCatching { container.playerSync.publish(container.api.call()) }
                .onSuccess { if (okToast != null) Toasts.show(okToast) }
                .onFailure { Toasts.show("$label failed: ${it.message}") }
        }
    }

    val view = queueInPlayOrder(player)
    val stopped = player != null && player?.track == null && view.upcoming.isNotEmpty()
    val from = contextLabel(playlists, player?.context)

    // stopped (the queue ran out): the first upcoming one is where play starts again
    var next = if (stopped) view.upcoming.drop(1) else view.upcoming
    val head = view.current ?: (if (stopped) view.upcoming.firstOrNull() else null)
    // the whole draggable list, in play order (the stopped head included)
    pending?.let { move ->
        val all = (if (stopped && head != null) listOf(head) else emptyList()) + next
        val moved = all.firstOrNull { it.index == move.index }
        if (moved != null) {
            val rest = all.filter { it.index != move.index }.toMutableList()
            val at = if (move.before == null) rest.size else rest.indexOfFirst { it.index == move.before }.let { if (it < 0) rest.size else it }
            rest.add(at, moved)
            next = if (stopped && head != null) rest.drop(1) else rest
        }
    }
    val mine = next.take(view.queued)
    val rest = next.drop(view.queued)

    fun summary(items: List<QueueItem>) = "${songCount(items.size)} · ${clock(items.sumOf { it.track.durationMs })}"

    val entries = buildList {
        if (head == null && view.upcoming.isEmpty() && view.played.isEmpty()) {
            add(Entry.Empty())
        } else {
            if (head != null) {
                add(Entry.Heading(if (stopped) "Stopped — play starts here" else "Now playing", if (from.isNotEmpty() && rest.isEmpty()) "from $from" else ""))
                add(Entry.Row(head, current = view.current != null, removable = true, upcoming = stopped))
            }
            if (mine.isNotEmpty()) {
                add(Entry.Heading("Next in queue", summary(mine)))
                mine.forEach { add(Entry.Row(it, removable = true, upcoming = true)) }
            }
            if (rest.isNotEmpty()) {
                add(Entry.Heading(if (from.isNotEmpty()) "Next from: $from" else "Next up", summary(rest)))
                rest.forEach { add(Entry.Row(it, removable = true, upcoming = true)) }
            } else if (mine.isEmpty()) {
                add(Entry.Heading("Next up"))
                add(
                    Entry.Note(
                        "nothing",
                        "Nothing after this song. Add some from the field above" +
                            (if (player?.autoplay == false) ", or turn on Autoplay to keep the music going" else "") + ".",
                    ),
                )
            }
            if (!view.exact) {
                add(Entry.Note("shuffle", "Shuffle is on: this is the list order — this server does not say which song it will pick next."))
            }
            if (view.played.isNotEmpty()) {
                add(Entry.Heading("Played"))
                view.played.forEach { add(Entry.Row(it, dim = true)) }
            }
        }
    }
    // draggable rows, in the order they are listed
    val upcomingOrder = entries.filterIsInstance<Entry.Row>().filter { it.upcoming }.map { it.item.index }

    // jump to one, as the web does: rebuild the queue from there, the user's queued songs staying next
    fun jump(index: Int) {
        val state = player ?: return
        val ordered = view.played + listOfNotNull(view.current) + view.upcoming
        val at = ordered.indexOfFirst { it.index == index }
        val target = ordered.getOrNull(at) ?: return
        if (target.track.missing) {
            Toasts.show(MISSING_MESSAGE)
            return
        }
        val queuedMine = view.upcoming.take(view.queued)
        val picked = queuedMine.indexOf(target)
        val stillQueued = (if (picked >= 0) queuedMine.drop(picked + 1) else queuedMine).filter { !it.track.missing }
        val after = ordered.drop(at + 1).filter { !it.track.missing && it !in queuedMine }
        val ids = (listOf(target) + stillQueued + after).map { it.track.id }
        send("Jump") { playQueue(ids, state.context, startIndex = 0, keepOrder = true, queued = stillQueued.size) }
    }

    fun move(index: Int, before: Int?, trackId: Long) {
        pending = PendingMove(index, before)
        scope.launch {
            runCatching { container.playerSync.publish(container.api.queueMove(index, before, trackId)) }
                .onFailure { Toasts.show("Move failed: ${it.message}") }
            pending = null
        }
    }

    val listState = rememberLazyListState()
    var dragIndex by remember { mutableStateOf<Int?>(null) }
    var dragOffset by remember { mutableFloatStateOf(0f) }

    // where a drop would go: in front of the first row whose middle is below the held one's, else after the last
    fun spot(): Triple<Int, Boolean, Int?>? {
        val held = dragIndex ?: return null
        val infos = listState.layoutInfo.visibleItemsInfo
        val heldInfo = infos.firstOrNull { it.key == "r:$held" } ?: return null
        val y = heldInfo.offset + heldInfo.size / 2f + dragOffset
        val visible = infos.filter { info -> upcomingOrder.any { "r:$it" == info.key } }
        val from = visible.indexOfFirst { it.key == "r:$held" }
        var to = visible.indexOfFirst { y < it.offset + it.size / 2f }
        if (to == -1) to = visible.size
        if (from == -1 || to == from || to == from + 1) return null
        val anchor = if (to < visible.size) visible[to] else visible.last()
        val anchorIndex = (anchor.key as String).removePrefix("r:").toInt()
        return Triple(anchorIndex, to == visible.size, if (to < visible.size) anchorIndex else null)
    }
    val dropSpot = if (dragIndex != null) spot() else null

    // held near an edge of the list: it scrolls that way, the held row following the finger
    LaunchedEffect(dragIndex) {
        while (dragIndex != null) {
            val held = dragIndex
            val info = listState.layoutInfo.visibleItemsInfo.firstOrNull { it.key == "r:$held" }
            if (info != null) {
                val y = info.offset + info.size / 2f + dragOffset
                val height = listState.layoutInfo.viewportSize.height
                val step = if (y < EDGE_PX) -SCROLL_STEP_PX else if (y > height - EDGE_PX) SCROLL_STEP_PX else 0f
                if (step != 0f) dragOffset += listState.scrollBy(step)
            }
            delay(16)
        }
    }

    fun finishDrag(drop: Boolean) {
        val held = dragIndex
        val target = if (drop) spot() else null
        dragIndex = null
        dragOffset = 0f
        if (held == null || target == null) return
        val item = player?.queue?.firstOrNull { it.index == held } ?: return
        move(held, target.third, item.track.id)
    }

    val upcomingCount = view.upcoming.size
    val clearDisabled = (player?.queue?.size ?: 0) <= (if (player?.track != null) 1 else 0)

    Column(Modifier.fillMaxSize().padding(horizontal = Dims.gutter)) {
        ScreenHeader(
            title = "Queue",
            leading = {
                IconButton(onClick = { nav.back() }) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Close the queue", tint = MousaText)
                }
            },
            actions = {
                TextButton(onClick = { sortOpen = true }, enabled = upcomingCount >= 2) { Text("Sort") }
                TextButton(onClick = { send("Autoplay") { setAutoplay(player?.autoplay != true) } }) {
                    Text("Autoplay", color = if (player?.autoplay == true) MousaAccent else MousaTextDim)
                }
                TextButton(
                    onClick = { send("Clear queue") { queueClear(true) } },
                    enabled = !clearDisabled,
                ) { Text("Clear queue") }
            },
        )
        OutlinedTextField(
            value = query,
            onValueChange = { query = it },
            modifier = Modifier.fillMaxWidth(),
            singleLine = true,
            placeholder = { Text("Add songs from your library") },
            leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
            trailingIcon = {
                if (query.isNotEmpty()) {
                    IconButton(onClick = { query = "" }) { Icon(Icons.Filled.Close, contentDescription = "Clear") }
                }
            },
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
        )
        LazyColumn(
            state = listState,
            modifier = Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            if (query.isNotBlank()) {
                when {
                    !reachable -> item(key = "add:offline") { QueueNote("Adding to the queue needs the server — you're offline.") }
                    results.isEmpty() -> if (!loading) item(key = "add:none") {
                        QueueNote("No songs in your library match “${query.trim()}”.")
                    }
                    else -> results.forEach { track ->
                        item(key = "add:${track.id}") {
                            AddRow(
                                track = track,
                                coverUrl = container.api.coverUrl(track),
                                onAdd = { send("Add to queue", "Added to queue") { queueAdd(track.id, false) } },
                                onNext = { send("Play next", "Plays next") { queueAdd(track.id, true) } },
                            )
                        }
                    }
                }
            }
            entries.forEach { entry ->
                item(key = entry.key) {
                    when (entry) {
                        is Entry.Heading -> QueueHeading(entry.title, entry.note)
                        is Entry.Note -> QueueNote(entry.text)
                        is Entry.Empty -> Column(Modifier.fillMaxWidth().padding(vertical = 32.dp)) {
                            Text("Your queue is empty", style = MaterialTheme.typography.titleMedium, color = MousaText)
                            Text(
                                "Find songs above, or pick Add to queue on any song or playlist — its ⋯.",
                                style = MaterialTheme.typography.bodyMedium,
                                color = MousaTextDim,
                                modifier = Modifier.padding(top = 6.dp),
                            )
                        }
                        is Entry.Row -> {
                            val held = dragIndex == entry.item.index
                            val marked = dropSpot?.takeIf { it.first == entry.item.index }
                            val lineColor = MousaAccent
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .zIndex(if (held) 1f else 0f)
                                    .graphicsLayer { translationY = if (held) dragOffset else 0f; alpha = if (held) 0.85f else 1f }
                                    .drawBehind {
                                        if (marked != null) {
                                            val y = if (marked.second) size.height else 0f
                                            drawLine(lineColor, Offset(0f, y), Offset(size.width, y), strokeWidth = 3.dp.toPx())
                                        }
                                    },
                            ) {
                                QueueRow(
                                    entry = entry,
                                    coverUrl = container.api.coverUrl(entry.item.track),
                                    onJump = { jump(entry.item.index) },
                                    onRemove = { send("Remove") { queueRemove(entry.item.index) } },
                                    onMenu = { Menus.track(entry.item.track, TrackMenuContext(queueIndex = entry.item.index, source = "queue")) },
                                    gripModifier = Modifier.pointerInput(entry.item.index) {
                                        detectDragGestures(
                                            onDragStart = {
                                                dragIndex = entry.item.index
                                                dragOffset = 0f
                                            },
                                            onDrag = { change, amount ->
                                                change.consume()
                                                dragOffset += amount.y
                                            },
                                            onDragEnd = { finishDrag(true) },
                                            onDragCancel = { finishDrag(false) },
                                        )
                                    },
                                )
                            }
                        }
                    }
                }
            }
            item(key = "bottom") { Box(Modifier.height(24.dp)) }
        }
    }

    if (sortOpen) {
        ModalBottomSheet(onDismissRequest = { sortOpen = false }, sheetState = rememberModalBottomSheetState()) {
            Column(Modifier.padding(bottom = 24.dp)) {
                Text(
                    "Sort the songs that come next",
                    style = MaterialTheme.typography.titleMedium,
                    color = MousaText,
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp),
                )
                SORTS.forEach { (by, label, hint) ->
                    SortEntry(label, hint) {
                        sortOpen = false
                        send("Sort") { queueSort(by) }
                    }
                }
                SortEntry("Reverse order", "") {
                    sortOpen = false
                    send("Sort") { queueSort("reverse") }
                }
            }
        }
    }
}

@Composable
private fun SortEntry(label: String, hint: String, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(onClick = onClick).padding(horizontal = 20.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, color = MousaText, modifier = Modifier.weight(1f))
        if (hint.isNotEmpty()) Text(hint, color = MousaTextDim, style = MaterialTheme.typography.bodySmall)
    }
}

@Composable
private fun QueueHeading(title: String, note: String) {
    Row(Modifier.fillMaxWidth().padding(top = 18.dp, bottom = 6.dp)) {
        Text(title.uppercase(), style = MaterialTheme.typography.labelMedium, color = MousaTextDim)
        if (note.isNotEmpty()) Text(" · $note", style = MaterialTheme.typography.labelMedium, color = MousaTextDim)
    }
}

@Composable
private fun QueueNote(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = MousaTextDim, modifier = Modifier.padding(vertical = 8.dp))
}

@Composable
private fun QueueRow(
    entry: Entry.Row,
    coverUrl: String?,
    onJump: () -> Unit,
    onRemove: () -> Unit,
    onMenu: () -> Unit,
    gripModifier: Modifier,
) {
    val track = entry.item.track
    Box(Modifier.alpha(if (track.missing || entry.dim) 0.55f else 1f)) {
        TrackRow(
            title = track.title,
            subtitle = track.artist,
            coverUrl = coverUrl,
            isCurrent = entry.current,
            onClick = onJump,
            trailing = {
                if (entry.removable) {
                    IconButton(onClick = onRemove, modifier = Modifier.size(40.dp)) {
                        Icon(Icons.Filled.Close, contentDescription = "Remove ${track.title} from the queue", tint = MousaTextDim)
                    }
                }
                IconButton(onClick = onMenu, modifier = Modifier.size(40.dp)) {
                    Icon(Icons.Filled.MoreVert, contentDescription = "More", tint = MousaTextDim)
                }
                if (entry.upcoming) {
                    Box(gripModifier.size(40.dp), contentAlignment = Alignment.Center) {
                        Icon(Icons.Filled.DragHandle, contentDescription = "Drag to move", tint = MousaTextDim)
                    }
                }
            },
        )
    }
}

@Composable
private fun AddRow(track: Track, coverUrl: String?, onAdd: () -> Unit, onNext: () -> Unit) {
    Box(Modifier.alpha(if (track.missing) 0.55f else 1f)) {
        TrackRow(
            title = track.title,
            subtitle = track.artist.ifBlank { "Unknown artist" },
            coverUrl = coverUrl,
            onClick = onAdd,
            trailing = {
                IconButton(onClick = onNext, modifier = Modifier.size(40.dp)) {
                    Icon(Icons.Filled.QueuePlayNext, contentDescription = "Play next", tint = MousaTextDim)
                }
                IconButton(onClick = onAdd, modifier = Modifier.size(40.dp)) {
                    Icon(Icons.Filled.PlaylistAdd, contentDescription = "Add to queue", tint = MousaTextDim)
                }
            },
        )
    }
}
