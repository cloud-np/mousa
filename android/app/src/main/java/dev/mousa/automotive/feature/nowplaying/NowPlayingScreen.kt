package dev.mousa.automotive.feature.nowplaying

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.QueueMusic
import androidx.compose.material.icons.automirrored.filled.VolumeOff
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.Devices
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Repeat
import androidx.compose.material.icons.filled.RepeatOne
import androidx.compose.material.icons.filled.Shuffle
import androidx.compose.material.icons.filled.SkipNext
import androidx.compose.material.icons.filled.SkipPrevious
import androidx.compose.material.icons.filled.Speaker
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import coil.compose.AsyncImage
import dev.mousa.automotive.feature.devices.DevicePickerSheet
import dev.mousa.automotive.ui.Artwork
import dev.mousa.automotive.ui.MousaAccentBright
import dev.mousa.automotive.ui.MousaBackground
import dev.mousa.automotive.ui.MousaLine
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.formatDuration
import dev.mousa.automotive.ui.menu.Menus
import dev.mousa.automotive.ui.menu.TrackMenuContext
import dev.mousa.automotive.ui.nav.LocalContainer
import dev.mousa.automotive.ui.nav.LocalNavigator
import dev.mousa.automotive.ui.nav.Route
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.ui.rememberHeldValue
import dev.mousa.automotive.ui.rememberLivePosition

