package dev.mousa.automotive.feature.nowplaying

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.SkipNext
import androidx.compose.material.icons.filled.SkipPrevious
import androidx.compose.material.icons.filled.Speaker
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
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
 * phone is a remote control: the line says so, and **Play here** moves the music to it.
 * Tapping it opens Now Playing.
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
                .clickable(enabled = track != null) { navigator.open(Route.NowPlaying) }
                .padding(start = 12.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Artwork(track?.let { container.api.coverUrl(it) }, 44.dp)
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
                TextButton(onClick = { container.playerSync.command("Listen here") { playHere() } }) { Text("Play here") }
            }
            IconButton(onClick = { container.playerSync.command("Previous") { previous() } }, enabled = track != null) {
                Icon(Icons.Filled.SkipPrevious, contentDescription = "Previous", tint = MousaText)
            }
            IconButton(onClick = { container.playerSync.command("Toggle") { toggle() } }, enabled = track != null) {
                Icon(
                    if (player?.isPlaying == true) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                    contentDescription = if (player?.isPlaying == true) "Pause" else "Play",
                    tint = MousaText,
                    modifier = Modifier.size(32.dp),
                )
            }
            IconButton(onClick = { container.playerSync.command("Next") { next() } }, enabled = track != null) {
                Icon(Icons.Filled.SkipNext, contentDescription = "Next", tint = MousaText)
            }
        }
    }
}
