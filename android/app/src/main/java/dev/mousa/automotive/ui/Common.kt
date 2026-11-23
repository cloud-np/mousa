package dev.mousa.automotive.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import dev.mousa.automotive.offline.Offline
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import androidx.compose.runtime.getValue
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.playback.PlayerHolder
import kotlinx.coroutines.delay

@Composable
fun Artwork(url: String?, size: Dp, modifier: Modifier = Modifier) {
    Box(
        modifier
            .size(size)
            .clip(RoundedCornerShape(10.dp))
            .background(MousaSurfaceHigh),
        contentAlignment = Alignment.Center,
    ) {
        if (!url.isNullOrBlank()) {
            AsyncImage(
                model = url,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            Icon(
                imageVector = Icons.Filled.MusicNote,
                contentDescription = null,
                tint = MousaTextDim,
                modifier = Modifier.size(size / 2),
            )
        }
    }
}

@Composable
fun SectionHeader(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        style = MaterialTheme.typography.titleMedium,
        color = MousaText,
        modifier = modifier.padding(top = 22.dp, bottom = 8.dp),
    )
}

@Composable
fun EmptyState(title: String, subtitle: String) {
    Column(
        modifier = Modifier
            .fillMaxSize()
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
 * One song row. Sized for a glanceable car UI: big artwork, one line of metadata,
 * and actions that are reachable with a rotary controller.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun TrackRow(
    title: String,
    subtitle: String,
    coverUrl: String?,
    isCurrent: Boolean = false,
    onClick: () -> Unit,
    onLongClick: (() -> Unit)? = null,
    leading: String? = null,
    trailing: @Composable RowScope.() -> Unit = {},
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = Dims.rowHeight)
            .clip(RoundedCornerShape(12.dp))
            .background(if (isCurrent) MousaSurfaceHigh else MousaSurface)
            .combinedClickable(onClick = onClick, onLongClick = onLongClick)
            .padding(horizontal = if (Dims.phone) 10.dp else 14.dp, vertical = if (Dims.phone) 6.dp else 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (leading != null) {
            Text(
                leading,
                style = MaterialTheme.typography.bodyMedium,
                color = MousaTextDim,
                modifier = Modifier
                    .padding(end = if (Dims.phone) 6.dp else 12.dp)
                    .size(width = if (Dims.phone) 22.dp else 26.dp, height = 20.dp),
            )
        }
        Artwork(coverUrl, Dims.artSmall)
        Column(
            modifier = Modifier
                .weight(1f)
                .padding(start = if (Dims.phone) 12.dp else 14.dp),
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

/**
 * A library song's row: dimmed when its file is missing (web `.missing`), with a mark after
 * the text when it is downloaded on this phone or waiting to be (web offline-ui.ts marks).
 */
@Composable
fun TrackRowFor(
    track: Track,
    coverUrl: String?,
    isCurrent: Boolean,
    onClick: () -> Unit,
    onLongClick: (() -> Unit)? = null,
    leading: String? = null,
    trailing: @Composable RowScope.() -> Unit = {},
) {
    val downloaded by Offline.downloaded.collectAsState()
    val pending by Offline.pending.collectAsState()
    Box(Modifier.alpha(if (track.missing) 0.45f else 1f)) {
        TrackRow(
            title = track.title,
            subtitle = listOfNotNull(
                track.artist.takeIf { it.isNotBlank() },
                formatDuration(track.durationMs),
            ).joinToString(" · "),
            coverUrl = coverUrl,
            isCurrent = isCurrent,
            onClick = onClick,
            onLongClick = onLongClick,
            leading = leading,
            trailing = {
                if (track.id in downloaded) {
                    Icon(Icons.Filled.CheckCircle, "Downloaded", tint = MousaAccentBright, modifier = Modifier.padding(end = 4.dp).size(18.dp))
                } else if (track.id in pending) {
                    Icon(Icons.Filled.Download, "Waiting to download", tint = MousaTextDim, modifier = Modifier.padding(end = 4.dp).size(18.dp))
                }
                trailing()
            },
        )
    }
}

fun formatDuration(ms: Long): String {
    if (ms <= 0) return "0:00"
    val total = (ms + 500) / 1000
    val minutes = total / 60
    val seconds = total % 60
    return "%d:%02d".format(minutes, seconds)
}

/**
 * A screen's title, its subtitle and its buttons. On a car screen they sit in one row; a
 * phone is too narrow for that, so the buttons go under the title.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ScreenHeader(
    title: String,
    subtitle: String? = null,
    /**
     * On a phone the top bar already says the view's title, so the heading is left out (the
     * web's phone CSS hides `.view-head h1` the same way). Full-screen pages without the top
     * bar (queue, account) and sub-pages with their own title keep it.
     */
    phoneTitle: Boolean = false,
    leading: (@Composable () -> Unit)? = null,
    actions: @Composable RowScope.() -> Unit = {},
) {
    val titleBlock: @Composable RowScope.() -> Unit = {
        leading?.invoke()
        Column(Modifier.weight(1f).padding(start = if (leading != null) 6.dp else 0.dp)) {
            if (!Dims.phone || phoneTitle) {
                Text(title, style = MaterialTheme.typography.displaySmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            if (!subtitle.isNullOrBlank()) {
                Text(subtitle, style = MaterialTheme.typography.bodyMedium, color = MousaTextDim)
            }
        }
    }
    if (Dims.phone) {
        Column(Modifier.fillMaxWidth().padding(bottom = 8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, content = titleBlock)
            // buttons wrap to a second line rather than squeezing their labels
            FlowRow(
                modifier = Modifier.padding(top = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                content = actions,
            )
        }
    } else {
        Row(
            modifier = Modifier.fillMaxWidth().padding(bottom = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            titleBlock()
            actions()
        }
    }
}

/**
 * Where the song is now, ticking while it plays. On the device that plays it is the
 * player's own position; on a remote control (another device plays) the server's clock.
 */
@Composable
fun rememberLivePosition(player: PlayerState?, thisDevicePlays: Boolean): Long {
    fun read(): Long {
        val exo = PlayerHolder.current
        return if (thisDevicePlays && exo != null && exo.mediaItemCount > 0) {
            exo.currentPosition.coerceAtLeast(0L)
        } else {
            player?.livePosition() ?: 0L
        }
    }
    var position by remember { mutableLongStateOf(player?.positionMs ?: 0L) }
    LaunchedEffect(player, player?.isPlaying, thisDevicePlays) {
        position = read()
        // Only tick while something plays. An always-animating UI never reaches an idle
        // state, which burns battery and defeats accessibility and test tooling.
        while (player?.isPlaying == true) {
            delay(400)
            position = read()
        }
    }
    return position.coerceIn(0L, (player?.durationMs ?: 0L).coerceAtLeast(0L).takeIf { it > 0 } ?: Long.MAX_VALUE)
}
