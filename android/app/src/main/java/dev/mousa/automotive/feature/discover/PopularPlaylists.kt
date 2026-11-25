package dev.mousa.automotive.feature.discover

import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items as gridItems
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.OpenInNew
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.mousa.automotive.data.PopularCard
import dev.mousa.automotive.data.PopularTrack
import dev.mousa.automotive.data.YtItem
import dev.mousa.automotive.feature.search.Preview
import dev.mousa.automotive.ui.CoverArt
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaDanger
import dev.mousa.automotive.ui.MousaOnAccent
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.ScreenHeader
import dev.mousa.automotive.ui.TrackRow
import dev.mousa.automotive.ui.formatDuration
import dev.mousa.automotive.ui.nav.LocalContainer

// ---- discover playlists / covers ----
// Drawing Discover's popular playlists (PopularPlaylistsStore holds their data and actions):
// web/src/discover-playlists-view.ts.

private val CardWidth = 140.dp
private const val ROW_LIMIT = 20

private fun sourceName(source: String) = if (source == "spotify") "Spotify" else "YouTube Music"

private fun countText(count: Int?, truncated: Boolean = false): String =
    if (count == null) "" else "$count${if (truncated) "+" else ""} song${if (count == 1) "" else "s"}"

/** A popular shelf of the root page: title, "Show all", and a row of cards. */
@Composable
internal fun PopularShelfSection(store: PopularStore, row: PopularRow) {
    val shelf = row.shelf
    Column(Modifier.fillMaxWidth().padding(top = 14.dp, bottom = 4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(shelf.title, style = MaterialTheme.typography.titleLarge, color = MousaText, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (!shelf.subtitle.isNullOrEmpty()) Text(shelf.subtitle, style = MaterialTheme.typography.bodySmall, color = MousaTextDim)
            }
            if (shelf.cards.size > 6) TextButton(onClick = { store.showAll(row) }) { Text("Show all", color = MousaTextDim) }
        }
        LazyRow(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            items(shelf.cards.take(ROW_LIMIT), key = { importKey(it) }) { PopularCardView(store, it) }
        }
    }
}

