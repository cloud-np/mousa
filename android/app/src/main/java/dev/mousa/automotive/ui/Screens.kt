package dev.mousa.automotive.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.QueueMusic
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.LibraryMusic
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.mousa.automotive.data.SearchResult
import dev.mousa.automotive.vm.MousaViewModel
import dev.mousa.automotive.vm.Screen
import dev.mousa.automotive.vm.UiState

@Composable
fun NavRail(current: Screen, onSelect: (Screen) -> Unit) {
    Column(
        modifier = Modifier
            .width(Dims.navWidth)
            .fillMaxHeight()
            .background(MousaSurface)
            .padding(vertical = 22.dp, horizontal = 12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            "mousa",
            style = MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.Bold),
            color = MousaText,
            modifier = Modifier.padding(start = 12.dp, bottom = 18.dp),
        )
        NavItem("Home", Icons.Filled.Home, current == Screen.Home) { onSelect(Screen.Home) }
        NavItem("Search", Icons.Filled.Search, current == Screen.Search) { onSelect(Screen.Search) }
        NavItem("Library", Icons.Filled.LibraryMusic, current == Screen.Library) { onSelect(Screen.Library) }
        NavItem(
            "Playlists",
            Icons.AutoMirrored.Filled.QueueMusic,
            current == Screen.Playlists || current == Screen.Playlist,
        ) { onSelect(Screen.Playlists) }
        NavItem("Queue", Icons.AutoMirrored.Filled.QueueMusic, current == Screen.Queue) { onSelect(Screen.Queue) }
        NavItem("Settings", Icons.Filled.Settings, current == Screen.Settings) { onSelect(Screen.Settings) }
    }
}

@Composable
private fun NavItem(label: String, icon: ImageVector, selected: Boolean, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(androidx.compose.foundation.shape.RoundedCornerShape(12.dp))
            .background(if (selected) MousaSurfaceHigh else MousaSurface)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            icon,
            contentDescription = null,
            tint = if (selected) MousaAccentBright else MousaTextDim,
            modifier = Modifier.size(24.dp),
        )
        Text(
            label,
            style = MaterialTheme.typography.bodyLarge.copy(
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            ),
            color = if (selected) MousaText else MousaTextDim,
            modifier = Modifier.padding(start = 14.dp),
        )
    }
}

// ---------------------------------------------------------------- home

@Composable
fun HomeScreen(ui: UiState, vm: MousaViewModel) {
    val recent = ui.tracks.take(30)
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(Dims.gutter),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        item {
            Row(
                modifier = Modifier.fillMaxWidth().padding(bottom = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text("Your library", style = MaterialTheme.typography.displaySmall)
                    Text(
                        "${ui.tracks.size} tracks${ui.health?.ytdlpAvailable?.let { if (it) "" else " · yt-dlp missing on the server" } ?: ""}",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MousaTextDim,
                    )
                }
                FilledTonalButton(onClick = { vm.scan() }, enabled = !ui.busy) {
                    Icon(Icons.Filled.Refresh, contentDescription = null, modifier = Modifier.size(20.dp))
                    Text("Rescan", modifier = Modifier.padding(start = 8.dp))
                }
                Button(
                    onClick = { vm.playTracks(ui.tracks, "library") },
                    enabled = ui.tracks.isNotEmpty(),
                    modifier = Modifier.padding(start = 12.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                ) {
                    Icon(Icons.Filled.PlayArrow, contentDescription = null, modifier = Modifier.size(20.dp))
                    Text("Play all", modifier = Modifier.padding(start = 8.dp))
                }
            }
        }

        if (recent.isEmpty()) {
            item {
                Text(
                    "Nothing in your library yet. Search YouTube Music or rescan the folder.",
                    style = MaterialTheme.typography.bodyLarge,
                    color = MousaTextDim,
                    modifier = Modifier.padding(vertical = 40.dp),
                )
            }
        }

        itemsIndexed(recent, key = { _, track -> track.id }) { index, track ->
            TrackRowFor(
                track = track,
                coverUrl = vm.coverUrl(track),
                isCurrent = ui.player?.track?.id == track.id,
                onClick = { vm.playTrack(track.id) },
                leading = "${index + 1}",
            ) {
                IconButton(onClick = { vm.queueAdd(track.id) }) {
                    Icon(Icons.AutoMirrored.Filled.QueueMusic, contentDescription = "Play next", tint = MousaTextDim, modifier = Modifier.size(22.dp))
                }
                Text(
                    formatDuration(track.durationMs),
                    style = MaterialTheme.typography.bodySmall,
                    color = MousaTextDim,
                )
            }
        }
    }
}

