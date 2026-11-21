package dev.mousa.automotive.feature.nowplaying

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Devices
import androidx.compose.material.icons.filled.Speaker
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.mousa.automotive.feature.devices.DevicePickerSheet
import dev.mousa.automotive.ui.Artwork
import dev.mousa.automotive.ui.MousaAccentBright
import dev.mousa.automotive.ui.MousaLine
import dev.mousa.automotive.ui.MousaSurfaceHigh
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.nav.LocalContainer
import dev.mousa.automotive.ui.nav.LocalNavigator
import dev.mousa.automotive.ui.nav.Route
import dev.mousa.automotive.ui.rememberLivePosition

/**
 * What plays, and where. When another device plays (the web app on a laptop, say), this
 * phone is a remote control: the line says so, and **Listen here** moves the music to it.
 * Tapping it (or swiping it up) opens Now Playing.
 */
@Composable
fun MiniPlayer() {
    val container = LocalContainer.current
    val navigator = LocalNavigator.current
    val player by container.playerSync.state.collectAsStateWithLifecycle()
    val track = player?.track
    val here = player?.activeDevice?.id == container.settings.deviceId
    val elsewhere = player?.activeDevice?.takeIf { !here }
    val position = rememberLivePosition(player, here)
    val duration = (player?.durationMs ?: 0L).coerceAtLeast(1L)
    val stopped = stoppedQueueSize(player)
    var showDevices by remember { mutableStateOf(false) }
    val openDistance = with(LocalDensity.current) { 48.dp.toPx() }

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
                .trackSwipe(enabled = track != null)
                // a swipe up opens Now Playing (web mobile.ts)
                .pointerInput(track != null) {
                    if (track == null) return@pointerInput
                    var pulled = 0f
                    detectVerticalDragGestures(
                        onDragStart = { pulled = 0f },
                        onDragEnd = { if (pulled < -openDistance) navigator.open(Route.NowPlaying) },
                        onVerticalDrag = { _, dy -> pulled += dy },
                    )
                }
                .clickable(enabled = track != null) { navigator.open(Route.NowPlaying) }
                .padding(start = 12.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Artwork(track?.let { container.api.coverUrl(it) }, 44.dp)
            Column(Modifier.weight(1f).padding(start = 12.dp)) {
                Text(
                    track?.title ?: if (stopped > 0) "Stopped" else "Nothing playing",
                    style = MaterialTheme.typography.titleMedium,
                    color = if (track == null) MousaTextDim else MousaText,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (elsewhere != null && track != null) {
                    // which device plays, and a way to pick another
                    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.clickable { showDevices = true }) {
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
                        when {
                            track != null -> track.artist.ifBlank { "Unknown artist" }
                            stopped > 0 -> "$stopped ${if (stopped == 1) "track" else "tracks"} queued — press play to start again"
                            else -> "Pick something from your library"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = MousaTextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (elsewhere != null && track != null) {
                TextButton(onClick = { container.playerSync.command("Listen here") { playHere() } }) { Text("Listen here") }
            } else if (player != null) {
                IconButton(onClick = { showDevices = true }) {
                    Icon(Icons.Filled.Devices, contentDescription = "Devices", tint = MousaTextDim)
                }
            }
            PlayPauseButton(playing = player?.isPlaying == true, enabled = canPlay(player), tint = MousaText, iconSize = 32.dp)
        }
    }
    if (showDevices) DevicePickerSheet(onDismiss = { showDevices = false })
}