/** A card: the cover (or a generated one), a badge for where it comes from, the title and a line about it. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun PopularCardView(store: PopularStore, card: PopularCard) {
    // YouTube's own line already says who made it and how many songs
    val sub = (if (card.source == "youtube") listOf(card.description) else listOf(card.description, countText(card.trackCount)))
        .filter { it.isNotEmpty() }.joinToString(" · ").ifEmpty { sourceName(card.source) }
    Column(Modifier.width(CardWidth).combinedClickable(onClick = { store.open(card) })) {
        Box(Modifier.size(CardWidth)) {
            CoverArt(card.coverUrl, card.title, CardWidth)
            SourceBadge(card.source, Modifier.align(Alignment.TopStart).padding(8.dp))
        }
        Text(card.title, style = MaterialTheme.typography.bodyMedium, color = MousaText, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 8.dp))
        Text(sub, style = MaterialTheme.typography.bodySmall, color = MousaTextDim, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun SourceBadge(source: String, modifier: Modifier = Modifier) {
    Text(
        sourceName(source),
        style = MaterialTheme.typography.labelSmall,
        color = if (source == "spotify") Color(0xFF1ED760) else Color(0xFFFF6B6B),
        modifier = modifier.clip(CircleShape).background(Color.Black.copy(alpha = 0.62f)).padding(horizontal = 7.dp, vertical = 2.dp),
    )
}

/** A popular shelf's "Show all" page. */
@Composable
internal fun PopularShelfPage(store: PopularStore, row: PopularRow) {
    LazyVerticalGrid(
        GridCells.Adaptive(CardWidth),
        Modifier.fillMaxSize().padding(horizontal = Dims.gutter),
        contentPadding = PaddingValues(bottom = 24.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        item(span = { GridItemSpan(maxLineSpan) }) {
            Column {
                BackButton(store)
                ScreenHeader(phoneTitle = true, title = row.shelf.title, subtitle = row.shelf.subtitle)
            }
        }
        gridItems(row.shelf.cards.take(200), key = { importKey(it) }) { PopularCardView(store, it) }
    }
}

@Composable
private fun BackButton(store: PopularStore) {
    IconButton(onClick = { store.back() }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back", tint = MousaText) }
}

/** The preview page of one popular playlist: cover, title, Import to library, and the tracks to listen to first. */
@Composable
internal fun PopularPlaylistPage(
    store: PopularStore,
    page: PopularPage.PlaylistPage,
    importing: Boolean,
    reachable: Boolean,
    /** why downloading cannot work (yt-dlp missing on the server), or null */
    blocked: String?,
) {
    val container = LocalContainer.current
    val context = LocalContext.current
    val uriHandler = LocalUriHandler.current
    val discover = DiscoverStore.of(container)
    val card = page.card
    val tracks = page.tracks
    val source = sourceName(card.source)
    val count = if (tracks != null) countText(tracks.size, page.truncated) else countText(card.trackCount)
    val canImport = !tracks.isNullOrEmpty() && !importing && reachable && blocked == null
    // a clip playing here stops with the page
    DisposableEffect(Unit) { onDispose { Preview.stop() } }

    LazyColumn(Modifier.fillMaxSize().padding(horizontal = Dims.gutter), contentPadding = PaddingValues(bottom = 24.dp)) {
        item { BackButton(store) }
        item {
            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                CoverArt(card.coverUrl, card.title, Dims.artLarge)
                Text("Playlist · $source", style = MaterialTheme.typography.labelMedium, color = MousaTextDim, modifier = Modifier.padding(top = 12.dp))
                Text(card.title, style = MaterialTheme.typography.headlineMedium, color = MousaText, textAlign = TextAlign.Center)
                val line = listOf(if (card.source == "youtube") "" else card.description, count).filter { it.isNotEmpty() }.joinToString(" · ")
                if (line.isNotEmpty()) Text(line, color = MousaTextDim, textAlign = TextAlign.Center)
                Row(Modifier.padding(top = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Button(
                        onClick = { store.import(card) },
                        enabled = canImport,
                        colors = ButtonDefaults.buttonColors(MousaAccent, MousaOnAccent),
                    ) {
                        if (importing) CircularProgressIndicator(Modifier.size(18.dp), color = MousaOnAccent, strokeWidth = 2.dp)
                        Text(if (importing) "Starting…" else "Import to library", modifier = Modifier.padding(start = if (importing) 8.dp else 0.dp))
                    }
                    if (card.url.isNotEmpty()) {
                        OutlinedButton(onClick = { runCatching { uriHandler.openUri(card.url) } }) {
                            Icon(Icons.AutoMirrored.Filled.OpenInNew, null, Modifier.size(18.dp))
                            Text("Open in $source", modifier = Modifier.padding(start = 6.dp))
                        }
                    }
                }
                if (blocked != null) Text(blocked, color = MousaDanger, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 6.dp))
                if (page.truncated) {
                    Text(
                        "$source's public page shows the first ${tracks?.size ?: 100} songs of this playlist; that is what an import brings.",
                        color = MousaTextDim, style = MaterialTheme.typography.bodySmall, textAlign = TextAlign.Center, modifier = Modifier.padding(top = 8.dp),
                    )
                }
            }
        }
        when {
            tracks == null -> item {
                Row(Modifier.fillMaxWidth().padding(32.dp), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
                    CircularProgressIndicator(Modifier.size(22.dp), color = MousaAccent, strokeWidth = 2.dp)
                    Text("Loading…", color = MousaTextDim, modifier = Modifier.padding(start = 12.dp))
                }
            }
            page.error != null -> item { Message("Could not load this playlist", page.error) }
            tracks.isEmpty() -> item { Message("No songs", "$source listed nothing playable here.") }
            else -> items(tracks.size) { i ->
                val track = tracks[i]
                val key = track.videoId ?: track.previewUrl
                val previewing = key != null && Preview.videoId == key
                val sounding = key != null && Preview.isPreviewing(key)
                TrackRow(
                    title = track.title,
                    subtitle = listOfNotNull(
                        track.artist.ifEmpty { track.subtitle }.takeIf { it.isNotEmpty() },
                        if (track.downloaded) "In library" else null,
                        if (track.durationMs > 0) formatDuration(track.durationMs) else null,
                    ).joinToString(" · "),
                    coverUrl = track.thumbnailUrl,
                    isCurrent = previewing,
                    leading = "${i + 1}",
                    onClick = {
                        val trackId = track.trackId
                        if (trackId != null) discover.playTrack(trackId)
                        else if (key != null) Preview.toggle(context, container, key)
                    },
                    trailing = {
                        if (track.trackId != null || key != null) {
                            Icon(
                                if (sounding) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                                contentDescription = if (track.trackId != null) "Play" else if (track.videoId != null) "Play without downloading" else "Play a 30-second preview",
                                tint = MousaAccent,
                                modifier = Modifier.padding(horizontal = 6.dp),
                            )
                        }
                        if (track.videoId != null && track.trackId == null && blocked == null) {
                            IconButton(onClick = { discover.downloadOnly(track.asYtItem()) }) {
                                Icon(Icons.Filled.Download, "Download ${track.title}", tint = MousaText)
                            }
                        }
                    },
                )
            }
        }
    }
}

private fun PopularTrack.asYtItem() = YtItem(
    type = "song", title = title, subtitle = subtitle, artist = artist, thumbnailUrl = thumbnailUrl,
    videoId = videoId, durationMs = durationMs, downloaded = downloaded, trackId = trackId,
)

@Composable
private fun Message(title: String, body: String) {
    Column(Modifier.fillMaxWidth().padding(32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Text(title, style = MaterialTheme.typography.titleLarge, color = MousaText, textAlign = TextAlign.Center)
        Text(body, color = MousaTextDim, textAlign = TextAlign.Center, modifier = Modifier.padding(top = 8.dp))
    }
}

// ---- end discover playlists / covers ----