// ---------------------------------------------------------------- search

@Composable
fun SearchScreen(ui: UiState, vm: MousaViewModel) {
    Column(Modifier.fillMaxSize().padding(Dims.gutter)) {
        Text("Search YouTube Music", style = MaterialTheme.typography.displaySmall)
        OutlinedTextField(
            value = ui.searchQuery,
            onValueChange = { vm.onSearchQueryChange(it) },
            placeholder = { Text("Songs, artists…") },
            singleLine = true,
            leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
            trailingIcon = { if (ui.searching) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp) },
            modifier = Modifier.fillMaxWidth().padding(vertical = 16.dp),
        )
        if (ui.searchResults.isEmpty() && ui.searchQuery.isBlank()) {
            EmptyState("Find something to play", "Type a song or artist, then download it into your library.")
            return
        }
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            itemsIndexed(ui.searchResults, key = { _, result -> result.videoId }) { _, result ->
                SearchResultRow(result, vm)
            }
        }
    }
}

@Composable
private fun SearchResultRow(result: SearchResult, vm: MousaViewModel) {
    TrackRow(
        title = result.title,
        subtitle = listOfNotNull(
            result.artist.takeIf { it.isNotBlank() },
            if (result.kind == "song") "YouTube Music" else "Video",
            formatDuration(result.durationMs),
        ).joinToString(" · "),
        coverUrl = result.thumbnailUrl,
        isCurrent = false,
        onClick = {
            if (result.downloaded && result.trackId != null) vm.playTrack(result.trackId) else vm.download(result)
        },
    ) {
        if (result.downloaded && result.trackId != null) {
            TextButton(onClick = { vm.playTrack(result.trackId) }) {
                Icon(Icons.Filled.PlayArrow, contentDescription = null, modifier = Modifier.size(20.dp))
                Text("Play", modifier = Modifier.padding(start = 6.dp))
            }
        } else {
            TextButton(onClick = { vm.download(result) }) {
                Icon(Icons.Filled.Download, contentDescription = null, modifier = Modifier.size(20.dp))
                Text("Download", modifier = Modifier.padding(start = 6.dp))
            }
        }
    }
}

// ---------------------------------------------------------------- library

@Composable
fun LibraryScreen(ui: UiState, vm: MousaViewModel) {
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(Dims.gutter),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        item {
            Text("Library", style = MaterialTheme.typography.displaySmall, modifier = Modifier.padding(bottom = 12.dp))
        }
        itemsIndexed(ui.tracks, key = { _, track -> track.id }) { index, track ->
            TrackRowFor(
                track = track,
                coverUrl = vm.coverUrl(track),
                isCurrent = ui.player?.track?.id == track.id,
                onClick = { vm.playTrack(track.id) },
                leading = "${index + 1}",
            ) {
                Text(
                    formatDuration(track.durationMs),
                    style = MaterialTheme.typography.bodySmall,
                    color = MousaTextDim,
                )
            }
        }
    }
}

// ---------------------------------------------------------------- playlists

