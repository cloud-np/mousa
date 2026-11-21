package dev.mousa.automotive.feature.devices

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Computer
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Smartphone
import androidx.compose.material.icons.filled.Speaker
import androidx.compose.material.icons.filled.Tablet
import androidx.compose.material.icons.filled.Tv
import androidx.compose.material.icons.filled.VolumeUp
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.mousa.automotive.data.Device
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.ui.MousaAccentBright
import dev.mousa.automotive.ui.MousaSurface
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.nav.LocalContainer

private fun deviceIcon(name: String): ImageVector {
    val n = name.lowercase()
    return when {
        "ipad" in n || "tablet" in n -> Icons.Filled.Tablet
        "tv" in n -> Icons.Filled.Tv
        "iphone" in n || "phone" in n || "pixel" in n || "android" in n || "galaxy" in n || "app" in n -> Icons.Filled.Smartphone
        else -> Icons.Filled.Computer
    }
}

/**
 * "Connect to a device", after Spotify's: this device at the top ("Listening on" when it is the
 * one that plays), then "Select a device". Picking a device moves playback there, from where it
 * is; this device's name can be changed here.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DevicePickerSheet(onDismiss: () -> Unit) {
    val container = LocalContainer.current
    val player by container.playerSync.state.collectAsStateWithLifecycle()
    val thisId = container.settings.deviceId
    var thisName by remember { mutableStateOf(container.settings.deviceName) }
    var renaming by remember { mutableStateOf(false) }
    var draft by remember { mutableStateOf(thisName) }

    val active = player?.activeDevice
    val playing = player?.track != null && player?.isPlaying == true
    val playingHere = active?.id == thisId
    val others = (player?.devices ?: emptyList()).filter { it.id != thisId }.toMutableList()
    // the device that plays, when it has not shown up in the list (yet): it is listed all the same
    if (active != null && !playingHere && others.none { it.id == active.id }) others.add(0, active)

    fun status(id: String) = when {
        id != active?.id -> ""
        player?.track == null -> "Ready"
        playing -> "Playing"
        else -> "Paused"
    }

    fun pick(device: Device?) {
        onDismiss()
        if (device == null || device.id == thisId) {
            container.playerSync.command("Listen here") { playHere() }
            return
        }
        if (device.id == active?.id) return
        // it starts there, from where this device's audio is if it was the one playing
        val exo = PlayerHolder.current
        val position = if (playingHere && exo != null && exo.mediaItemCount > 0) exo.currentPosition.coerceAtLeast(0L) else null
        container.playerSync.command("Transfer") { transfer(deviceId = device.id, play = true, positionMs = position) }
    }

    fun save() {
        val name = draft.trim()
        if (name.isNotEmpty()) {
            container.settings.deviceName = name
            thisName = container.settings.deviceName
            // the server lists devices by the name their stream gave: a new stream, under the new name
            container.playerSync.restart(forget = false)
            if (playingHere) container.playerSync.command("Rename") { transfer() }
        }
        renaming = false
    }

    @Composable
    fun DeviceRow(device: Device, here: Boolean) {
        val current = device.id == active?.id
        val note = if (here) listOf(if (current) status(device.id) else "", thisName).filter { it.isNotEmpty() }.joinToString(" · ")
        else status(device.id).ifEmpty { "Available" }
        val tint = if (current) MousaAccentBright else MousaText
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Row(
                Modifier.weight(1f).clickable { pick(if (here) null else device) }.padding(horizontal = 16.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(deviceIcon(if (here) thisName else device.name), null, tint = tint, modifier = Modifier.size(24.dp))
                Column(Modifier.weight(1f).padding(start = 16.dp)) {
                    Text(if (here) "This device" else device.name.ifBlank { "Another device" }, color = tint)
                    Text(note, color = MousaTextDim, style = androidx.compose.material3.MaterialTheme.typography.bodySmall)
                }
                if (current) Icon(if (playing) Icons.Filled.VolumeUp else Icons.Filled.Speaker, if (playing) "Playing" else "Paused", tint = MousaAccentBright)
            }
            if (here) IconButton(onClick = { draft = thisName; renaming = true }) {
                Icon(Icons.Filled.Edit, "Rename this device", tint = MousaTextDim)
            }
        }
    }

    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = MousaSurface) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(bottom = 24.dp)) {
            Text("Connect to a device", style = androidx.compose.material3.MaterialTheme.typography.titleLarge, color = MousaText, modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
            Text(if (playingHere) "LISTENING ON" else "THIS DEVICE", style = androidx.compose.material3.MaterialTheme.typography.labelSmall, color = MousaTextDim, modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
            DeviceRow(Device(thisId, thisName), true)
            if (renaming) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(
                        value = draft,
                        onValueChange = { draft = it.take(40) },
                        singleLine = true,
                        label = { Text("This device's name") },
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                        keyboardActions = KeyboardActions(onDone = { save() }),
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(onClick = { save() }) {
                        Icon(Icons.Filled.Check, null, modifier = Modifier.size(18.dp))
                        Text("Save", modifier = Modifier.padding(start = 6.dp))
                    }
                }
            }
            Text("SELECT A DEVICE", style = androidx.compose.material3.MaterialTheme.typography.labelSmall, color = MousaTextDim, modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
            if (others.isEmpty()) {
                Text(
                    "No other devices. Open mousa on another phone or computer signed in to this account and it shows up here.",
                    color = MousaTextDim,
                    style = androidx.compose.material3.MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(horizontal = 16.dp),
                )
            } else others.forEach { DeviceRow(it, false) }
            TextButton(onClick = onDismiss, modifier = Modifier.padding(horizontal = 8.dp, vertical = 8.dp)) { Text("Close") }
        }
    }
}