/** The phone's Now Playing sheet: the cover (its colours behind everything), the controls, the devices. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NowPlayingScreen() {
    val container = LocalContainer.current
    val navigator = LocalNavigator.current
    val player by container.playerSync.state.collectAsStateWithLifecycle()
    val track = player?.track
    val here = player?.activeDevice?.id == container.settings.deviceId
    val elsewhere = player?.activeDevice?.takeIf { !here }
    val position = rememberLivePosition(player, here)
    val duration = (player?.durationMs ?: 0L).coerceAtLeast(1L)
    val cover = track?.let { container.api.coverUrl(it) }
    var showDevices by remember { mutableStateOf(false) }
    // the sliders keep what the user set until the server's state shows it (no snapping back)
    val seeking = rememberHeldValue((position.toFloat() / duration).coerceIn(0f, 1f), tolerance = 2000f / duration)
    val serverVolume = if (player?.muted == true) 0f else (player?.volume ?: 0.8f)
    val volume = rememberHeldValue(serverVolume, tolerance = 0.02f)
    val enabled = track != null
    val stopped = stoppedQueueSize(player)
    // nobody plays it: any device can take it
    val unclaimed = track != null && player?.isPlaying == true && player?.activeDevice == null
    val closeDistance = with(LocalDensity.current) { 96.dp.toPx() }
    val sliderColors = SliderDefaults.colors(
        thumbColor = MousaAccentBright,
        activeTrackColor = MousaAccentBright,
        inactiveTrackColor = MousaLine,
    )

    Box(Modifier.fillMaxSize().background(MousaBackground)) {
        // the sheet's backdrop is the cover art, blurred
        if (!cover.isNullOrBlank()) {
            AsyncImage(
                model = cover,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize().blur(60.dp).alpha(0.55f),
            )
        }
        Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.35f)))

        Column(
            Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                // a swipe down closes the sheet (web mobile.ts)
                .pointerInput(Unit) {
                    var pulled = 0f
                    detectVerticalDragGestures(
                        onDragStart = { pulled = 0f },
                        onDragEnd = { if (pulled > closeDistance) navigator.back() },
                        onVerticalDrag = { _, dy -> pulled += dy },
                    )
                }
                .padding(horizontal = 24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { navigator.back() }) {
                    Icon(Icons.Filled.KeyboardArrowDown, "Close Now Playing", tint = MousaText, modifier = Modifier.size(30.dp))
                }
                Text(
                    "Now Playing",
                    modifier = Modifier.weight(1f),
                    textAlign = TextAlign.Center,
                    style = MaterialTheme.typography.labelLarge,
                    color = MousaTextDim,
                )
                IconButton(
                    onClick = { track?.let { Menus.track(it, TrackMenuContext(source = "player")) } },
                    enabled = enabled,
                ) { Icon(Icons.Filled.MoreVert, "More options for this song", tint = MousaText) }
            }

            Spacer(Modifier.height(8.dp))
            Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                Artwork(
                    cover,
                    size = 320.dp,
                    modifier = Modifier.fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(14.dp)).trackSwipe(enabled),
                )
            }
            Spacer(Modifier.height(16.dp))

            Column(Modifier.fillMaxWidth()) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        track?.title ?: if (stopped > 0) "Stopped" else "Nothing playing",
                        style = MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.Bold),
                        color = MousaText,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    if (track != null) {
                        IconButton(onClick = { Menus.pickPlaylist(listOf(track.id)) }) {
                            Icon(Icons.Filled.Add, "Add to playlist", tint = MousaText)
                        }
                    }
                }
                Text(
                    when {
                        track != null -> track.artist.ifBlank { "Unknown" }
                        stopped > 0 -> "$stopped ${if (stopped == 1) "track" else "tracks"} queued — press play to start again"
                        else -> "Pick something from your library"
                    },
                    style = MaterialTheme.typography.bodyLarge,
                    color = MousaTextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (unclaimed) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            "Not playing on any device",
                            color = MousaAccentBright,
                            style = MaterialTheme.typography.bodySmall,
                            modifier = Modifier.weight(1f),
                        )
                        TextButton(onClick = { container.playerSync.command("Listen here") { playHere() } }) { Text("Listen here") }
                    }
                }
                if (elsewhere != null && track != null) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Filled.Speaker, null, tint = MousaAccentBright, modifier = Modifier.size(16.dp))
                        Text(
                            "Playing on ${elsewhere.name.ifBlank { "another device" }}",
                            color = MousaAccentBright,
                            style = MaterialTheme.typography.bodySmall,
                            modifier = Modifier.padding(start = 4.dp).weight(1f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        TextButton(onClick = { container.playerSync.command("Listen here") { playHere() } }) { Text("Listen here") }
                    }
                }
            }

            Slider(
                value = seeking.shown((position.toFloat() / duration).coerceIn(0f, 1f)),
                onValueChange = { seeking.drag(it) },
                onValueChangeFinished = { seeking.release()?.let { PlayerHolder.seek((it * duration).toLong()) } },
                enabled = enabled,
                colors = sliderColors,
            )
            Row(Modifier.fillMaxWidth()) {
                Text(formatDuration(seeking.value?.let { (it * duration).toLong() } ?: position), style = MaterialTheme.typography.bodySmall, color = MousaTextDim, modifier = Modifier.weight(1f))
                Text(formatDuration(player?.durationMs ?: 0L), style = MaterialTheme.typography.bodySmall, color = MousaTextDim)
            }

            Row(Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = androidx.compose.foundation.layout.Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { container.playerSync.command("Shuffle") { setShuffle(player?.shuffle != true) } }) {
                    Icon(Icons.Filled.Shuffle, "Shuffle", tint = if (player?.shuffle == true) MousaAccentBright else MousaText)
                }
                IconButton(onClick = { PlayerHolder.pressPrevious(skip = false) }, enabled = enabled) {
                    Icon(Icons.Filled.SkipPrevious, "Previous", tint = MousaText, modifier = Modifier.size(36.dp))
                }
                PlayPauseButton(
                    playing = player?.isPlaying == true,
                    enabled = canPlay(player),
                    tint = MousaText,
                    iconSize = 56.dp,
                    modifier = Modifier.size(68.dp),
                )
                IconButton(onClick = { PlayerHolder.pressNext() }, enabled = enabled) {
                    Icon(Icons.Filled.SkipNext, "Next", tint = MousaText, modifier = Modifier.size(36.dp))
                }
                val repeat = player?.repeat ?: "off"
                IconButton(onClick = {
                    val next = when (repeat) { "off" -> "all"; "all" -> "one"; else -> "off" }
                    container.playerSync.command("Repeat") { setRepeat(next) }
                }) {
                    Icon(
                        if (repeat == "one") Icons.Filled.RepeatOne else Icons.Filled.Repeat,
                        "Repeat",
                        tint = if (repeat == "off") MousaText else MousaAccentBright,
                    )
                }
            }

            // volume is the account's, shared by every device
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { PlayerHolder.setMuted(player?.muted != true) }) {
                    Icon(
                        if (player?.muted == true) Icons.AutoMirrored.Filled.VolumeOff else Icons.AutoMirrored.Filled.VolumeUp,
                        if (player?.muted == true) "Unmute" else "Mute",
                        tint = MousaText,
                    )
                }
                Slider(
                    value = volume.shown(serverVolume),
                    onValueChange = {
                        volume.drag(it)
                        // heard while dragging on the phone that plays; sent when the finger lifts
                        PlayerHolder.setVolume(it, commit = false)
                    },
                    onValueChangeFinished = { volume.release()?.let { PlayerHolder.setVolume(it, commit = true) } },
                    colors = sliderColors,
                    modifier = Modifier.weight(1f),
                )
            }

            Row(Modifier.fillMaxWidth().padding(bottom = 8.dp), horizontalArrangement = androidx.compose.foundation.layout.Arrangement.SpaceEvenly) {
                IconButton(onClick = { container.playerSync.command("Autoplay") { setAutoplay(player?.autoplay != true) } }) {
                    Icon(Icons.Filled.AutoAwesome, "Autoplay: more songs when the queue runs out", tint = if (player?.autoplay != false) MousaAccentBright else MousaText)
                }
                IconButton(onClick = { showDevices = true }) {
                    Icon(Icons.Filled.Devices, "Devices", tint = if (elsewhere != null) MousaAccentBright else MousaText)
                }
                IconButton(onClick = { navigator.open(Route.Queue) }) {
                    Icon(Icons.AutoMirrored.Filled.QueueMusic, "Queue", tint = MousaText)
                }
            }
        }
    }
    if (showDevices) DevicePickerSheet(onDismiss = { showDevices = false })
}