@Composable
fun PlaylistsScreen(ui: UiState, vm: MousaViewModel) {
    var newName by remember { mutableStateOf("") }

    Column(Modifier.fillMaxSize().padding(Dims.gutter)) {
        Text("Playlists", style = MaterialTheme.typography.displaySmall)
        Row(
            modifier = Modifier.fillMaxWidth().padding(vertical = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            OutlinedTextField(
                value = newName,
                onValueChange = { newName = it },
                placeholder = { Text("New playlist name") },
                singleLine = true,
                modifier = Modifier.weight(1f),
            )
            Button(
                onClick = {
                    if (newName.isNotBlank()) {
                        vm.createPlaylist(newName.trim())
                        newName = ""
                    }
                },
                modifier = Modifier.padding(start = 12.dp),
                colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
            ) {
                Icon(Icons.Filled.Add, contentDescription = null, modifier = Modifier.size(20.dp))
                Text("Create", modifier = Modifier.padding(start = 6.dp))
            }
        }
        if (ui.playlists.isEmpty()) {
            EmptyState("No playlists yet", "Create one above, or import a Spotify playlist from the web app.")
            return
        }
        LazyColumn(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            itemsIndexed(ui.playlists, key = { _, playlist -> playlist.id }) { _, playlist ->
                TrackRow(
                    title = playlist.name,
                    subtitle = "${playlist.trackCount} tracks · ${formatDuration(playlist.totalDurationMs)}" +
                        if (playlist.source == "spotify") " · from Spotify" else "",
                    coverUrl = playlist.coverUrl,
                    onClick = { vm.openPlaylist(playlist.id) },
                ) {
                    IconButton(onClick = { vm.playPlaylist(playlist.id) }) {
                        Icon(Icons.Filled.PlayArrow, contentDescription = "Play", tint = MousaAccentBright)
                    }
                }
            }
        }
    }
}

@Composable
fun PlaylistScreen(ui: UiState, vm: MousaViewModel) {
    val detail = ui.selectedPlaylist ?: run {
        EmptyState("No playlist selected", "Open the Playlists tab.")
        return
    }
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(Dims.gutter),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        item {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(bottom = 14.dp)) {
                IconButton(onClick = { vm.setScreen(Screen.Playlists) }) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                }
                Column(Modifier.weight(1f).padding(start = 10.dp)) {
                    Text(detail.playlist.name, style = MaterialTheme.typography.displaySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        "${detail.tracks.size} tracks · ${formatDuration(detail.playlist.totalDurationMs)}",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MousaTextDim,
                    )
                }
                IconButton(onClick = { vm.deletePlaylist(detail.playlist.id) }) {
                    Icon(Icons.Filled.Delete, contentDescription = "Delete playlist", tint = MousaDanger)
                }
                Button(
                    onClick = { vm.playTracks(detail.tracks, "playlist:${detail.playlist.id}") },
                    enabled = detail.tracks.isNotEmpty(),
                    modifier = Modifier.padding(start = 10.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                ) {
                    Icon(Icons.Filled.PlayArrow, contentDescription = null, modifier = Modifier.size(20.dp))
                    Text("Play", modifier = Modifier.padding(start = 6.dp))
                }
            }
        }
        itemsIndexed(detail.tracks, key = { _, track -> track.id }) { index, track ->
            TrackRowFor(
                track = track,
                coverUrl = vm.coverUrl(track),
                isCurrent = ui.player?.track?.id == track.id,
                onClick = { vm.playTrack(track.id) },
                leading = "${index + 1}",
            ) {
                Text(formatDuration(track.durationMs), style = MaterialTheme.typography.bodySmall, color = MousaTextDim)
            }
        }
    }
}

// ---------------------------------------------------------------- queue

