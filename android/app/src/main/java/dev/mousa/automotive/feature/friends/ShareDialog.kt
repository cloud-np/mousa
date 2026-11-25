package dev.mousa.automotive.feature.friends

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Group
import androidx.compose.material.icons.filled.Person
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.mousa.automotive.data.Playlist
import dev.mousa.automotive.ui.MousaAccentBright
import dev.mousa.automotive.ui.MousaSurface
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.nav.LocalContainer

// ---- friends & sharing ---- the Share dialog of a playlist of mine (renderShareModal)

/** Who may see [playlist]: three choices, the current one ticked; it stays open on the new choice. */
@Composable
fun ShareDialog(playlist: Playlist, onDismiss: () -> Unit) {
    val container = LocalContainer.current
    val actions = remember(container) { FriendsActions(container) }
    var current by remember(playlist.id) { mutableStateOf(playlist.visibility) }
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = MousaSurface,
        title = { Text("Share “${playlist.name}”", color = MousaText) },
        text = {
            Column {
                Text(
                    "Sharing is read-only: others can play it, follow it and save a copy, never change yours.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MousaTextDim,
                    modifier = Modifier.padding(bottom = 8.dp),
                )
                Visibility.entries.forEach { choice ->
                    val on = choice.wire == current
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clickable { actions.setVisibility(playlist.id, choice.wire) { current = it.visibility } }
                            .padding(vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(
                            when {
                                on -> Icons.Filled.Check
                                choice == Visibility.Private -> Icons.Filled.Close
                                choice == Visibility.Friends -> Icons.Filled.Person
                                else -> Icons.Filled.Group
                            },
                            contentDescription = null,
                            tint = if (on) MousaAccentBright else MousaTextDim,
                        )
                        Spacer(Modifier.width(14.dp))
                        Column {
                            Text(choice.title, color = MousaText, style = MaterialTheme.typography.bodyLarge)
                            Text(choice.sub, color = MousaTextDim, style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("Close", color = MousaTextDim) } },
    )
}
