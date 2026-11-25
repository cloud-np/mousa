package dev.mousa.automotive.feature.discover

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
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
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.mousa.automotive.data.ArtistCard
import dev.mousa.automotive.data.MoodChip
import dev.mousa.automotive.data.PlaylistCard
import dev.mousa.automotive.data.Shelf
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.data.YtItem
import dev.mousa.automotive.offline.Offline
import dev.mousa.automotive.state.SearchIntent
import dev.mousa.automotive.ui.menu.Menus
import dev.mousa.automotive.ui.menu.TrackMenuContext
import dev.mousa.automotive.ui.Artwork
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaBackground
import dev.mousa.automotive.ui.MousaDanger
import dev.mousa.automotive.ui.MousaOnAccent
import dev.mousa.automotive.ui.MousaSurface
import dev.mousa.automotive.ui.MousaSurfaceHigh
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.ScreenHeader
import dev.mousa.automotive.ui.formatDuration
import dev.mousa.automotive.ui.nav.LocalContainer
import dev.mousa.automotive.ui.nav.LocalNavigator
import dev.mousa.automotive.ui.nav.Route

/** Cards a shelf shows before "Show all" is worth offering. */
private const val ROW_LIMIT = 20
private val CardWidth = 140.dp

@Composable
fun DiscoverScreen() {
    val container = LocalContainer.current
    val store = remember { DiscoverStore.of(container) }
    val state by store.state.collectAsState()
    val reachable by Offline.serverReachable.collectAsState()
    // ---- discover playlists / covers ---- popular playlists: own store, own request
    val popular = remember { PopularStore.of(container) }
    val popularState by popular.state.collectAsState()
    LaunchedEffect(Unit) { store.enter(); popular.enter(); popular.load() }
    LaunchedEffect(reachable) { if (reachable) { store.serverBack(); popular.serverBack() } }
    BackHandler(enabled = state.stack.isNotEmpty() || popularState.stack.isNotEmpty()) { if (!popular.back()) store.back() }

    when (val top = popularState.stack.lastOrNull()) {
        is PopularPage.ShelfPage -> { PopularShelfPage(popular, top.row); return }
        is PopularPage.PlaylistPage -> {
            PopularPlaylistPage(popular, top, importing = popularState.importing == importKey(top.card), reachable = reachable, blocked = state.downloadBlocked)
            return
        }
        null -> Unit
    }
    // ---- end discover playlists / covers ----

    when (val top = state.stack.lastOrNull()) {
        null -> RootPage(store, popular, popularState, state, reachable)
        is DiscoverDetail.ListPage -> ListPage(store, state, top, reachable)
        is DiscoverDetail.MoodPage -> MoodPage(store, state, top)
        is DiscoverDetail.ShelfPage -> ShelfPage(store, state, top.shelf)
    }
}

// ---------------------------------------------------------------- the root page

