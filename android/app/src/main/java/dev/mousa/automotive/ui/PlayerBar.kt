package dev.mousa.automotive.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.QueueMusic
import androidx.compose.material.icons.automirrored.filled.VolumeOff
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Repeat
import androidx.compose.material.icons.filled.RepeatOne
import androidx.compose.material.icons.filled.Shuffle
import androidx.compose.material.icons.filled.SkipNext
import androidx.compose.material.icons.filled.SkipPrevious
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.vm.MousaViewModel
import dev.mousa.automotive.vm.UiState
import kotlinx.coroutines.delay

/**
 * The always-visible transport bar. Position is read from the live ExoPlayer so the
 * seek bar moves smoothly between the server's 5-second heartbeats.
 */
@Composable
fun PlayerBar(ui: UiState, vm: MousaViewModel) {
    val player = ui.player
    val track = player?.track

    val livePosition by produceState(initialValue = player?.positionMs ?: 0L, player, player?.isPlaying) {
        fun readPosition(): Long {
            val exo = PlayerHolder.current
            return if (exo != null && exo.mediaItemCount > 0) {
                exo.currentPosition.coerceAtLeast(0L)
            } else {
                player?.livePosition() ?: 0L
            }
        }
        value = readPosition()
        // Only tick while something is playing. An always-animating UI never reaches an
        // idle state, which burns battery and defeats accessibility and test tooling.
        while (player?.isPlaying == true) {
            delay(400)
            value = readPosition()
        }
    }

    val duration = (player?.durationMs ?: 0L).coerceAtLeast(1L)

    Column(Modifier.fillMaxWidth()) {
        HorizontalDivider(color = MousaLine)

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(126.dp)
                .padding(horizontal = Dims.gutter, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            // ---- what is playing
            Row(
                modifier = Modifier.width(300.dp),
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
                        track?.artist?.takeIf { it.isNotBlank() } ?: "Pick something from your library",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MousaTextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            // ---- transport + seek
            Column(
                modifier = Modifier
                    .weight(1f)
                    .padding(horizontal = 20.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    IconButton(onClick = { vm.toggleShuffle() }) {
                        Icon(
                            Icons.Filled.Shuffle,
                            contentDescription = "Shuffle",
                            tint = if (player?.shuffle == true) MousaAccentBright else MousaTextDim,
                        )
                    }
                    IconButton(onClick = { vm.previous() }) {
                        Icon(Icons.Filled.SkipPrevious, contentDescription = "Previous", tint = MousaText, modifier = Modifier.size(34.dp))
                    }
                    FilledIconButton(
                        onClick = { vm.toggle() },
                        modifier = Modifier.size(56.dp),
                        colors = IconButtonDefaults.filledIconButtonColors(
                            containerColor = MousaText,
                            contentColor = MousaBackground,
                        ),
                    ) {
                        Icon(
                            if (player?.isPlaying == true) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                            contentDescription = if (player?.isPlaying == true) "Pause" else "Play",
                            modifier = Modifier.size(30.dp),
                        )
                    }
                    IconButton(onClick = { vm.next() }) {
                        Icon(Icons.Filled.SkipNext, contentDescription = "Next", tint = MousaText, modifier = Modifier.size(34.dp))
                    }
                    IconButton(onClick = { vm.cycleRepeat() }) {
                        Icon(
                            if (player?.repeat == "one") Icons.Filled.RepeatOne else Icons.Filled.Repeat,
                            contentDescription = "Repeat",
                            tint = if (player != null && player.repeat != "off") MousaAccentBright else MousaTextDim,
                        )
                    }
                }

                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Text(
                        formatDuration(livePosition),
                        style = MaterialTheme.typography.bodySmall,
                        color = MousaTextDim,
                        modifier = Modifier.width(56.dp),
                    )
                    // Slider is dragged locally, committed to the server when released.
                    var dragging by remember { mutableStateOf(false) }
                    var dragValue by remember { mutableFloatStateOf(0f) }
                    val progress = if (dragging) dragValue else (livePosition.toFloat() / duration).coerceIn(0f, 1f)

                    Slider(
                        value = progress,
                        onValueChange = {
                            dragging = true
                            dragValue = it
                        },
                        onValueChangeFinished = {
                            dragging = false
                            vm.seek((dragValue * duration).toLong())
                        },
                        colors = SliderDefaults.colors(
                            thumbColor = MousaText,
                            activeTrackColor = MousaAccentBright,
                            inactiveTrackColor = MousaLine,
                        ),
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        formatDuration(player?.durationMs ?: 0L),
                        style = MaterialTheme.typography.bodySmall,
                        color = MousaTextDim,
                        modifier = Modifier
                            .width(56.dp)
                            .padding(start = 8.dp),
                    )
                }
            }

            // ---- volume + queue
            Row(
                modifier = Modifier.width(250.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.End,
            ) {
                val volume = if (player?.muted == true) 0f else (player?.volume ?: 0.8f)
                IconButton(onClick = { vm.setVolume(if (volume == 0f) 0.8f else 0f) }) {
                    Icon(
                        if (volume == 0f) Icons.AutoMirrored.Filled.VolumeOff else Icons.AutoMirrored.Filled.VolumeUp,
                        contentDescription = "Mute",
                        tint = MousaTextDim,
                    )
                }
                var localVolume by remember(player?.volume) { mutableFloatStateOf(volume) }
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
                IconButton(onClick = { vm.setScreen(dev.mousa.automotive.vm.Screen.Queue) }) {
                    Icon(Icons.AutoMirrored.Filled.QueueMusic, contentDescription = "Queue", tint = MousaTextDim)
                }
            }
        }
    }
}
