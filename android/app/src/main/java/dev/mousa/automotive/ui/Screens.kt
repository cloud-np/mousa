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
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.PlaylistAdd
import androidx.compose.material.icons.automirrored.filled.PlaylistPlay
import androidx.compose.material.icons.automirrored.filled.QueueMusic
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.GraphicEq
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.LibraryMusic
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Shuffle
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import dev.mousa.automotive.data.Playlist
import dev.mousa.automotive.data.SearchResult
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.playback.Connection
import dev.mousa.automotive.vm.MousaViewModel
import dev.mousa.automotive.vm.Screen
import dev.mousa.automotive.vm.UiState

@Composable
fun NavRail(ui: UiState, onSelect: (Screen) -> Unit) {
    val current = ui.screen
    Column(
        modifier = Modifier
            .width(Dims.navWidth)
            .fillMaxHeight()
            .background(MousaSurface)
            .verticalScroll(rememberScrollState())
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
        NavItem("Now playing", Icons.Filled.GraphicEq, current == Screen.NowPlaying) { onSelect(Screen.NowPlaying) }
        NavItem(
            "Playlists",
            Icons.AutoMirrored.Filled.PlaylistPlay,
            current == Screen.Playlists || current == Screen.Playlist,
        ) { onSelect(Screen.Playlists) }
        NavItem("Queue", Icons.AutoMirrored.Filled.QueueMusic, current == Screen.Queue) { onSelect(Screen.Queue) }
        NavItem("Songs", Icons.Filled.LibraryMusic, current == Screen.Library) { onSelect(Screen.Library) }
        NavItem("Search", Icons.Filled.Search, current == Screen.Search) { onSelect(Screen.Search) }
        NavItem("Settings", Icons.Filled.Settings, current == Screen.Settings) { onSelect(Screen.Settings) }
    }
}

@Composable
private fun NavItem(label: String, icon: ImageVector, selected: Boolean, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(if (selected) MousaSurfaceHigh else MousaSurface)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            icon,
            contentDescription = null,
            tint = if (selected) MousaAccentBright else MousaTextDim,
            modifier = Modifier.size(26.dp),
        )
        Text(
            label,
            style = MaterialTheme.typography.bodyLarge.copy(
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            ),
            color = if (selected) MousaText else MousaTextDim,
            maxLines = 1,
            modifier = Modifier.padding(start = 14.dp),
        )
    }
}

/** Play and shuffle buttons for a list header. */
@Composable
private fun PlayShuffleButtons(enabled: Boolean, onPlay: () -> Unit, onShuffle: () -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        FilledTonalButton(onClick = onShuffle, enabled = enabled, modifier = Modifier.padding(start = 12.dp)) {
            Icon(Icons.Filled.Shuffle, contentDescription = null, modifier = Modifier.size(22.dp))
            Text("Shuffle", modifier = Modifier.padding(start = 8.dp))
        }
        Button(
            onClick = onPlay,
            enabled = enabled,
            modifier = Modifier.padding(start = 12.dp),
            colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
        ) {
            Icon(Icons.Filled.PlayArrow, contentDescription = null, modifier = Modifier.size(22.dp))
            Text("Play", modifier = Modifier.padding(start = 8.dp))
        }
    }
}

/** "Play next" and "Add to queue" on a song row. */
@Composable
private fun SongActions(track: Track, vm: MousaViewModel) {
    RowAction(Icons.AutoMirrored.Filled.QueueMusic, "Play next") { vm.playNext(track) }
    RowAction(Icons.AutoMirrored.Filled.PlaylistAdd, "Add to queue") { vm.addToQueue(track) }
}

// ---------------------------------------------------------------- home

@Composable
fun HomeScreen(ui: UiState, vm: MousaViewModel) {
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(Dims.gutter),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        item {
            Row(
                modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text("Good to go", style = MaterialTheme.typography.displaySmall)
                    Text(
                        "${ui.tracks.size} songs · ${ui.playlists.size} playlists",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MousaTextDim,
                    )
                }
                PlayShuffleButtons(
                    enabled = ui.tracks.isNotEmpty(),
                    onPlay = { vm.playList(ui.tracks, "library") },
                    onShuffle = { vm.shuffleList(ui.tracks, "library") },
                )
            }
        }

        if (ui.playlists.isNotEmpty()) {
            item { SectionHeader("Playlists") }
            item {
                LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    items(ui.playlists, key = { it.id }) { playlist -> PlaylistTile(playlist, vm) }
                }
            }
        }

        if (ui.recent.isNotEmpty()) {
            item { SectionHeader("Recently played") }
            itemsIndexed(ui.recent.take(10), key = { _, track -> "r${track.id}" }) { index, track ->
                TrackRowFor(
                    track = track,
                    coverUrl = vm.coverUrl(track),
                    isCurrent = ui.player?.track?.id == track.id,
                    onClick = { vm.playList(ui.recent, null, index) },
                ) { SongActions(track, vm) }
            }
        }

        item { SectionHeader("Recently added") }
        if (ui.tracks.isEmpty()) {
            item {
                Text(
                    if (ui.connected) "Nothing in your library yet. Search YouTube Music or download from the web app." else "Waiting for the server…",
                    style = MaterialTheme.typography.bodyLarge,
                    color = MousaTextDim,
                    modifier = Modifier.padding(vertical = 24.dp),
                )
            }
        }
        itemsIndexed(ui.tracks.take(20), key = { _, track -> "a${track.id}" }) { index, track ->
            TrackRowFor(
                track = track,
                coverUrl = vm.coverUrl(track),
                isCurrent = ui.player?.track?.id == track.id,
                onClick = { vm.playList(ui.tracks, "library", index) },
            ) { SongActions(track, vm) }
        }
    }
}

