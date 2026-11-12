package dev.mousa.automotive.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.QueueMusic
import androidx.compose.material.icons.filled.LibraryMusic
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.SkipNext
import androidx.compose.material.icons.filled.SkipPrevious
import androidx.compose.material.icons.filled.Speaker
import androidx.compose.material.icons.outlined.PlaylistPlay
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.mousa.automotive.vm.MousaViewModel
import dev.mousa.automotive.vm.Screen
import dev.mousa.automotive.vm.UiState

/**
 * The app on a phone: the screen, a mini player, and tabs along the bottom. The car
 * layout (side menu, wide player bar) is for a landscape car screen and doesn't fit a
 * phone held upright.
 */
@Composable
fun PhoneApp(ui: UiState, vm: MousaViewModel) {
    Column(
        Modifier
            .fillMaxSize()
            .background(MousaBackground)
            // draw clear of the status bar and the camera cutout; the keyboard pushes the
            // content up instead of covering the field being typed in
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
            .imePadding(),
    ) {
        Box(Modifier.weight(1f)) { ScreenHost(ui, vm) }
        MiniPlayer(ui, vm)
        NavigationBar(
            containerColor = MousaSurface,
            windowInsets = WindowInsets.navigationBars,
        ) {
            Tab("Library", Icons.Filled.LibraryMusic, ui.screen == Screen.Library || ui.screen == Screen.Home) {
                vm.setScreen(Screen.Library)
            }
            Tab("Search", Icons.Filled.Search, ui.screen == Screen.Search) { vm.setScreen(Screen.Search) }
            Tab("Playlists", Icons.Outlined.PlaylistPlay, ui.screen == Screen.Playlists || ui.screen == Screen.Playlist) {
                vm.setScreen(Screen.Playlists)
            }
            Tab("Queue", Icons.AutoMirrored.Filled.QueueMusic, ui.screen == Screen.Queue) { vm.setScreen(Screen.Queue) }
            Tab("Settings", Icons.Filled.Settings, ui.screen == Screen.Settings) { vm.setScreen(Screen.Settings) }
        }
    }
}

@Composable
private fun androidx.compose.foundation.layout.RowScope.Tab(
    label: String,
    icon: ImageVector,
    selected: Boolean,
    onClick: () -> Unit,
) {
    NavigationBarItem(
        selected = selected,
        onClick = onClick,
        icon = { Icon(icon, contentDescription = null) },
        label = { Text(label, style = MaterialTheme.typography.labelSmall, maxLines = 1) },
        colors = NavigationBarItemDefaults.colors(
            selectedIconColor = MousaAccentBright,
            selectedTextColor = MousaText,
            unselectedIconColor = MousaTextDim,
            unselectedTextColor = MousaTextDim,
            indicatorColor = MousaSurfaceHigh,
        ),
    )
}

/**
 * What plays, and where. When another device plays (the web app on a laptop, say), this
 * phone is a remote control: the line says so, and **Play here** moves the music to it.
 */
@Composable
private fun MiniPlayer(ui: UiState, vm: MousaViewModel) {
    val player = ui.player
    val track = player?.track
    val here = vm.thisDevicePlays(player)
    val elsewhere = player?.activeDevice?.takeIf { !here }
    val position = rememberLivePosition(player, here)
    val duration = (player?.durationMs ?: 0L).coerceAtLeast(1L)

    Column(Modifier.fillMaxWidth().background(MousaSurfaceHigh)) {
        LinearProgressIndicator(
            progress = { if (track == null) 0f else (position.toFloat() / duration).coerceIn(0f, 1f) },
            modifier = Modifier.fillMaxWidth().height(2.dp),
            color = MousaAccentBright,
            trackColor = MousaLine,
            drawStopIndicator = {},
            gapSize = 0.dp,
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(enabled = track != null) { vm.setScreen(Screen.Queue) }
                .padding(start = 12.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Artwork(vm.coverUrl(track), 44.dp)
            Column(Modifier.weight(1f).padding(start = 12.dp)) {
                Text(
                    track?.title ?: "Nothing playing",
                    style = MaterialTheme.typography.titleMedium,
                    color = if (track == null) MousaTextDim else MousaText,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (elsewhere != null && track != null) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Filled.Speaker, contentDescription = null, tint = MousaAccentBright, modifier = Modifier.size(14.dp))
                        Text(
                            "Playing on ${elsewhere.name.ifBlank { "another device" }}",
                            style = MaterialTheme.typography.bodySmall,
                            color = MousaAccentBright,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(start = 4.dp),
                        )
                    }
                } else {
                    Text(
                        track?.artist?.takeIf { it.isNotBlank() } ?: "Pick something from your library",
                        style = MaterialTheme.typography.bodySmall,
                        color = MousaTextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (elsewhere != null && track != null) {
                TextButton(onClick = { vm.listenHere() }) { Text("Play here") }
            }
            IconButton(onClick = { vm.previous() }, enabled = track != null) {
                Icon(Icons.Filled.SkipPrevious, contentDescription = "Previous", tint = MousaText)
            }
            IconButton(onClick = { vm.toggle() }, enabled = track != null) {
                Icon(
                    if (player?.isPlaying == true) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                    contentDescription = if (player?.isPlaying == true) "Pause" else "Play",
                    tint = MousaText,
                    modifier = Modifier.size(32.dp),
                )
            }
            IconButton(onClick = { vm.next() }, enabled = track != null) {
                Icon(Icons.Filled.SkipNext, contentDescription = "Next", tint = MousaText)
            }
        }
    }
}
