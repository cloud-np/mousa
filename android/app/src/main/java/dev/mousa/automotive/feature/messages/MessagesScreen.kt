package dev.mousa.automotive.feature.messages

import android.Manifest
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.NotificationsActive
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.mousa.automotive.data.PersonRef
import dev.mousa.automotive.feature.friends.Avatar
import dev.mousa.automotive.feature.gifts.Conversation
import dev.mousa.automotive.feature.gifts.GiftThemes
import dev.mousa.automotive.feature.gifts.GiftUi
import dev.mousa.automotive.feature.gifts.brush
import dev.mousa.automotive.feature.gifts.conversations
import dev.mousa.automotive.feature.gifts.previewLine
import dev.mousa.automotive.feature.gifts.shortWhen
import dev.mousa.automotive.state.FriendsData
import dev.mousa.automotive.state.GiftNotifications
import dev.mousa.automotive.state.GiftsData
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaAccentBright
import dev.mousa.automotive.ui.MousaOnAccent
import dev.mousa.automotive.ui.MousaSurface
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.nav.LocalContainer
import dev.mousa.automotive.ui.nav.LocalNavigator
import dev.mousa.automotive.ui.nav.Route

// ---- song gifts ---- the Messages view: one row per person (web messages view, mobile list)

/**
 * Everyone I have exchanged songs with, latest first, then the friends I have not yet: a
 * picture, the name, a line that never gives away a sealed song, and how many are waiting.
 * A row opens the thread.
 */
@Composable
fun MessagesScreen() {
    val container = LocalContainer.current
    val nav = LocalNavigator.current
    val context = LocalContext.current
    val overview by GiftsData.overview.collectAsStateWithLifecycle()
    val friends by FriendsData.overview.collectAsStateWithLifecycle()
    var askNotifications by remember { mutableStateOf(GiftNotifications.needsPermission(context)) }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        askNotifications = GiftNotifications.needsPermission(context)
    }

    LaunchedEffect(Unit) {
        GiftsData.refresh(container)
        if (FriendsData.overview.value == null) FriendsData.refresh(container)
    }

    val list = remember(overview, friends) {
        conversations(overview?.gifts.orEmpty(), friends?.friends.orEmpty().map { PersonRef(it.id, it.name, it.image) })
    }
    val now = System.currentTimeMillis()

    LazyColumn(
        modifier = Modifier.fillMaxWidth(),
        contentPadding = PaddingValues(horizontal = Dims.gutter, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        if (!Dims.phone) {
            item { Text("Messages", style = MaterialTheme.typography.headlineMedium, color = MousaText, modifier = Modifier.padding(bottom = 8.dp)) }
        }
        item {
            Row(Modifier.fillMaxWidth().padding(bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    "Songs you and your friends send each other",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MousaTextDim,
                    modifier = Modifier.weight(1f),
                )
                TextButton(onClick = { GiftUi.compose() }) { Text("Send a song 💌", color = MousaAccentBright) }
            }
        }
        // offered, never asked unprompted (Android 13+)
        if (askNotifications && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            item {
                Row(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(MousaSurface).padding(12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Filled.NotificationsActive, contentDescription = null, tint = MousaAccentBright)
                    Text(
                        "Get a notification when a friend sends you a song",
                        color = MousaText,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.weight(1f).padding(horizontal = 12.dp),
                    )
                    Button(
                        onClick = { permission.launch(Manifest.permission.POST_NOTIFICATIONS) },
                        colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                    ) { Text("Enable notifications") }
                }
            }
        }
        when {
            overview == null -> item { Text("Loading…", color = MousaTextDim, modifier = Modifier.padding(vertical = 12.dp)) }
            list.isEmpty() -> item {
                Column(Modifier.fillMaxWidth().padding(vertical = 32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text("💌", style = MaterialTheme.typography.displaySmall)
                    Text("No songs yet", style = MaterialTheme.typography.titleMedium, color = MousaText, modifier = Modifier.padding(top = 8.dp))
                    Text(
                        "Send a friend a song from any song's menu (Send to a friend…), or add friends first on the Friends page.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MousaTextDim,
                        modifier = Modifier.padding(top = 6.dp, bottom = 12.dp),
                    )
                    Button(
                        onClick = { nav.open(Route.Friends) },
                        colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                    ) { Text("Friends") }
                }
            }
            else -> items(list, key = { it.person.id }) { conversation ->
                ConversationRow(conversation, now) { nav.open(Route.MessageThread(conversation.person.id, conversation.person.name)) }
            }
        }
        item { Spacer(Modifier.height(16.dp)) }
    }
}

@Composable
private fun ConversationRow(conversation: Conversation, now: Long, onClick: () -> Unit) {
    val waiting = conversation.unopened > 0
    // a sealed song makes the picture glow in its theme's colours
    val sealedTheme = conversation.gifts.firstOrNull { it.incoming && it.sealed }?.let { GiftThemes.of(it.theme) }
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(MousaSurface)
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            if (sealedTheme != null) Modifier.border(3.dp, sealedTheme.brush(), CircleShape).padding(4.dp) else Modifier.padding(0.dp),
        ) { Avatar(conversation.person.name, conversation.person.image, 46.dp) }
        Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
            Text(
                conversation.person.name,
                color = MousaText,
                fontWeight = if (waiting) FontWeight.Bold else FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                previewLine(conversation),
                color = if (waiting) MousaText else MousaTextDim,
                fontWeight = if (waiting) FontWeight.SemiBold else FontWeight.Normal,
                style = MaterialTheme.typography.bodySmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Column(horizontalAlignment = Alignment.End) {
            if (conversation.lastActivity > 0) {
                Text(shortWhen(conversation.lastActivity, now), color = MousaTextDim, style = MaterialTheme.typography.labelSmall)
            }
            if (waiting) {
                Spacer(Modifier.height(4.dp))
                Text(
                    "${conversation.unopened}",
                    color = MousaOnAccent,
                    style = MaterialTheme.typography.labelSmall,
                    modifier = Modifier.clip(CircleShape).background(MousaAccent).padding(horizontal = 8.dp, vertical = 2.dp),
                )
            }
        }
    }
}