@Composable
private fun PlaylistTile(playlist: Playlist, vm: MousaViewModel) {
    Column(
        modifier = Modifier
            .width(180.dp)
            .clip(RoundedCornerShape(14.dp))
            .clickable { vm.openPlaylist(playlist.id) }
            .padding(6.dp),
    ) {
        Box {
            Artwork(vm.coverUrl(playlist.coverUrl), 168.dp, corner = 12.dp)
            IconButton(
                onClick = { vm.playPlaylist(playlist.id) },
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .padding(8.dp)
                    .size(52.dp)
                    .clip(RoundedCornerShape(999.dp))
                    .background(MousaAccent),
            ) {
                Icon(Icons.Filled.PlayArrow, contentDescription = "Play ${playlist.name}", tint = MousaOnAccent, modifier = Modifier.size(30.dp))
            }
        }
        Text(
            playlist.name,
            style = MaterialTheme.typography.titleMedium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(top = 8.dp),
        )
        Text("${playlist.trackCount} songs", style = MaterialTheme.typography.bodySmall, color = MousaTextDim)
    }
}

// ---------------------------------------------------------------- search

@Composable
fun SearchScreen(ui: UiState, vm: MousaViewModel) {
    Column(Modifier.fillMaxSize().padding(Dims.gutter)) {
        Text("Search", style = MaterialTheme.typography.displaySmall)
        OutlinedTextField(
            value = ui.searchQuery,
            onValueChange = { vm.onSearchQueryChange(it) },
            placeholder = { Text("Songs, artists…") },
            singleLine = true,
            leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
            trailingIcon = { if (ui.searching) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp) },
            modifier = Modifier.fillMaxWidth().padding(vertical = 16.dp),
        )
        if (ui.searchQuery.isBlank()) {
            EmptyState("Find something to play", "Your own songs come first; anything else can be downloaded from YouTube Music.")
            return
        }
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (ui.librarySearch.isNotEmpty()) {
                item { SectionHeader("In your library") }
                itemsIndexed(ui.librarySearch, key = { _, track -> "l${track.id}" }) { index, track ->
                    TrackRowFor(
                        track = track,
                        coverUrl = vm.coverUrl(track),
                        isCurrent = ui.player?.track?.id == track.id,
                        onClick = { vm.playList(ui.librarySearch, "search", index) },
                    ) { SongActions(track, vm) }
                }
            }
            if (ui.searchResults.isNotEmpty()) {
                item { SectionHeader("YouTube Music") }
                items(ui.searchResults, key = { "y${it.videoId}" }) { result -> SearchResultRow(result, vm) }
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
            if (result.kind == "song") "Song" else "Video",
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
                Icon(Icons.Filled.PlayArrow, contentDescription = null, modifier = Modifier.size(22.dp))
                Text("Play", modifier = Modifier.padding(start = 6.dp))
            }
        } else {
            TextButton(onClick = { vm.download(result) }) {
                Icon(Icons.Filled.Download, contentDescription = null, modifier = Modifier.size(22.dp))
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
            Row(Modifier.fillMaxWidth().padding(bottom = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("Songs", style = MaterialTheme.typography.displaySmall)
                    Text("${ui.tracks.size} songs, newest first", style = MaterialTheme.typography.bodyMedium, color = MousaTextDim)
                }
                FilledTonalButton(onClick = { vm.scan() }, enabled = !ui.busy) {
                    Icon(Icons.Filled.Refresh, contentDescription = null, modifier = Modifier.size(20.dp))
                    Text("Rescan", modifier = Modifier.padding(start = 8.dp))
                }
                PlayShuffleButtons(
                    enabled = ui.tracks.isNotEmpty(),
                    onPlay = { vm.playList(ui.tracks, "library") },
                    onShuffle = { vm.shuffleList(ui.tracks, "library") },
                )
            }
        }
        itemsIndexed(ui.tracks, key = { _, track -> track.id }) { index, track ->
            TrackRowFor(
                track = track,
                coverUrl = vm.coverUrl(track),
                isCurrent = ui.player?.track?.id == track.id,
                onClick = { vm.playList(ui.tracks, "library", index) },
                leading = "${index + 1}",
            ) { SongActions(track, vm) }
        }
    }
}

