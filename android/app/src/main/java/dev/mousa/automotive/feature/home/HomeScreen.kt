package dev.mousa.automotive.feature.home

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewmodel.compose.viewModel
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.offline.Offline
import dev.mousa.automotive.ui.Artwork
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaLine
import dev.mousa.automotive.ui.MousaOnAccent
import dev.mousa.automotive.ui.MousaSurface
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.SectionHeader
import dev.mousa.automotive.ui.TrackRowFor
import dev.mousa.automotive.ui.menu.Menus
import dev.mousa.automotive.ui.menu.TrackMenuContext
import dev.mousa.automotive.ui.nav.LocalContainer
import dev.mousa.automotive.ui.nav.LocalNavigator
import dev.mousa.automotive.ui.nav.Route
import java.util.Calendar

/** mobile.ts greeting(). */
private fun greeting(): String {
    val hour = Calendar.getInstance().get(Calendar.HOUR_OF_DAY)
    return when {
        hour < 5 -> "Good night"
        hour < 12 -> "Good morning"
        hour < 18 -> "Good afternoon"
        else -> "Good evening"
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
fun HomeScreen() {
    val container = LocalContainer.current
    val navigator = LocalNavigator.current
    val vm: HomeViewModel = viewModel(factory = object : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T = HomeViewModel(container) as T
    })
    val data by vm.data.collectAsState()
    val refreshing by vm.refreshing.collectAsState()
    val player by container.playerSync.state.collectAsState()
    val downloaded by Offline.downloaded.collectAsState()
    val currentId = player?.track?.id
    val gutter = Dims.gutter

    // the ViewModel outlives the page: reload on coming back, without a spinner over what is shown
    LaunchedEffect(Unit) { vm.refresh(silent = true) }

    PullToRefreshBox(isRefreshing = refreshing, onRefresh = { vm.refresh() }) {
        LazyColumn(
            modifier = Modifier.fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = gutter, vertical = 8.dp),
        ) {
            item {
                Column(Modifier.padding(bottom = 8.dp)) {
                    // the phone's top bar already greets
                    if (!Dims.phone) Text(greeting(), style = MaterialTheme.typography.displaySmall, color = MousaText)
                    Text(
                        "${data.total} ${if (data.total == 1) "track" else "tracks"} in your library",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MousaTextDim,
                    )
                    Row(Modifier.padding(top = 10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            onClick = { vm.play(data.tracks, null, "library") },
                            enabled = data.tracks.isNotEmpty(),
                            colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                        ) { Text("Play all") }
                        OutlinedButton(onClick = { vm.scan() }) { Text("Rescan folder", color = MousaText) }
                    }
                }
            }
            if (data.tracks.isEmpty()) {
                if (data.failed) item {
                    Column(Modifier.fillMaxWidth().padding(vertical = 32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Text("Couldn't load your library", style = MaterialTheme.typography.headlineSmall, color = MousaText)
                        Text(
                            "The server could not be reached.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MousaTextDim,
                            modifier = Modifier.padding(top = 8.dp, bottom = 16.dp),
                        )
                        Button(
                            onClick = { vm.refresh() },
                            colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                        ) { Text("Retry") }
                    }
                } else if (data.loaded) item {
                    Column(Modifier.fillMaxWidth().padding(vertical = 32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Text("Your library is empty", style = MaterialTheme.typography.headlineSmall, color = MousaText)
                        Text(
                            "Search YouTube Music and download something, or import a Spotify playlist.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MousaTextDim,
                            modifier = Modifier.padding(top = 8.dp, bottom = 16.dp),
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(
                                onClick = { navigator.open(Route.Search) },
                                colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                            ) { Text("Search YouTube Music") }
                            OutlinedButton(onClick = { navigator.open(Route.Import) }) { Text("Import from Spotify", color = MousaText) }
                        }
                    }
                }
            } else {
                item { SectionHeader("Recently added") }
                item { Shelf(data.tracks.take(24), container.api::coverUrl, downloaded, vm) }
                if (data.recent.isNotEmpty()) {
                    item { SectionHeader("Recently played") }
                    item { Shelf(data.recent.take(12), container.api::coverUrl, downloaded, vm) }
                }
                if (data.artists.size > 1) {
                    item { SectionHeader("Artists") }
                    item {
                        LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            items(data.artists.take(12)) { (name, count) ->
                                Row(
                                    Modifier
                                        .clip(RoundedCornerShape(50))
                                        .border(1.dp, MousaLine, RoundedCornerShape(50))
                                        .clickable { vm.playArtist(name) }
                                        .padding(horizontal = 14.dp, vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(name, color = MousaText, style = MaterialTheme.typography.bodyMedium, maxLines = 1)
                                    Text(" $count", color = MousaTextDim, style = MaterialTheme.typography.bodySmall)
                                }
                            }
                        }
                    }
                }
                item { SectionHeader("All songs") }
                itemsIndexed(data.tracks.take(40), key = { _, t -> t.id }) { index, track ->
                    Column(Modifier.padding(bottom = 6.dp)) {
                        TrackRowFor(
                            track = track,
                            coverUrl = container.api.coverUrl(track),
                            isCurrent = track.id == currentId,
                            onClick = { vm.play(data.tracks, track.id, "library") },
                            onLongClick = { Menus.track(track, TrackMenuContext(source = "library")) },
                            leading = "${index + 1}",
                            trailing = {
                                IconButton(onClick = { Menus.track(track, TrackMenuContext(source = "library")) }) {
                                    Icon(Icons.Filled.MoreVert, "More options for ${track.title}", tint = MousaTextDim)
                                }
                            },
                        )
                    }
                }
                if (data.total > 40 || data.tracks.size > 40) {
                    item {
                        OutlinedButton(
                            onClick = { navigator.open(Route.Library) },
                            modifier = Modifier.padding(top = 8.dp, bottom = 16.dp),
                        ) { Text("Show all ${data.total} tracks", color = MousaText) }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun Shelf(
    tracks: List<Track>,
    cover: (Track) -> String?,
    downloaded: Set<Long>,
    vm: HomeViewModel,
) {
    LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        items(tracks, key = { it.id }) { track ->
            Column(
                Modifier
                    .width(120.dp)
                    .alpha(if (track.missing) 0.5f else 1f)
                    .combinedClickable(
                        onClick = { vm.play(listOf(track), track.id, null) },
                        onLongClick = { Menus.track(track, TrackMenuContext(source = "library")) },
                    ),
            ) {
                Artwork(cover(track), 120.dp)
                Text(
                    track.title,
                    color = MousaText,
                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = 6.dp),
                )
                Text(
                    track.artist.ifBlank { "Unknown" } + if (track.id in downloaded) " ✓" else "",
                    color = MousaTextDim,
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}
