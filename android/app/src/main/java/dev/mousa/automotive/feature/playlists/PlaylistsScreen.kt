package dev.mousa.automotive.feature.playlists

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.QueueMusic
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.LibraryMusic
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Palette
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.mousa.automotive.data.Playlist
import dev.mousa.automotive.state.AppData
import dev.mousa.automotive.state.LibraryEvents
import dev.mousa.automotive.ui.CoverArt
import dev.mousa.automotive.feature.friends.byOwner
import dev.mousa.automotive.state.FriendsData
import androidx.compose.material.icons.filled.Group
import dev.mousa.automotive.state.GiftsData
import androidx.compose.material.icons.filled.Favorite
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaAccentBright
import dev.mousa.automotive.ui.MousaOnAccent
import dev.mousa.automotive.ui.MousaSurface
import dev.mousa.automotive.ui.MousaSurfaceHigh
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.ToastKind
import dev.mousa.automotive.ui.Toasts
import dev.mousa.automotive.ui.formatDuration
import dev.mousa.automotive.ui.menu.Menus
import dev.mousa.automotive.ui.nav.LocalContainer
import dev.mousa.automotive.ui.nav.LocalNavigator
import dev.mousa.automotive.ui.nav.Route
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** "N track(s) · duration", as a playlist card says it. */
internal fun playlistSubtitle(p: Playlist): String =
    "${p.trackCount} track${if (p.trackCount == 1) "" else "s"}" +
        if (p.totalDurationMs > 0) " · ${formatDuration(p.totalDurationMs)}" else ""

/** The playlist's first letter on a tile, as the web's fallback cover. */
@Composable
internal fun LetterCover(name: String, size: Dp) {
    Box(
        Modifier.size(size).clip(RoundedCornerShape(10.dp)).background(MousaSurfaceHigh),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            name.take(1).uppercase(),
            style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold),
            color = MousaTextDim,
        )
    }
}

