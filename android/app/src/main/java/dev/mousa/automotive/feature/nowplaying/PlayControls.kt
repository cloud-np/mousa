package dev.mousa.automotive.feature.nowplaying

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.ui.MousaAccentBright
import dev.mousa.automotive.ui.nav.LocalContainer

/**
 * The queue ran out (repeat off) and still holds songs: nothing is current, and play starts it
 * again (web ui.ts "Stopped — N tracks queued"). The count, or 0 when this is not the case.
 */
fun stoppedQueueSize(player: PlayerState?): Int =
    if (player != null && player.track == null) player.queue.size else 0

/** Whether play/pause can do anything: a song, or a stopped queue to start again. */
fun canPlay(player: PlayerState?): Boolean = player?.track != null || stoppedQueueSize(player) > 0

/**
 * A press that starts a song was heard and the music is on its way (the server's answer, the
 * first bytes): the play button says so with a ring, instead of looking like nothing happened.
 */
@Composable
fun rememberLoading(): Boolean {
    val container = LocalContainer.current
    val starting by container.playerSync.starting.collectAsStateWithLifecycle()
    val buffering by PlayerHolder.buffering.collectAsStateWithLifecycle()
    return starting || buffering
}

/** Play/pause with the loading ring. Presses act at once on the phone that plays (PlayerHolder.pressToggle). */
@Composable
fun PlayPauseButton(
    playing: Boolean,
    enabled: Boolean,
    tint: Color,
    iconSize: Dp,
    modifier: Modifier = Modifier,
) {
    val loading = rememberLoading()
    IconButton(onClick = { PlayerHolder.pressToggle() }, enabled = enabled, modifier = modifier) {
        Box(contentAlignment = Alignment.Center) {
            if (loading && enabled) {
                CircularProgressIndicator(
                    modifier = Modifier.size(iconSize + 6.dp),
                    color = MousaAccentBright,
                    strokeWidth = 2.dp,
                )
            }
            Icon(
                if (playing) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                contentDescription = if (playing) "Pause" else "Play",
                tint = tint,
                modifier = Modifier.size(iconSize),
            )
        }
    }
}