// ---------------------------------------------------------------- playlists

@Composable
fun PlaylistsScreen(ui: UiState, vm: MousaViewModel) {
    var newName by remember { mutableStateOf("") }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(Dims.gutter),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        item { Text("Playlists", style = MaterialTheme.typography.displaySmall) }
        if (ui.playlists.isEmpty()) {
            item { EmptyState("No playlists yet", "Create one below, or import a Spotify playlist from the web app.") }
        }
        items(ui.playlists, key = { it.id }) { playlist ->
            TrackRow(
                title = playlist.name,
                subtitle = "${playlist.trackCount} songs · ${formatDuration(playlist.totalDurationMs)}" +
                    if (playlist.source == "spotify") " · from Spotify" else "",
                coverUrl = vm.coverUrl(playlist.coverUrl),
                isCurrent = ui.player?.context == "playlist:${playlist.id}",
                onClick = { vm.openPlaylist(playlist.id) },
            ) {
                RowAction(Icons.Filled.Shuffle, "Shuffle ${playlist.name}") { vm.playPlaylist(playlist.id, shuffle = true) }
                RowAction(Icons.Filled.PlayArrow, "Play ${playlist.name}", tint = MousaAccentBright) { vm.playPlaylist(playlist.id) }
            }
        }
        item {
            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 20.dp),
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
        }
    }
}

@Composable
fun PlaylistScreen(ui: UiState, vm: MousaViewModel) {
    val detail = ui.selectedPlaylist ?: run {
        EmptyState("No playlist selected", "Open the Playlists tab.")
        return
    }
    val context = "playlist:${detail.playlist.id}"
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(Dims.gutter),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        item {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(bottom = 14.dp)) {
                IconButton(onClick = { vm.back() }, modifier = Modifier.size(56.dp)) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                }
                Artwork(vm.coverUrl(detail.playlist.coverUrl), Dims.artMedium, Modifier.padding(start = 6.dp))
                Column(Modifier.weight(1f).padding(start = 14.dp)) {
                    Text(detail.playlist.name, style = MaterialTheme.typography.displaySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        "${detail.playlist.trackCount} songs · ${formatDuration(detail.playlist.totalDurationMs)}",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MousaTextDim,
                    )
                }
                IconButton(onClick = { vm.deletePlaylist(detail.playlist.id) }, modifier = Modifier.size(56.dp)) {
                    Icon(Icons.Filled.Delete, contentDescription = "Delete playlist", tint = MousaDanger)
                }
                PlayShuffleButtons(
                    enabled = detail.tracks.isNotEmpty(),
                    onPlay = { vm.playList(detail.tracks, context) },
                    onShuffle = { vm.shuffleList(detail.tracks, context) },
                )
            }
        }
        if (detail.tracks.isEmpty() && detail.playlist.trackCount > 0) {
            item { Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() } }
        }
        itemsIndexed(detail.tracks, key = { index, track -> "$index:${track.id}" }) { index, track ->
            TrackRowFor(
                track = track,
                coverUrl = vm.coverUrl(track),
                isCurrent = ui.player?.track?.id == track.id && ui.player.context == context,
                // the playlist from this song on — not the song on its own
                onClick = { vm.playList(detail.tracks, context, index) },
                leading = "${index + 1}",
            ) { SongActions(track, vm) }
        }
    }
}

// ---------------------------------------------------------------- queue

@Composable
fun QueueScreen(ui: UiState, vm: MousaViewModel) {
    val player = ui.player
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(Dims.gutter),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        item {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("Queue", style = MaterialTheme.typography.displaySmall)
                    player?.context?.let {
                        Text(describeContext(it, ui), style = MaterialTheme.typography.bodyMedium, color = MousaTextDim)
                    }
                }
                PlayingElsewhere(ui, vm)
            }
        }
        if (player == null || player.queue.isEmpty()) {
            item { EmptyState("Nothing queued", "Play a playlist or a song to fill the queue.") }
            return@LazyColumn
        }
        val sections = player.sections()
        sections.current?.let { current ->
            item { SectionHeader("Now playing") }
            item(key = "now") { QueueRow(current, vm, ui) }
        }
        if (sections.queued.isNotEmpty()) {
            item { SectionHeader("Next in queue") }
            items(sections.queued, key = { "q${it.index}" }) { item -> QueueRow(item, vm, ui) }
        }
        item { SectionHeader("Next up") }
        if (sections.upNext.isEmpty()) {
            item {
                Text(
                    if (player.autoplay) "More songs are added when the last one starts." else "Nothing after this song.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MousaTextDim,
                )
            }
        }
        itemsIndexed(sections.upNext.take(QUEUE_LIMIT), key = { _, item -> "u${item.index}" }) { i, item ->
            QueueRow(item, vm, ui, leading = "${i + 1}")
        }
        if (sections.upNext.size > QUEUE_LIMIT) {
            item {
                Text(
                    "and ${sections.upNext.size - QUEUE_LIMIT} more",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MousaTextDim,
                    modifier = Modifier.padding(12.dp),
                )
            }
        }
    }
}