@Composable
fun QueueScreen(ui: UiState, vm: MousaViewModel) {
    val player = ui.player
    val queue = player?.queue ?: emptyList()
    val currentIndex = player?.queueIndex ?: -1

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(Dims.gutter),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        item {
            Text("Queue", style = MaterialTheme.typography.displaySmall, modifier = Modifier.padding(bottom = 12.dp))
        }
        if (queue.isEmpty()) {
            item { EmptyState("Nothing queued", "Play a track or a playlist to fill the queue.") }
        }
        itemsIndexed(queue, key = { _, item -> item.index }) { _, item ->
            TrackRowFor(
                track = item.track,
                coverUrl = vm.coverUrl(item.track),
                isCurrent = item.index == currentIndex,
                onClick = { vm.playTrack(item.track.id) },
                leading = if (item.index < currentIndex) "✓" else "${item.index - currentIndex + 1}",
            ) {
                Text(formatDuration(item.track.durationMs), style = MaterialTheme.typography.bodySmall, color = MousaTextDim)
            }
        }
    }
}

// ---------------------------------------------------------------- settings

@Composable
fun SettingsScreen(ui: UiState, vm: MousaViewModel) {
    var serverUrl by remember(ui.serverUrl) { mutableStateOf(ui.serverUrl) }
    var token by remember(ui.token) { mutableStateOf(ui.token) }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(Dims.gutter),
    ) {
        Text("Settings", style = MaterialTheme.typography.displaySmall)

        Text(
            "The car talks to a mousa server running on your computer. Point it at that machine's LAN address.",
            style = MaterialTheme.typography.bodyMedium,
            color = MousaTextDim,
            modifier = Modifier.padding(vertical = 12.dp),
        )

        OutlinedTextField(
            value = serverUrl,
            onValueChange = { serverUrl = it },
            label = { Text("Server address") },
            placeholder = { Text("http://192.168.1.10:8787") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth().padding(bottom = 12.dp),
        )
        OutlinedTextField(
            value = token,
            onValueChange = { token = it },
            label = { Text("Access token (optional)") },
            singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            modifier = Modifier.fillMaxWidth().padding(bottom = 12.dp),
        )
        Row {
            Button(
                onClick = { vm.saveSettings(serverUrl, token) },
                colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
            ) {
                Text("Save & reconnect")
            }
            FilledTonalButton(onClick = { vm.scan() }, modifier = Modifier.padding(start = 12.dp)) {
                Icon(Icons.Filled.Refresh, contentDescription = null, modifier = Modifier.size(20.dp))
                Text("Rescan library", modifier = Modifier.padding(start = 8.dp))
            }
        }

        SectionHeader("Server")
        val health = ui.health
        InfoLine("Status", if (ui.connected) "connected" else "not reachable")
        InfoLine("Version", health?.version ?: "—")
        InfoLine("Tracks on server", health?.dbTracks?.toString() ?: "—")
        InfoLine("Music folder", health?.musicDir ?: "—")
        InfoLine("yt-dlp", if (health?.ytdlpAvailable == true) "available" else "missing — downloads disabled")
        InfoLine(
            "Spotify API",
            if (health?.spotifyApi == true) "configured (full playlists)" else "public playlists only",
        )
    }
}

@Composable
private fun InfoLine(label: String, value: String) {
    Row(Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
        Text(label, style = MaterialTheme.typography.bodyMedium, color = MousaTextDim, modifier = Modifier.width(190.dp))
        Text(value, style = MaterialTheme.typography.bodyMedium, color = MousaText)
    }
}

@Composable
fun ScreenHost(ui: UiState, vm: MousaViewModel) {
    Box(Modifier.fillMaxSize()) {
        when (ui.screen) {
            Screen.Home -> HomeScreen(ui, vm)
            Screen.Search -> SearchScreen(ui, vm)
            Screen.Library -> LibraryScreen(ui, vm)
            Screen.Playlists -> PlaylistsScreen(ui, vm)
            Screen.Playlist -> PlaylistScreen(ui, vm)
            Screen.Queue -> QueueScreen(ui, vm)
            Screen.Settings -> SettingsScreen(ui, vm)
        }
    }
}
