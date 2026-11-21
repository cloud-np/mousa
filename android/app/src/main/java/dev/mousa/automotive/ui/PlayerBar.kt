package dev.mousa.automotive.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.QueueMusic
import androidx.compose.material.icons.automirrored.filled.VolumeOff
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.mousa.automotive.vm.MousaViewModel
import dev.mousa.automotive.vm.Screen
import dev.mousa.automotive.vm.UiState

/**
 * The always-visible transport bar: what plays (tap it for the full Now Playing screen),
 * previous / play / next at a size you can hit on the move, the seek bar, volume and queue.
 */
@Composable
fun PlayerBar(ui: UiState, vm: MousaViewModel) {
    val player = ui.player
    val track = player?.track

    Column(Modifier.fillMaxWidth()) {
        HorizontalDivider(color = MousaLine)

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(140.dp)
                .padding(horizontal = Dims.gutter, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            // ---- what is playing: opens Now Playing
            Row(
                modifier = Modifier
                    .width(320.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .clickable(enabled = track != null) { vm.setScreen(Screen.NowPlaying) }
                    .padding(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Artwork(vm.coverUrl(track), Dims.artMedium)
                Column(Modifier.padding(start = 14.dp)) {
                    Text(
                        track?.title ?: "Nothing playing",
                        style = MaterialTheme.typography.titleMedium,
                        color = if (track == null) MousaTextDim else MousaText,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        track?.artist?.takeIf { it.isNotBlank() } ?: if (track == null) "Pick a playlist or a song" else "",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MousaTextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    ui.playingElsewhere?.takeIf { track != null }?.let { name ->
                        Text(
                            "Playing on $name",
                            style = MaterialTheme.typography.bodySmall,
                            color = MousaAccentBright,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }

            // ---- transport + seek
            Column(
                modifier = Modifier
                    .weight(1f)
                    .padding(horizontal = 16.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                TransportButtons(player, vm)
                SeekBar(player, vm)
            }

            // ---- volume + queue
            Row(
                modifier = Modifier.width(250.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.End,
            ) {
                val muted = player?.muted == true
                val volume = if (muted) 0f else (player?.volume ?: 0.8f)
                IconButton(onClick = { vm.toggleMute() }, modifier = Modifier.size(52.dp)) {
                    Icon(
                        if (volume == 0f) Icons.AutoMirrored.Filled.VolumeOff else Icons.AutoMirrored.Filled.VolumeUp,
                        contentDescription = if (muted) "Unmute" else "Mute",
                        tint = MousaTextDim,
                    )
                }
                var localVolume by remember(player?.volume, player?.muted) { mutableFloatStateOf(volume) }
                Slider(
                    value = localVolume,
                    onValueChange = { localVolume = it },
                    onValueChangeFinished = { vm.setVolume(localVolume) },
                    colors = SliderDefaults.colors(
                        thumbColor = MousaText,
                        activeTrackColor = MousaText,
                        inactiveTrackColor = MousaLine,
                    ),
                    modifier = Modifier.width(120.dp),
                )
                IconButton(onClick = { vm.setScreen(Screen.Queue) }, modifier = Modifier.size(56.dp)) {
                    Icon(Icons.AutoMirrored.Filled.QueueMusic, contentDescription = "Queue", tint = MousaTextDim, modifier = Modifier.size(28.dp))
                }
            }
        }
    }
}