/** Your Library: the way in to the songs, Import, Downloads and Theme, then the playlists. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun PlaylistsScreen() {
    val container = LocalContainer.current
    val nav = LocalNavigator.current
    val scope = rememberCoroutineScope()
    val playlists by AppData.playlists.collectAsStateWithLifecycle()
    var total by remember { mutableIntStateOf(0) }
    var importing by remember { mutableIntStateOf(0) }
    var downloading by remember { mutableIntStateOf(0) }
    var creating by remember { mutableStateOf(false) }

    // the library changed: the songs total (the playlists' counts reload through AppContainer)
    LaunchedEffect(Unit) {
        LibraryEvents.changed.collect {
            runCatching { container.api.tracks(limit = 1).total }.onSuccess { total = it }
        }
    }

    // the lists and the busy counts, refreshed while the page is open (faster while work runs)
    LaunchedEffect(Unit) {
        while (true) {
            AppData.refreshPlaylists(container)
            runCatching { container.api.tracks(limit = 1).total }.onSuccess { total = it }
            runCatching { container.api.importJobs().jobs }.onSuccess { jobs ->
                importing = jobs.count { it.status == "running" || it.status == "waiting" || it.pendingDownloads > 0 }
            }
            runCatching { container.api.downloads().active }.onSuccess { downloading = it }
            delay(if (importing > 0 || downloading > 0) 3000 else 10000)
        }
    }

    LazyColumn(
        modifier = Modifier.fillMaxWidth(),
        contentPadding = PaddingValues(horizontal = Dims.gutter, vertical = 8.dp),
    ) {
        item {
            Column {
                ShortcutRow(Icons.Filled.LibraryMusic, "All songs", "$total track${if (total == 1) "" else "s"}") {
                    nav.open(Route.Library)
                }
                ShortcutRow(
                    Icons.Filled.Add,
                    "Import from Spotify",
                    if (importing > 0) "$importing import${if (importing == 1) "" else "s"} running" else "Playlists, albums, Liked Songs",
                    badge = importing,
                ) { nav.open(Route.Import) }
                ShortcutRow(
                    Icons.Filled.Download,
                    "Downloads",
                    if (downloading > 0) "$downloading in progress" else "From YouTube Music",
                    badge = downloading,
                ) { nav.open(Route.Downloads) }
                // ---- friends & sharing ----
                val waiting = FriendsData.overview.collectAsStateWithLifecycle().value?.incoming?.size ?: 0
                ShortcutRow(
                    Icons.Filled.Group,
                    "Friends",
                    if (waiting > 0) "$waiting request${if (waiting == 1) "" else "s"} waiting" else "Share playlists with people here",
                    badge = waiting,
                ) { nav.open(Route.Friends) }
                // ---- song gifts ----
                val unopened = GiftsData.overview.collectAsStateWithLifecycle().value?.unopened ?: 0
                ShortcutRow(
                    Icons.Filled.Favorite,
                    "Messages",
                    if (unopened > 0) "$unopened new song${if (unopened == 1) "" else "s"} for you" else "Songs you and your friends sent",
                    badge = unopened,
                ) { nav.open(Route.Messages) }
                ShortcutRow(Icons.Filled.Palette, "Theme", "Colours and background") { nav.open(Route.Theme) }
            }
        }
        item {
            Row(
                Modifier.fillMaxWidth().padding(top = 18.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text("Playlists", style = MaterialTheme.typography.titleMedium, color = MousaText)
                    Text(
                        "${playlists.size} playlist${if (playlists.size == 1) "" else "s"}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MousaTextDim,
                    )
                }
                IconButton(onClick = { creating = true }) {
                    Icon(Icons.Filled.Add, contentDescription = "New playlist", tint = MousaAccentBright)
                }
            }
        }
        if (playlists.isEmpty()) {
            item {
                Column(
                    Modifier.fillMaxWidth().padding(vertical = 28.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Text("No playlists yet", style = MaterialTheme.typography.titleMedium, color = MousaText)
                    Text(
                        "Create one, then add songs from your library or search results.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MousaTextDim,
                        modifier = Modifier.padding(top = 6.dp, bottom = 12.dp),
                    )
                    Button(
                        onClick = { creating = true },
                        colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                    ) {
                        Icon(Icons.Filled.Add, contentDescription = null)
                        Text("New playlist", modifier = Modifier.padding(start = 6.dp))
                    }
                }
            }
        }
        items(playlists, key = { it.id }) { p ->
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(vertical = 3.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(MousaSurface)
                    .combinedClickable(
                        onClick = { nav.open(Route.Playlist(p.id)) },
                        onLongClick = { Menus.playlist(p) },
                    )
                    .padding(horizontal = 10.dp, vertical = 6.dp)
                    .heightIn(min = Dims.rowHeight - 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                // ---- discover playlists / covers ---- its picture, else a generated cover
                CoverArt(p.coverUrl, p.name, Dims.artSmall)
                Column(Modifier.weight(1f).padding(start = 12.dp)) {
                    Text(
                        p.name,
                        style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.SemiBold),
                        color = MousaText,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        playlistSubtitle(p) + (p.byOwner()?.let { " · $it" } ?: ""), // ---- friends & sharing ----
                        style = MaterialTheme.typography.bodyMedium,
                        color = MousaTextDim,
                        maxLines = 1,
                    )
                }
                IconButton(onClick = { Menus.playlist(p) }) {
                    Icon(Icons.Filled.MoreVert, contentDescription = "More options for ${p.name}", tint = MousaTextDim)
                }
            }
        }
        item { Spacer(Modifier.height(16.dp)) }
    }

    if (creating) {
        NewPlaylistDialog(
            onDismiss = { creating = false },
            onCreate = { name ->
                creating = false
                scope.launch {
                    runCatching { container.api.createPlaylist(name) }
                        .onSuccess {
                            AppData.refreshPlaylists(container)
                            nav.open(Route.Playlist(it.id))
                        }
                        .onFailure { Toasts.show("Couldn't create the playlist: ${it.message}", ToastKind.Error) }
                }
            },
        )
    }
}

@Composable
private fun ShortcutRow(icon: ImageVector, title: String, sub: String, badge: Int = 0, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 3.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(MousaSurface)
            .combinedClickableSimple(onClick)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier.size(Dims.artSmall).clip(RoundedCornerShape(10.dp)).background(MousaSurfaceHigh),
            contentAlignment = Alignment.Center,
        ) { Icon(icon, contentDescription = null, tint = MousaAccentBright) }
        Column(Modifier.weight(1f).padding(start = 12.dp)) {
            Text(title, style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.SemiBold), color = MousaText)
            Text(sub, style = MaterialTheme.typography.bodyMedium, color = MousaTextDim, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (badge > 0) {
            // the busy dot: something is running behind this row
            Box(
                Modifier.padding(end = 6.dp).size(22.dp).clip(CircleShape).background(MousaAccent),
                contentAlignment = Alignment.Center,
            ) { Text("$badge", style = MaterialTheme.typography.labelSmall, color = MousaOnAccent) }
        }
        Icon(Icons.Filled.ChevronRight, contentDescription = null, tint = MousaTextDim)
    }
}

@OptIn(ExperimentalFoundationApi::class)
private fun Modifier.combinedClickableSimple(onClick: () -> Unit): Modifier = combinedClickable(onClick = onClick)

@Composable
private fun NewPlaylistDialog(onDismiss: () -> Unit, onCreate: (String) -> Unit) {
    var name by remember { mutableStateOf("") }
    val submit = { if (name.isNotBlank()) onCreate(name.trim()) }
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = MousaSurface,
        title = { Text("New playlist", color = MousaText) },
        text = {
            OutlinedTextField(
                value = name,
                onValueChange = { name = it },
                singleLine = true,
                label = { Text("Name") },
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { submit() }),
            )
        },
        confirmButton = { TextButton(onClick = { submit() }, enabled = name.isNotBlank()) { Text("Create") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}
