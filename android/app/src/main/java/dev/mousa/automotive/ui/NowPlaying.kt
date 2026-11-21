package dev.mousa.automotive.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.data.QueueItem
import dev.mousa.automotive.vm.MousaViewModel
import dev.mousa.automotive.vm.UiState

/** The queue split the way Spotify shows it: what plays, what you queued, what comes next. */
data class QueueSections(
    val current: QueueItem?,
    val queued: List<QueueItem>,
    val upNext: List<QueueItem>,
    val playedCount: Int,
)

fun PlayerState.sections(): QueueSections {
    val ordered = inPlayOrder()
    val pos = currentPlayPosition(ordered)
    val current = ordered.getOrNull(pos)
    val upcoming = if (pos >= 0) ordered.drop(pos + 1) else ordered
    val queuedSet = queued.toSet()
    val mine = upcoming.takeWhile { it.index in queuedSet }
    return QueueSections(current, mine, upcoming.drop(mine.size), playedCount = pos.coerceAtLeast(0))
}

/**
 * Full-screen Now Playing: big artwork and controls on the left, the upcoming songs on the
 * right (tap one to play it, × to take it out of the queue).
 */
@Composable
fun NowPlayingScreen(ui: UiState, vm: MousaViewModel) {
    val player = ui.player
    val track = player?.track

    Row(Modifier.fillMaxSize().padding(Dims.gutter)) {
        // ---- the song
        Column(
            modifier = Modifier
                .weight(1.1f)
                .fillMaxHeight(),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { vm.back() }) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back", tint = MousaText)
                }
                Text(
                    player?.context?.let { describeContext(it, ui) } ?: "Now playing",
                    style = MaterialTheme.typography.titleMedium,
                    color = MousaTextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(start = 8.dp),
                )
            }
            Spacer(Modifier.weight(0.3f))
            Artwork(vm.coverUrl(track), Dims.artLarge, corner = 16.dp)
            Spacer(Modifier.height(20.dp))
            Text(
                track?.title ?: "Nothing playing",
                style = MaterialTheme.typography.headlineMedium,
                color = MousaText,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                textAlign = TextAlign.Center,
            )
            Text(
                listOfNotNull(track?.artist?.takeIf { it.isNotBlank() }, track?.album?.takeIf { it.isNotBlank() })
                    .joinToString(" · ")
                    .ifEmpty { if (track == null) "Pick a playlist or a song" else "" },
                style = MaterialTheme.typography.bodyLarge,
                color = MousaTextDim,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                textAlign = TextAlign.Center,
                modifier = Modifier.padding(top = 4.dp),
            )
            Spacer(Modifier.height(16.dp))
            SeekBar(player, vm, Modifier.widthIn(max = 620.dp))
            Spacer(Modifier.height(8.dp))
            TransportButtons(player, vm, large = true)
            Spacer(Modifier.height(14.dp))
            PlayingElsewhere(ui, vm)
            Spacer(Modifier.weight(0.4f))
        }

        // ---- up next
        Box(Modifier.weight(1f).fillMaxHeight().padding(start = 24.dp)) {
            UpNextList(ui, vm)
        }
    }
}

@Composable
private fun UpNextList(ui: UiState, vm: MousaViewModel) {
    val player = ui.player
    if (player == null || player.queue.isEmpty()) {
        EmptyState("Nothing queued", "Play a playlist or a song to fill the queue.")
        return
    }
    val sections = player.sections()
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(bottom = 16.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (sections.queued.isNotEmpty()) {
            item { SectionHeader("Next in queue") }
            items(sections.queued, key = { "q${it.index}" }) { item -> QueueRow(item, vm, ui) }
        }
        item { SectionHeader(if (sections.queued.isEmpty()) "Up next" else "Then") }
        if (sections.upNext.isEmpty()) {
            item {
                Text(
                    if (player.autoplay) "More songs are added when the last one starts." else "This is the last song.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MousaTextDim,
                )
            }
        }
        items(sections.upNext.take(UP_NEXT_LIMIT), key = { "u${it.index}" }) { item -> QueueRow(item, vm, ui) }
    }
}

@Composable
fun QueueRow(item: QueueItem, vm: MousaViewModel, ui: UiState, leading: String? = null) {
    TrackRowFor(
        track = item.track,
        coverUrl = vm.coverUrl(item.track),
        isCurrent = ui.player?.track != null && item.index == ui.player.queueIndex,
        onClick = { vm.jumpTo(item) },
        leading = leading,
    ) {
        RowAction(Icons.Filled.Close, "Remove from queue") { vm.removeFromQueue(item) }
    }
}

/** "Playing from Road trip", "Playing from your library". */
fun describeContext(context: String, ui: UiState): String = when {
    context.startsWith("playlist:") -> {
        val id = context.removePrefix("playlist:").toLongOrNull()
        val name = ui.playlists.firstOrNull { it.id == id }?.name ?: ui.selectedPlaylist?.playlist?.takeIf { it.id == id }?.name
        if (name != null) "Playing from $name" else "Playing from a playlist"
    }
    context == "library" -> "Playing from your library"
    context == "search" -> "Playing from search"
    else -> "Now playing"
}

private const val UP_NEXT_LIMIT = 200