@Composable
private fun RootPage(store: DiscoverStore, popular: PopularStore, pop: PopularState, d: DiscoverState, reachable: Boolean) {
    val nav = LocalNavigator.current
    val showLibrary = d.filter == DiscoverFilter.All || d.filter == DiscoverFilter.Library
    val showYoutube = d.filter == DiscoverFilter.All || d.filter == DiscoverFilter.Youtube
    // ---- discover playlists / covers ---- offline, nothing popular can be opened or imported: it waits for the server
    val showPopular = (d.filter == DiscoverFilter.All || d.filter == DiscoverFilter.Popular) && reachable
    val popularRows = if (showPopular) pop.rows ?: emptyList() else emptyList()
    val loadingPopular = showPopular && pop.loading && popularRows.isEmpty()
    // offline, YouTube items could be neither downloaded nor opened: they wait for the server
    val youtube = if (showYoutube && reachable) d.youtube ?: emptyList() else emptyList()
    val shelves: List<Any> = ((if (showLibrary) d.library ?: emptyList() else emptyList()) + youtube + popularRows)
        .sortedBy { if (it is Shelf) it.order else (it as PopularRow).order }

    val note: String? = when {
        showYoutube && !reachable -> "YouTube Music picks need the server — you're offline. Your library still plays."
        showYoutube && !d.youtubeLoading && d.youtube != null && d.youtube.isEmpty() ->
            "YouTube Music picks are unavailable right now${d.youtubeError?.takeIf { it.isNotEmpty() }?.let { " ($it)" } ?: ""}. Your library shelves still work."
        else -> null
    }
    val loadingLibrary = showLibrary && d.library == null
    val loadingYoutube = showYoutube && reachable && d.youtubeLoading && d.youtube.isNullOrEmpty()
    val empty = shelves.isEmpty() && !loadingLibrary && !loadingYoutube && !loadingPopular

    LazyColumn(Modifier.fillMaxSize().padding(horizontal = Dims.gutter), contentPadding = PaddingValues(bottom = 24.dp)) {
        item {
            ScreenHeader(
                title = "Discover",
                subtitle = "Picked from your listening, your library and YouTube Music",
                actions = {
                    OutlinedButton(onClick = { store.load(force = true); popular.load(force = true) }) {
                        Icon(Icons.Filled.Refresh, null, Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Refresh")
                    }
                },
            )
        }
        item {
            Row(Modifier.padding(vertical = 8.dp).horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf(DiscoverFilter.All to "All", DiscoverFilter.Library to "Your library", DiscoverFilter.Popular to "Popular playlists", DiscoverFilter.Youtube to "YouTube Music").forEach { (f, label) ->
                    FilterChip(
                        selected = d.filter == f,
                        onClick = { store.setFilter(f) },
                        label = { Text(label) },
                        colors = FilterChipDefaults.filterChipColors(
                            selectedContainerColor = MousaAccent,
                            selectedLabelColor = MousaOnAccent,
                            labelColor = MousaText,
                        ),
                    )
                }
            }
        }
        if (note != null) item { Text(note, style = MaterialTheme.typography.bodySmall, color = MousaTextDim, modifier = Modifier.padding(bottom = 8.dp)) }
        if (loadingLibrary) item { SkeletonShelf() }
        items(shelves, key = { if (it is Shelf) "${it.source}:${it.id}" else "popular:${(it as PopularRow).shelf.id}" }) { shelf ->
            if (shelf is Shelf) ShelfSection(store, d, shelf) else PopularShelfSection(popular, shelf as PopularRow)
        }
        if (loadingPopular) {
            item { SkeletonShelf() }
            item { SkeletonShelf() }
        }
        if (loadingYoutube) {
            item { SkeletonShelf() }
            item { SkeletonShelf() }
        }
        if (empty) {
            item {
                Column(Modifier.fillMaxWidth().padding(vertical = 40.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text("Nothing to discover yet", style = MaterialTheme.typography.headlineSmall, color = MousaText)
                    Text(
                        "Play a few songs, or search YouTube Music and download something — this page fills up from what you listen to.",
                        color = MousaTextDim, textAlign = TextAlign.Center, modifier = Modifier.padding(top = 10.dp, bottom = 16.dp),
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Button(onClick = { nav.tab(Route.Search) }, colors = ButtonDefaults.buttonColors(MousaAccent, MousaOnAccent)) { Text("Search YouTube Music") }
                        OutlinedButton(onClick = { nav.tab(Route.Import) }) { Text("Import from Spotify") }
                    }
                }
            }
        }
    }
}

@Composable
internal fun SkeletonShelf() {
    Column(Modifier.padding(vertical = 14.dp)) {
        Box(Modifier.width(160.dp).height(18.dp).clip(RoundedCornerShape(6.dp)).background(MousaSurfaceHigh))
        Row(Modifier.padding(top = 12.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            repeat(3) {
                Column(Modifier.width(CardWidth)) {
                    Box(Modifier.size(CardWidth).clip(RoundedCornerShape(10.dp)).background(MousaSurface))
                    Box(Modifier.padding(top = 8.dp).width(100.dp).height(12.dp).clip(RoundedCornerShape(4.dp)).background(MousaSurface))
                }
            }
        }
    }
}

private fun shelfSize(shelf: Shelf): Int = when (shelf.layout) {
    "tracks" -> shelf.tracks.size
    "artists" -> shelf.artists.size
    "playlists" -> shelf.playlists.size
    "youtube" -> shelf.items.size
    else -> shelf.moods.size
}

@Composable
private fun ShelfSection(store: DiscoverStore, d: DiscoverState, shelf: Shelf) {
    val canShowAll = shelf.layout != "moods" && (shelfSize(shelf) > 6 || !shelf.playlistId.isNullOrEmpty())
    Column(Modifier.fillMaxWidth().padding(top = 14.dp, bottom = 4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(shelf.title, style = MaterialTheme.typography.titleLarge, color = MousaText, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (!shelf.subtitle.isNullOrEmpty()) Text(shelf.subtitle, style = MaterialTheme.typography.bodySmall, color = MousaTextDim)
            }
            if (shelf.layout == "tracks") {
                IconButton(onClick = { store.playShelf(shelf) }) { Icon(Icons.Filled.PlayArrow, "Play ${shelf.title}", tint = MousaAccent) }
            }
            if (canShowAll) TextButton(onClick = { store.showAll(shelf) }) { Text("Show all", color = MousaTextDim) }
        }
        LazyRow(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            shelfCards(store, d, shelf, ROW_LIMIT)
        }
    }
}

/** The cards of a shelf as the items of a LazyRow. */
private fun androidx.compose.foundation.lazy.LazyListScope.shelfCards(store: DiscoverStore, d: DiscoverState, shelf: Shelf, limit: Int) {
    when (shelf.layout) {
        "tracks" -> items(shelf.tracks.take(limit), key = { it.id }) { TrackCardView(store, shelf, it) }
        "artists" -> items(shelf.artists.take(limit), key = { it.name }) { ArtistCardView(store, it) }
        "playlists" -> items(shelf.playlists.take(limit), key = { it.playlist.id }) { PlaylistCardView(store, it) }
        "youtube" -> items(shelf.items.take(limit)) { YtCardView(store, d, it) }
        "moods" -> items(shelf.moods) { MoodTile(store, it, Modifier.width(CardWidth)) }
    }
}

// ---------------------------------------------------------------- cards

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun CardFrame(
    title: String,
    sub: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    round: Boolean = false,
    art: @Composable (Dp) -> Unit,
    overlay: @Composable androidx.compose.foundation.layout.BoxScope.() -> Unit = {},
    onLongClick: (() -> Unit)? = null,
) {
    Column(modifier.combinedClickable(onClick = onClick, onLongClick = onLongClick)) {
        Box(Modifier.size(CardWidth)) {
            Box(Modifier.size(CardWidth).clip(if (round) CircleShape else RoundedCornerShape(10.dp))) { art(CardWidth) }
            overlay()
        }
        Text(title, style = MaterialTheme.typography.bodyMedium, color = MousaText, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 8.dp))
        Text(sub, style = MaterialTheme.typography.bodySmall, color = MousaTextDim, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun PlayDot(label: String, onClick: () -> Unit, modifier: Modifier = Modifier) {
    Box(
        modifier.padding(8.dp).size(36.dp).clip(CircleShape).background(MousaAccent).clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) { Icon(Icons.Filled.PlayArrow, label, tint = MousaOnAccent) }
}

@Composable
private fun TrackCardView(store: DiscoverStore, shelf: Shelf, track: Track) {
    val api = LocalContainer.current.api
    CardFrame(
        title = track.title,
        sub = track.artist.ifEmpty { "Unknown artist" },
        onClick = { store.playShelf(shelf, track.id) },
        modifier = Modifier.width(CardWidth).alphaIf(track.missing),
        onLongClick = { Menus.track(track, TrackMenuContext(source = "library")) },
        art = { Artwork(api.coverUrl(track), it) },
        overlay = { PlayDot("Play ${track.title}", { store.playShelf(shelf, track.id) }, Modifier.align(Alignment.BottomEnd)) },
    )
}

private fun Modifier.alphaIf(dim: Boolean): Modifier = if (dim) this.alpha(0.45f) else this

@Composable
private fun ArtistCardView(store: DiscoverStore, artist: ArtistCard) {
    val api = LocalContainer.current.api
    val sub = if (artist.plays > 0) "${artist.plays} play${if (artist.plays == 1) "" else "s"} · ${artist.trackCount} songs"
    else "${artist.trackCount} song${if (artist.trackCount == 1) "" else "s"}"
    CardFrame(
        title = artist.name,
        sub = sub,
        onClick = { store.playArtist(artist.name) },
        modifier = Modifier.width(CardWidth),
        round = true,
        art = { Artwork(api.coverUrl(artist.artUrl, artist.thumbnailUrl), it) },
        overlay = { PlayDot("Play ${artist.name}", { store.playArtist(artist.name) }, Modifier.align(Alignment.BottomEnd)) },
    )
}

@Composable
private fun PlaylistCardView(store: DiscoverStore, card: PlaylistCard) {
    val container = LocalContainer.current
    val nav = LocalNavigator.current
    val api = container.api
    val playlist = card.playlist
    val urls = card.covers.mapNotNull { api.coverUrl(it.artUrl, it.thumbnailUrl) }
    CardFrame(
        title = playlist.name,
        sub = "${playlist.trackCount} song${if (playlist.trackCount == 1) "" else "s"}",
        onClick = { nav.open(Route.Playlist(playlist.id)) },
        modifier = Modifier.width(CardWidth),
        art = { size ->
            if (urls.size >= 4) {
                Column {
                    for (row in 0..1) Row {
                        for (col in 0..1) Artwork(urls[row * 2 + col], size / 2)
                    }
                }
            } else {
                Artwork(api.mediaUrl(playlist.coverUrl) ?: urls.firstOrNull(), size)
            }
        },
        overlay = { PlayDot("Play ${playlist.name}", { store.playPlaylist(playlist.id) }, Modifier.align(Alignment.BottomEnd)) },
    )
}

@Composable
private fun YtCardView(store: DiscoverStore, d: DiscoverState, item: YtItem) {
    val typeLabel = mapOf("song" to "Song", "video" to "Video", "album" to "Album", "playlist" to "Playlist", "artist" to "Artist")
    val nav = LocalNavigator.current
    val art: @Composable (Dp) -> Unit = { Artwork(item.thumbnailUrl, it) }
    val w = Modifier.width(CardWidth)
    when {
        item.type == "artist" -> CardFrame(item.title, item.subtitle.ifEmpty { "Artist" }, { SearchIntent.query = item.title; nav.tab(Route.Search) }, w, round = true, art = art)
        item.type == "album" || item.type == "playlist" ->
            CardFrame(item.title, item.subtitle.ifEmpty { typeLabel[item.type] ?: "" }, { store.openItemList(item) }, w, art = art)
        item.trackId != null -> CardFrame(
            item.title, item.artist.ifEmpty { item.subtitle }, { store.playTrack(item.trackId) }, w, art = art,
            overlay = {
                PlayDot("Play ${item.title}", { store.playTrack(item.trackId) }, Modifier.align(Alignment.BottomEnd))
                Box(
                    Modifier.align(Alignment.TopStart).padding(8.dp).size(22.dp).clip(CircleShape).background(MousaAccent),
                    contentAlignment = Alignment.Center,
                ) { Icon(Icons.Filled.Check, "In your library", tint = MousaOnAccent, modifier = Modifier.size(14.dp)) }
            },
        )
        d.downloadBlocked != null -> CardFrame(item.title, item.artist.ifEmpty { item.subtitle }, { SearchIntent.query = "${item.artist} ${item.title}".trim(); nav.tab(Route.Search) }, w, art = art)
        else -> CardFrame(
            item.title, item.artist.ifEmpty { item.subtitle }, { store.downloadAndPlay(item) }, w, art = art,
            overlay = {
                PlayDot("Download and play", { store.downloadAndPlay(item) }, Modifier.align(Alignment.BottomEnd))
                Box(
                    Modifier.align(Alignment.TopEnd).padding(8.dp).size(32.dp).clip(CircleShape).background(MousaBackground.copy(alpha = 0.7f))
                        .clickable { store.downloadOnly(item) },
                    contentAlignment = Alignment.Center,
                ) { Icon(Icons.Filled.Download, "Download ${item.title}", tint = MousaText, modifier = Modifier.size(18.dp)) }
            },
        )
    }
}

private fun parseMood(color: String?): Color? = color?.let { runCatching { Color(android.graphics.Color.parseColor(it)) }.getOrNull() }

@Composable
private fun MoodTile(store: DiscoverStore, mood: MoodChip, modifier: Modifier = Modifier) {
    Box(
        modifier.height(64.dp).clip(RoundedCornerShape(10.dp)).background(parseMood(mood.color) ?: MousaSurfaceHigh)
            .clickable { store.openMood(mood.title, mood.params, mood.color) }.padding(12.dp),
        contentAlignment = Alignment.CenterStart,
    ) { Text(mood.title, style = MaterialTheme.typography.titleSmall, color = Color.White, maxLines = 2, overflow = TextOverflow.Ellipsis) }
}

// ---------------------------------------------------------------- detail pages

@Composable
private fun BackBar(store: DiscoverStore) {
    IconButton(onClick = { store.back() }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back", tint = MousaText) }
}

@Composable
private fun Loading() {
    Row(Modifier.fillMaxWidth().padding(32.dp), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
        CircularProgressIndicator(Modifier.size(22.dp), color = MousaAccent, strokeWidth = 2.dp)
        Text("Loading…", color = MousaTextDim, modifier = Modifier.padding(start = 12.dp))
    }
}

@Composable
private fun Message(title: String, body: String) {
    Column(Modifier.fillMaxWidth().padding(32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Text(title, style = MaterialTheme.typography.titleLarge, color = MousaText, textAlign = TextAlign.Center)
        Text(body, color = MousaTextDim, textAlign = TextAlign.Center, modifier = Modifier.padding(top = 8.dp))
    }
}

@Composable
private fun ShelfPage(store: DiscoverStore, d: DiscoverState, shelf: Shelf) {
    LazyVerticalGrid(
        GridCells.Adaptive(CardWidth),
        Modifier.fillMaxSize().padding(horizontal = Dims.gutter),
        contentPadding = PaddingValues(bottom = 24.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        item(span = { GridItemSpan(maxLineSpan) }) {
            Column {
                BackBar(store)
                ScreenHeader(
                    phoneTitle = true,
                    title = shelf.title,
                    subtitle = shelf.subtitle,
                    actions = {
                        if (shelf.layout == "tracks") {
                            Button(onClick = { store.playShelf(shelf) }, colors = ButtonDefaults.buttonColors(MousaAccent, MousaOnAccent)) {
                                Icon(Icons.Filled.PlayArrow, null, Modifier.size(18.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Play all")
                            }
                        }
                    },
                )
            }
        }
        when (shelf.layout) {
            "tracks" -> gridItems(shelf.tracks.take(200), key = { it.id }) { TrackCardView(store, shelf, it) }
            "artists" -> gridItems(shelf.artists.take(200), key = { it.name }) { ArtistCardView(store, it) }
            "playlists" -> gridItems(shelf.playlists.take(200), key = { it.playlist.id }) { PlaylistCardView(store, it) }
            "youtube" -> gridItems(shelf.items.take(200)) { YtCardView(store, d, it) }
            "moods" -> gridItems(shelf.moods) { MoodTile(store, it) }
        }
    }
}

@Composable
private fun MoodPage(store: DiscoverStore, d: DiscoverState, mood: DiscoverDetail.MoodPage) {
    LazyColumn(Modifier.fillMaxSize().padding(horizontal = Dims.gutter), contentPadding = PaddingValues(bottom = 24.dp)) {
        item { BackBar(store) }
        item {
            Column(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(parseMood(mood.color) ?: MousaSurfaceHigh).padding(20.dp),
            ) {
                Text("Moods & genres", style = MaterialTheme.typography.labelMedium, color = Color.White.copy(alpha = 0.8f))
                Text(mood.title, style = MaterialTheme.typography.headlineMedium, color = Color.White)
            }
        }
        when {
            mood.shelves == null -> item { Loading() }
            mood.error != null -> item { Message("Could not load ${mood.title}", mood.error) }
            mood.shelves.isEmpty() -> item { Message("Nothing here", "YouTube Music has no playlists for this right now.") }
            else -> items(mood.shelves, key = { it.id }) { ShelfSection(store, d, it) }
        }
    }
}

@Composable
private fun ListPage(store: DiscoverStore, d: DiscoverState, list: DiscoverDetail.ListPage, reachable: Boolean) {
    val items = list.items ?: emptyList()
    val inLibrary = items.count { it.downloaded }
    val kind = when (list.listType) { "album" -> "Album"; "radio" -> "Radio"; else -> "Playlist" }
    val count = if (list.items != null) "${items.size} song${if (items.size == 1) "" else "s"}${if (inLibrary > 0) " · $inLibrary in your library" else ""}" else ""
    val blocked = d.downloadBlocked
    val canDownload = items.isNotEmpty() && reachable
    LazyColumn(Modifier.fillMaxSize().padding(horizontal = Dims.gutter), contentPadding = PaddingValues(bottom = 24.dp)) {
        item { BackBar(store) }
        item {
            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                Artwork(list.thumbnailUrl, Dims.artLarge)
                Text("$kind · YouTube Music", style = MaterialTheme.typography.labelMedium, color = MousaTextDim, modifier = Modifier.padding(top = 12.dp))
                Text(list.title, style = MaterialTheme.typography.headlineMedium, color = MousaText, textAlign = TextAlign.Center)
                Text(
                    list.subtitle + (if (list.subtitle.isNotEmpty() && count.isNotEmpty()) " · " else "") + count,
                    color = MousaTextDim, textAlign = TextAlign.Center,
                )
                Row(Modifier.padding(top = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (inLibrary > 0) {
                        Button(onClick = { store.playList(list) }, colors = ButtonDefaults.buttonColors(MousaAccent, MousaOnAccent)) {
                            Icon(Icons.Filled.PlayArrow, null, Modifier.size(18.dp))
                            Text(if (inLibrary == items.size) "Play all" else "Play downloaded")
                        }
                    }
                    OutlinedButton(
                        onClick = { store.downloadList(list, asPlaylist = true) },
                        enabled = canDownload && (blocked == null || inLibrary == items.size),
                    ) {
                        Icon(Icons.Filled.Add, null, Modifier.size(18.dp))
                        Text("Save as playlist")
                    }
                    OutlinedButton(
                        onClick = { store.downloadList(list, asPlaylist = false) },
                        enabled = canDownload && blocked == null && inLibrary < items.size,
                    ) {
                        Icon(Icons.Filled.Download, null, Modifier.size(18.dp))
                        Text("Download all")
                    }
                }
                if (blocked != null) Text(blocked, color = MousaDanger, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 6.dp))
            }
        }
        when {
            list.items == null -> item { Loading() }
            list.error != null -> item { Message("Could not load this list", list.error) }
            items.isEmpty() -> item { Message("No songs", "YouTube Music listed nothing playable here.") }
            else -> items(items.size) { i -> ListRow(store, d, items[i], i) }
        }
    }
}

@Composable
private fun ListRow(store: DiscoverStore, d: DiscoverState, item: YtItem, index: Int) {
    Row(Modifier.fillMaxWidth().heightRowMin().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Text("${index + 1}", color = MousaTextDim, style = MaterialTheme.typography.bodySmall, modifier = Modifier.width(26.dp))
        Artwork(item.thumbnailUrl, Dims.artSmall)
        Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
            Text(item.title, color = MousaText, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyLarge)
            val badge = if (item.downloaded) "In library" else if (item.type == "song") "Song" else "Video"
            val dur = if (item.durationMs > 0) " · ${formatDuration(item.durationMs)}" else ""
            Text(
                "${item.artist.ifEmpty { item.subtitle }} · $badge$dur",
                color = MousaTextDim, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodySmall,
            )
        }
        when {
            item.trackId != null -> IconButton(onClick = { store.playTrack(item.trackId) }) { Icon(Icons.Filled.PlayArrow, "Play", tint = MousaAccent) }
            d.downloadBlocked != null -> IconButton(onClick = {}, enabled = false) { Icon(Icons.Filled.Download, "Download (unavailable)") }
            else -> {
                IconButton(onClick = { store.downloadOnly(item) }) { Icon(Icons.Filled.Download, "Download", tint = MousaText) }
                IconButton(onClick = { store.downloadAndPlay(item) }) { Icon(Icons.Filled.PlayArrow, "Download and play", tint = MousaAccent) }
            }
        }
    }
}

private fun Modifier.heightRowMin(): Modifier = this.then(Modifier.height(Dims.rowHeight))
