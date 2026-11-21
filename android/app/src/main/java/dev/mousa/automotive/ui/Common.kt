package dev.mousa.automotive.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CloudOff
import androidx.compose.material.icons.filled.Key
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Repeat
import androidx.compose.material.icons.filled.RepeatOne
import androidx.compose.material.icons.filled.Shuffle
import androidx.compose.material.icons.filled.SkipNext
import androidx.compose.material.icons.filled.SkipPrevious
import androidx.compose.material.icons.filled.Speaker
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.playback.Connection
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.vm.MousaViewModel
import dev.mousa.automotive.vm.Screen
import dev.mousa.automotive.vm.UiState
import kotlinx.coroutines.delay

@Composable
fun Artwork(url: String?, size: Dp, modifier: Modifier = Modifier, corner: Dp = 10.dp) {
    Box(
        modifier
            .size(size)
            .clip(RoundedCornerShape(corner))
            .background(MousaSurfaceHigh),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = Icons.Filled.MusicNote,
            contentDescription = null,
            tint = MousaTextDim,
            modifier = Modifier.size(size / 2),
        )
        if (!url.isNullOrBlank()) {
            AsyncImage(
                model = url,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        }
    }
}

@Composable
fun SectionHeader(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        style = MaterialTheme.typography.titleLarge,
        color = MousaText,
        modifier = modifier.padding(top = 22.dp, bottom = 8.dp),
    )
}

@Composable
fun EmptyState(title: String, subtitle: String) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(48.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(title, style = MaterialTheme.typography.headlineSmall)
        Text(
            subtitle,
            style = MaterialTheme.typography.bodyLarge,
            color = MousaTextDim,
            modifier = Modifier.padding(top = 10.dp),
        )
    }
}

/**
 * One song row. Sized for a car: big artwork, one line of metadata, and actions that are
 * easy to hit on a moving road and reachable with a rotary controller.
 */
@Composable
fun TrackRow(
    title: String,
    subtitle: String,
    coverUrl: String?,
    isCurrent: Boolean = false,
    onClick: () -> Unit,
    leading: String? = null,
    trailing: @Composable RowScope.() -> Unit = {},
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = Dims.rowHeight)
            .clip(RoundedCornerShape(12.dp))
            .background(if (isCurrent) MousaSurfaceHigh else MousaSurface)
            .clickable(onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (leading != null) {
            Text(
                leading,
                style = MaterialTheme.typography.bodyMedium,
                color = if (isCurrent) MousaAccentBright else MousaTextDim,
                maxLines = 1,
                modifier = Modifier
                    .padding(end = 12.dp)
                    .width(30.dp),
            )
        }
        Artwork(coverUrl, Dims.artSmall)
        Column(
            modifier = Modifier
                .weight(1f)
                .padding(start = 14.dp),
        ) {
            Text(
                title,
                style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.SemiBold),
                color = if (isCurrent) MousaAccentBright else MousaText,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (subtitle.isNotBlank()) {
                Text(
                    subtitle,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MousaTextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically, content = trailing)
    }
}

@Composable
fun TrackRowFor(
    track: Track,
    coverUrl: String?,
    isCurrent: Boolean,
    onClick: () -> Unit,
    leading: String? = null,
    trailing: @Composable RowScope.() -> Unit = {},
) {
    TrackRow(
        title = track.title,
        subtitle = listOfNotNull(
            track.artist.takeIf { it.isNotBlank() },
            track.album?.takeIf { it.isNotBlank() },
            formatDuration(track.durationMs),
        ).joinToString(" · "),
        coverUrl = coverUrl,
        isCurrent = isCurrent,
        onClick = onClick,
        leading = leading,
        trailing = trailing,
    )
}

/** A row action: a large icon button with a label for accessibility. */
@Composable
fun RowAction(icon: ImageVector, label: String, tint: androidx.compose.ui.graphics.Color = MousaTextDim, onClick: () -> Unit) {
    IconButton(onClick = onClick, modifier = Modifier.size(56.dp)) {
        Icon(icon, contentDescription = label, tint = tint, modifier = Modifier.size(28.dp))
    }
}

fun formatDuration(ms: Long): String {
    if (ms <= 0) return "0:00"
    val total = (ms + 500) / 1000
    val hours = total / 3600
    val minutes = (total % 3600) / 60
    val seconds = total % 60
    return if (hours > 0) "%d:%02d:%02d".format(hours, minutes, seconds) else "%d:%02d".format(minutes, seconds)
}

// ---------------------------------------------------------------- transport

/**
 * Where playback is, ticking while it plays: the car's own audio when it plays here, else
 * the server clock (the phone or a browser plays).
 */
@Composable
fun rememberLivePosition(player: PlayerState?): Long {
    var position by remember { mutableLongStateOf(player?.livePosition() ?: 0L) }
    LaunchedEffect(player, player?.isPlaying) {
        position = PlayerHolder.livePositionMs() ?: player?.livePosition() ?: 0L
        // only tick while something plays: an always-animating UI never goes idle
        while (player?.isPlaying == true) {
            delay(500)
            position = PlayerHolder.livePositionMs() ?: player.livePosition()
        }
    }
    return position
}

/** Seek bar with times. Dragged locally, sent to the server on release. */
@Composable
fun SeekBar(player: PlayerState?, vm: MousaViewModel, modifier: Modifier = Modifier) {
    val position = rememberLivePosition(player)
    val durationMs = (player?.durationMs?.takeIf { it > 0 } ?: player?.track?.durationMs ?: 0L)
    val duration = durationMs.coerceAtLeast(1L)
    var dragging by remember { mutableStateOf(false) }
    var dragValue by remember { mutableFloatStateOf(0f) }
    val progress = if (dragging) dragValue else (position.toFloat() / duration).coerceIn(0f, 1f)

    Row(verticalAlignment = Alignment.CenterVertically, modifier = modifier.fillMaxWidth()) {
        Text(
            formatDuration(if (dragging) (dragValue * duration).toLong() else position),
            style = MaterialTheme.typography.bodySmall,
            color = MousaTextDim,
            modifier = Modifier.width(60.dp),
        )
        Slider(
            value = progress,
            enabled = player?.track != null,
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
            formatDuration(durationMs),
            style = MaterialTheme.typography.bodySmall,
            color = MousaTextDim,
            modifier = Modifier
                .width(60.dp)
                .padding(start = 8.dp),
        )
    }
}

/** Shuffle · previous · play/pause · next · repeat, at a size a passenger hits first time. */
@Composable
fun TransportButtons(player: PlayerState?, vm: MousaViewModel, large: Boolean = false) {
    val skip = if (large) 76.dp else 60.dp
    val skipIcon = if (large) 48.dp else 38.dp
    val play = if (large) 96.dp else 68.dp
    val playIcon = if (large) 54.dp else 38.dp
    val small = if (large) 64.dp else 52.dp
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(if (large) 18.dp else 8.dp),
    ) {
        IconButton(onClick = { vm.toggleShuffle() }, modifier = Modifier.size(small)) {
            Icon(
                Icons.Filled.Shuffle,
                contentDescription = if (player?.shuffle == true) "Shuffle on" else "Shuffle off",
                tint = if (player?.shuffle == true) MousaAccentBright else MousaTextDim,
                modifier = Modifier.size(if (large) 32.dp else 26.dp),
            )
        }
        IconButton(onClick = { vm.previous() }, modifier = Modifier.size(skip)) {
            Icon(Icons.Filled.SkipPrevious, contentDescription = "Previous", tint = MousaText, modifier = Modifier.size(skipIcon))
        }
        FilledIconButton(
            onClick = { vm.togglePlay() },
            modifier = Modifier.size(play),
            shape = CircleShape,
            colors = IconButtonDefaults.filledIconButtonColors(
                containerColor = MousaText,
                contentColor = MousaBackground,
            ),
        ) {
            Icon(
                if (player?.isPlaying == true) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                contentDescription = if (player?.isPlaying == true) "Pause" else "Play",
                modifier = Modifier.size(playIcon),
            )
        }
        IconButton(onClick = { vm.next() }, modifier = Modifier.size(skip)) {
            Icon(Icons.Filled.SkipNext, contentDescription = "Next", tint = MousaText, modifier = Modifier.size(skipIcon))
        }
        IconButton(onClick = { vm.cycleRepeat() }, modifier = Modifier.size(small)) {
            Icon(
                if (player?.repeat == "one") Icons.Filled.RepeatOne else Icons.Filled.Repeat,
                contentDescription = when (player?.repeat) {
                    "all" -> "Repeat all"
                    "one" -> "Repeat one"
                    else -> "Repeat off"
                },
                tint = if (player != null && player.repeat != "off") MousaAccentBright else MousaTextDim,
                modifier = Modifier.size(if (large) 32.dp else 26.dp),
            )
        }
    }
}

