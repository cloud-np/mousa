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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import dev.mousa.automotive.data.Track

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
                color = MousaTextDim,
                modifier = Modifier
                    .padding(end = 12.dp)
                    .size(width = 26.dp, height = 20.dp),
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
            formatDuration(track.durationMs),
        ).joinToString(" · "),
        coverUrl = coverUrl,
        isCurrent = isCurrent,
        onClick = onClick,
        leading = leading,
        trailing = trailing,
    )
}

fun formatDuration(ms: Long): String {
    if (ms <= 0) return "0:00"
    val total = (ms + 500) / 1000
    val minutes = total / 60
    val seconds = total % 60
    return "%d:%02d".format(minutes, seconds)
}
