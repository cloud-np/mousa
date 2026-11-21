package dev.mousa.automotive.offline

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.DownloadForOffline
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaDanger
import dev.mousa.automotive.ui.MousaLine
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim

/** Bytes as the web's `fmtBytes`: "12.3 MB". */
fun formatBytes(bytes: Long): String {
    if (bytes <= 0) return "0 B"
    val units = listOf("B", "KB", "MB", "GB", "TB")
    var i = 0
    var value = bytes.toDouble()
    while (value >= 1024 && i < units.size - 1) {
        value /= 1024
        i++
    }
    return if (i == 0) "${bytes} B" else "${"%.1f".format(value)} ${units[i]}"
}

/** Why downloading stopped, in plain words. */
private fun blockedLabel(reason: String?): String? = when (reason) {
    null -> null
    "storage_full" -> "Storage is full"
    "offline" -> "Waiting for the server"
    "signed_out" -> "Sign in to download"
    else -> reason
}

/**
 * The account screen's "Downloads on this device" section (web/src/offline-ui.ts renderOfflinePanel):
 * what is stored, the download in progress, space used and left, Stop downloading, Remove all downloads.
 */
@Composable
fun OfflineDownloadsSection() {
    val stats by Offline.stats.collectAsStateWithLifecycle()
    var confirmingRemove by remember { mutableStateOf(false) }

    Column(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(Icons.Filled.DownloadForOffline, contentDescription = null, tint = MousaAccent, modifier = Modifier.size(20.dp))
            Text("Downloads on this device", color = MousaText, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
        }
        Text(
            "Downloaded songs play without the server. Download a whole playlist with Download all on its page, or one song from its menu (press and hold it). Each song is stored once, whatever playlists it is in, and stays until you remove it.",
            color = MousaTextDim,
            fontSize = 13.sp,
        )

        val songs = "${stats.cachedCount} song${if (stats.cachedCount == 1) "" else "s"}"
        Text(
            buildString {
                append(songs)
                append(" · ")
                append(formatBytes(stats.cachedBytes))
                append(" · ")
                append(formatBytes(stats.freeBytes))
                append(" left")
            },
            color = MousaText,
            fontSize = 14.sp,
            fontWeight = FontWeight.Medium,
        )
        val todo = when {
            stats.queuedCount > 0 -> "${stats.queuedCount} waiting to download"
            stats.cachedCount == 0 -> "Nothing downloaded yet"
            else -> null
        }
        val blocked = blockedLabel(stats.blockedReason)
        if (todo != null || blocked != null) {
            Text(listOfNotNull(todo, blocked).joinToString(" · "), color = if (stats.blockedReason == "storage_full") MousaDanger else MousaTextDim, fontSize = 13.sp)
        }
        if (stats.blockedReason == "storage_full") {
            Text(
                "Remove some downloads, or free up space on this device and try again. Nothing is deleted to make room.",
                color = MousaTextDim,
                fontSize = 13.sp,
            )
        }

        stats.downloading?.let { current ->
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Downloading", color = MousaTextDim, fontSize = 13.sp)
                Text(current.title, color = MousaText, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            val known = current.totalBytes > 0
            if (known) {
                LinearProgressIndicator(
                    progress = { (current.receivedBytes.toFloat() / current.totalBytes).coerceIn(0.02f, 1f) },
                    modifier = Modifier.fillMaxWidth().height(4.dp),
                    color = MousaAccent,
                    trackColor = MousaLine,
                )
            } else {
                LinearProgressIndicator(Modifier.fillMaxWidth().height(4.dp), color = MousaAccent, trackColor = MousaLine)
            }
            Text(
                if (known) "${formatBytes(current.receivedBytes)} of ${formatBytes(current.totalBytes)}" else formatBytes(current.receivedBytes),
                color = MousaTextDim,
                fontSize = 12.sp,
            )
        }

        if (stats.queuedCount > 0) {
            OutlinedButton(onClick = { Offline.cancelAll() }, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(10.dp)) {
                Icon(Icons.Filled.Close, contentDescription = null, modifier = Modifier.size(18.dp))
                Text("  Stop downloading (${stats.queuedCount} left)")
            }
        }
        if (stats.blockedReason == "storage_full") {
            OutlinedButton(onClick = { Offline.retry() }, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(10.dp)) {
                Icon(Icons.Filled.Refresh, contentDescription = null, modifier = Modifier.size(18.dp))
                Text("  Try again")
            }
        }

        if (confirmingRemove) {
            Text(
                "Remove all ${stats.cachedCount} downloaded song${if (stats.cachedCount == 1) "" else "s"} from this device and free ${formatBytes(stats.cachedBytes)}? Your music on the server stays.",
                color = MousaText,
                fontSize = 13.sp,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                OutlinedButton(
                    onClick = {
                        confirmingRemove = false
                        Offline.removeAll()
                    },
                    shape = RoundedCornerShape(10.dp),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = MousaDanger),
                ) {
                    Icon(Icons.Filled.DeleteOutline, contentDescription = null, modifier = Modifier.size(18.dp))
                    Text("  Remove")
                }
                TextButton(onClick = { confirmingRemove = false }) { Text("Cancel", color = MousaTextDim) }
            }
        } else {
            OutlinedButton(
                onClick = { confirmingRemove = true },
                enabled = stats.cachedCount > 0,
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(10.dp),
                colors = ButtonDefaults.outlinedButtonColors(contentColor = MousaDanger),
            ) {
                Text("Remove all downloads")
            }
        }
    }
}