/** "Playing on iPhone · Play here" — shown while another device makes the sound. */
@Composable
fun PlayingElsewhere(ui: UiState, vm: MousaViewModel, modifier: Modifier = Modifier) {
    val elsewhere = ui.playingElsewhere ?: return
    if (ui.player?.track == null) return
    Row(
        modifier = modifier
            .clip(RoundedCornerShape(999.dp))
            .background(MousaSurfaceHigh)
            .padding(start = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(Icons.Filled.Speaker, contentDescription = null, tint = MousaAccentBright, modifier = Modifier.size(20.dp))
        Text(
            "Playing on $elsewhere",
            style = MaterialTheme.typography.bodyMedium,
            color = MousaText,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 10.dp),
        )
        TextButton(onClick = { vm.playHere() }) { Text("Play in the car") }
    }
}

// ---------------------------------------------------------------- banners

/** A short message at the bottom; goes away on its own or when tapped. */
@Composable
fun MessageBanner(message: String, onDismiss: () -> Unit) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.BottomCenter) {
        Box(
            Modifier
                .padding(bottom = 160.dp, start = 220.dp, end = 32.dp)
                .clip(RoundedCornerShape(999.dp))
                .background(MousaSurfaceHigh)
                .clickable(onClick = onDismiss)
                .padding(horizontal = 24.dp, vertical = 14.dp),
        ) {
            Text(message, style = MaterialTheme.typography.bodyLarge, color = MousaText)
        }
    }
}

/** Why nothing works, when the server cannot be reached or refuses the token. */
@Composable
fun ConnectionBanner(ui: UiState, vm: MousaViewModel) {
    val (icon, text, action) = when (val connection = ui.connection) {
        is Connection.Offline -> Triple(Icons.Filled.CloudOff, "Can't reach the mousa server — retrying. (${connection.reason})", "Retry")
        is Connection.Unauthorized -> Triple(Icons.Filled.Key, connection.reason, "Settings")
        else -> return
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(MousaSurfaceHigh)
            .padding(horizontal = Dims.gutter, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, contentDescription = null, tint = MousaDanger, modifier = Modifier.size(22.dp))
        Text(
            text,
            style = MaterialTheme.typography.bodyMedium,
            color = MousaText,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .weight(1f)
                .padding(horizontal = 12.dp),
        )
        TextButton(onClick = { if (action == "Settings") vm.setScreen(Screen.Settings) else vm.refreshAll() }) {
            Text(action)
        }
    }
}