private const val QUEUE_LIMIT = 300

// ---------------------------------------------------------------- settings

@Composable
fun SettingsScreen(ui: UiState, vm: MousaViewModel) {
    var serverUrl by remember(ui.serverUrl) { mutableStateOf(ui.serverUrl) }
    var token by remember(ui.token) { mutableStateOf(ui.token) }
    var deviceName by remember(ui.deviceName) { mutableStateOf(ui.deviceName) }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(Dims.gutter),
    ) {
        Text("Settings", style = MaterialTheme.typography.displaySmall)

        Text(
            "The car talks to your mousa server. Use its address (for example https://music.example.com) and a device " +
                "token from the web app's account panel → Car access.",
            style = MaterialTheme.typography.bodyMedium,
            color = MousaTextDim,
            modifier = Modifier.padding(vertical = 12.dp),
        )

        OutlinedTextField(
            value = serverUrl,
            onValueChange = { serverUrl = it },
            label = { Text("Server address") },
            placeholder = { Text("https://music.example.com") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth().padding(bottom = 12.dp),
        )
        OutlinedTextField(
            value = token,
            onValueChange = { token = it },
            label = { Text("Device token") },
            singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            modifier = Modifier.fillMaxWidth().padding(bottom = 12.dp),
        )
        OutlinedTextField(
            value = deviceName,
            onValueChange = { deviceName = it },
            label = { Text("This car's name (shown in the web app's device list)") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth().padding(bottom = 12.dp),
        )
        Row {
            Button(
                onClick = { vm.saveSettings(serverUrl, token, deviceName) },
                colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
            ) {
                Text("Save & reconnect")
            }
            FilledTonalButton(onClick = { vm.scan() }, modifier = Modifier.padding(start = 12.dp)) {
                Icon(Icons.Filled.Refresh, contentDescription = null, modifier = Modifier.size(20.dp))
                Text("Rescan library", modifier = Modifier.padding(start = 8.dp))
            }
        }

        SectionHeader("Playback")
        val player = ui.player
        InfoLine(
            "Plays on",
            when {
                player?.activeDevice == null -> "no device yet — press play"
                ui.playsHere -> "this car"
                else -> player.activeDevice.name
            },
        )
        val others = player?.devices?.filter { it.id != ui.deviceId }.orEmpty()
        others.forEach { device ->
            Row(Modifier.fillMaxWidth().padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(device.name, style = MaterialTheme.typography.bodyMedium, color = MousaText, modifier = Modifier.width(190.dp))
                TextButton(onClick = { vm.playOn(device.id) }, enabled = player?.track != null && player.activeDevice?.id != device.id) {
                    Text("Play there")
                }
            }
        }
        if (!ui.playsHere && player?.track != null) {
            TextButton(onClick = { vm.playHere() }) { Text("Play in this car") }
        }

        SectionHeader("Server")
        val health = ui.health
        InfoLine(
            "Status",
            when (val connection = ui.connection) {
                Connection.Online -> "connected"
                Connection.Connecting -> "connecting…"
                is Connection.Offline -> "not reachable (${connection.reason})"
                is Connection.Unauthorized -> "token refused"
            },
        )
        InfoLine("Version", health?.version?.ifBlank { null } ?: "—")
        InfoLine("Songs", ui.tracks.size.toString())
        InfoLine("yt-dlp", if (health?.ytdlp == true || health?.ytdlpAvailable == true) "available" else "missing — downloads disabled")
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
            Screen.NowPlaying -> NowPlayingScreen(ui, vm)
            Screen.Search -> SearchScreen(ui, vm)
            Screen.Library -> LibraryScreen(ui, vm)
            Screen.Playlists -> PlaylistsScreen(ui, vm)
            Screen.Playlist -> PlaylistScreen(ui, vm)
            Screen.Queue -> QueueScreen(ui, vm)
            Screen.Settings -> SettingsScreen(ui, vm)
        }
    }
}
