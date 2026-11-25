package dev.mousa.automotive.feature.messages

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.mousa.automotive.data.Gift
import dev.mousa.automotive.data.PersonRef
import dev.mousa.automotive.feature.friends.Avatar
import dev.mousa.automotive.feature.gifts.GiftActions
import dev.mousa.automotive.feature.gifts.GiftCover
import dev.mousa.automotive.feature.gifts.GiftThemes
import dev.mousa.automotive.feature.gifts.GiftUi
import dev.mousa.automotive.feature.gifts.accentColor
import dev.mousa.automotive.feature.gifts.brush
import dev.mousa.automotive.feature.gifts.clipLabel
import dev.mousa.automotive.feature.gifts.dayLabel
import dev.mousa.automotive.feature.gifts.sameDay
import dev.mousa.automotive.feature.gifts.timeOfDay
import dev.mousa.automotive.feature.gifts.toColor
import dev.mousa.automotive.state.FriendsData
import dev.mousa.automotive.state.GiftsData
import dev.mousa.automotive.ui.Artwork
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.MousaDanger
import dev.mousa.automotive.ui.MousaLine
import dev.mousa.automotive.ui.MousaSurface
import dev.mousa.automotive.ui.MousaSurfaceHigh
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.nav.LocalContainer

// ---- song gifts ---- one person's thread: chat bubbles, oldest at the top (room for text messages later)

/**
 * The songs between me and [userId], as a chat: received on the left, sent on the right,
 * day separators, anchored at the newest. A sealed song is its theme's card with the cover
 * blurred and "Tap to open"; an opened one shows the song, its part, the note and the
 * reaction. "Send a song 💌" is always at the bottom while we are friends.
 */
@Composable
fun MessageThreadScreen(userId: String, name: String) {
    val container = LocalContainer.current
    val actions = remember(container) { GiftActions(container) }
    val overview by GiftsData.overview.collectAsStateWithLifecycle()
    val friends by FriendsData.overview.collectAsStateWithLifecycle()
    var unsending by remember { mutableStateOf<Gift?>(null) }

    LaunchedEffect(userId) { GiftsData.refresh(container) }

    // newest first: the list is drawn bottom-up, so the newest sits at the bottom
    val gifts = overview?.gifts.orEmpty().filter { it.other.id == userId }.sortedByDescending { it.createdAt }
    val friend = friends?.friends?.firstOrNull { it.id == userId }
    val isFriend = friends == null || friend != null
    val person = friend?.let { PersonRef(it.id, it.name, it.image) } ?: gifts.firstOrNull()?.other ?: PersonRef(userId, name)
    val now = System.currentTimeMillis()

    Column(Modifier.fillMaxSize()) {
        if (!Dims.phone) {
            Row(Modifier.fillMaxWidth().padding(horizontal = Dims.gutter, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Avatar(person.name, person.image, 40.dp)
                Text(person.name, style = MaterialTheme.typography.headlineSmall, color = MousaText, modifier = Modifier.padding(start = 12.dp))
            }
        }
        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            reverseLayout = true,
            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (overview != null && gifts.isEmpty()) {
                item {
                    Column(Modifier.fillMaxWidth().padding(vertical = 40.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Avatar(person.name, person.image, 64.dp)
                        Text(
                            if (isFriend) "No songs between you yet. Send ${person.name} the first one." else "No songs between you.",
                            color = MousaTextDim,
                            modifier = Modifier.padding(top = 12.dp),
                        )
                    }
                }
            }
            gifts.forEachIndexed { i, gift ->
                item(key = gift.id) {
                    GiftBubble(gift, actions, onUnsend = { unsending = gift })
                }
                val older = gifts.getOrNull(i + 1)
                if (older == null || !sameDay(older.createdAt, gift.createdAt)) {
                    item(key = "day-${gift.id}") { DaySeparator(dayLabel(gift.createdAt, now)) }
                }
            }
        }
        HorizontalDivider(color = MousaLine)
        Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), contentAlignment = Alignment.Center) {
            if (isFriend) {
                Button(
                    onClick = { GiftUi.compose(to = person) },
                    colors = ButtonDefaults.buttonColors(containerColor = GiftThemes.love.toColor, contentColor = Color.White),
                    modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp),
                ) { Text("Send a song 💌", fontWeight = FontWeight.Bold, fontSize = 16.sp) }
            } else {
                Text("You're not friends any more: the songs stay here, new ones can't be sent.", color = MousaTextDim, style = MaterialTheme.typography.bodySmall)
            }
        }
    }

    unsending?.let { gift ->
        AlertDialog(
            onDismissRequest = { unsending = null },
            containerColor = MousaSurface,
            text = { Text("Unsend “${gift.track.title}”? ${gift.to.name} hasn't opened it yet, so it simply disappears for them.", color = MousaText) },
            confirmButton = {
                TextButton(onClick = {
                    unsending = null
                    actions.unsend(gift)
                }) { Text("Unsend", color = MousaDanger) }
            },
            dismissButton = { TextButton(onClick = { unsending = null }) { Text("Cancel", color = MousaTextDim) } },
        )
    }
}

@Composable
private fun DaySeparator(label: String) {
    Box(Modifier.fillMaxWidth().padding(vertical = 4.dp), contentAlignment = Alignment.Center) {
        Text(
            label,
            color = MousaTextDim,
            style = MaterialTheme.typography.labelSmall,
            modifier = Modifier.clip(RoundedCornerShape(50)).background(MousaSurfaceHigh).padding(horizontal = 12.dp, vertical = 4.dp),
        )
    }
}

/** One song in the thread, on its side: sealed for me, or the song with its note and reaction. */
@Composable
private fun GiftBubble(gift: Gift, actions: GiftActions, onUnsend: () -> Unit) {
    val incoming = gift.incoming
    // chat bubbles: the corner nearest the sender's side is the sharp one
    val shape = if (incoming) RoundedCornerShape(22.dp, 22.dp, 22.dp, 6.dp) else RoundedCornerShape(22.dp, 22.dp, 6.dp, 22.dp)
    Column(Modifier.fillMaxWidth(), horizontalAlignment = if (incoming) Alignment.Start else Alignment.End) {
        Box(Modifier.widthIn(max = 300.dp).fillMaxWidth(0.82f)) {
            if (incoming && gift.sealed) SealedBubble(gift, shape) { actions.open(gift) }
            else OpenBubble(gift, shape, actions, onUnsend)
        }
        Text(
            timeOfDay(gift.createdAt),
            color = MousaTextDim,
            style = MaterialTheme.typography.labelSmall,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
        )
    }
}

/** A song for me I haven't opened: the theme's card, the cover a blur, the emoji, "Tap to open". */
@Composable
private fun SealedBubble(gift: Gift, shape: RoundedCornerShape, onOpen: () -> Unit) {
    val container = LocalContainer.current
    val theme = GiftThemes.of(gift.theme)
    Row(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(theme.brush())
            .clickable(onClick = onOpen)
            .padding(12.dp)
            .semantics { contentDescription = "A sealed song from ${gift.from.name}. Tap to open." },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(contentAlignment = Alignment.Center) {
            GiftCover(container.api.coverUrl(gift.track), theme, Modifier.size(72.dp).clip(RoundedCornerShape(14.dp)))
            Box(Modifier.size(34.dp).clip(CircleShape).background(Color.White.copy(alpha = 0.92f)), contentAlignment = Alignment.Center) {
                Text(theme.glyph, fontSize = 17.sp)
            }
        }
        Column(Modifier.weight(1f).padding(start = 12.dp)) {
            Text("${gift.from.name} sent you a song", color = Color.White, fontWeight = FontWeight.Bold, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (gift.emojis.isNotEmpty()) Text(gift.emojis.joinToString(" "), fontSize = 18.sp, modifier = Modifier.padding(top = 2.dp))
            Spacer(Modifier.height(6.dp))
            Text(
                "Tap to open",
                color = theme.toColor,
                fontWeight = FontWeight.Bold,
                fontSize = 13.sp,
                modifier = Modifier.clip(RoundedCornerShape(50)).background(Color.White).padding(horizontal = 12.dp, vertical = 5.dp),
            )
        }
    }
}

/** An opened song (either way), or one I sent that waits: the song, its part, the note, the reaction. */
@Composable
private fun OpenBubble(gift: Gift, shape: RoundedCornerShape, actions: GiftActions, onUnsend: () -> Unit) {
    val container = LocalContainer.current
    val theme = GiftThemes.of(gift.theme)
    var picking by remember { mutableStateOf(false) }
    val clip = clipLabel(gift.startMs, gift.endMs, gift.track.durationMs)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(MousaSurface)
            .clickable { actions.open(gift) },
    ) {
        // the theme's colours along the top: which kind of song it was
        Box(Modifier.fillMaxWidth().height(5.dp).background(theme.brush()))
        Row(Modifier.padding(start = 10.dp, end = 10.dp, top = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            Artwork(container.api.coverUrl(gift.track), 56.dp)
            Column(Modifier.weight(1f).padding(start = 10.dp)) {
                Text(gift.track.title, color = MousaText, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(gift.track.artist.ifBlank { "Unknown artist" }, color = MousaTextDim, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(top = 3.dp)) {
                    Text(theme.glyph + if (gift.emojis.isNotEmpty()) " " + gift.emojis.joinToString("") else "", fontSize = 13.sp)
                    if (clip != null) {
                        Text(
                            clip,
                            color = MousaText,
                            fontSize = 11.sp,
                            modifier = Modifier
                                .padding(start = 6.dp)
                                .clip(RoundedCornerShape(50))
                                .background(theme.accentColor.copy(alpha = 0.22f))
                                .padding(horizontal = 7.dp, vertical = 2.dp),
                        )
                    }
                }
            }
        }
        if (gift.note.isNotBlank()) {
            Text(
                "“${gift.note}”",
                color = MousaText,
                fontFamily = FontFamily.Serif,
                fontStyle = FontStyle.Italic,
                fontSize = 15.sp,
                lineHeight = 21.sp,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
            )
        }
        Row(
            Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp, bottom = 6.dp, top = if (gift.note.isBlank()) 6.dp else 0.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            when {
                gift.incoming -> {
                    Text("Opened", color = MousaTextDim, style = MaterialTheme.typography.labelSmall, modifier = Modifier.weight(1f))
                    ReactionChip(gift.reaction, label = if (gift.reaction == null) "React" else null) { picking = !picking }
                }
                gift.sealed -> {
                    Text("Delivered · not opened yet", color = MousaTextDim, style = MaterialTheme.typography.labelSmall, modifier = Modifier.weight(1f))
                    TextButton(onClick = onUnsend) { Text("Unsend", color = MousaDanger) }
                }
                else -> {
                    Text("Opened by ${gift.to.name}", color = MousaTextDim, style = MaterialTheme.typography.labelSmall, modifier = Modifier.weight(1f))
                    gift.reaction?.let { ReactionChip(it, label = null, onClick = null) }
                }
            }
        }
        AnimatedVisibility(visible = picking && gift.incoming) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 4.dp)) {
                GiftThemes.reactions.forEach { emoji ->
                    val on = emoji == gift.reaction
                    Box(
                        Modifier
                            .weight(1f)
                            .clip(CircleShape)
                            .background(if (on) MousaSurfaceHigh else Color.Transparent)
                            .clickable {
                                picking = false
                                actions.react(gift.id, if (on) null else emoji)
                            }
                            .padding(vertical = 6.dp)
                            .semantics { contentDescription = if (on) "Take back $emoji" else "React $emoji" },
                        contentAlignment = Alignment.Center,
                    ) { Text(emoji, fontSize = 20.sp) }
                }
            }
        }
    }
}

@Composable
private fun ReactionChip(emoji: String?, label: String?, onClick: (() -> Unit)?) {
    Row(
        Modifier
            .padding(end = 6.dp)
            .clip(RoundedCornerShape(50))
            .background(MousaSurfaceHigh)
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(horizontal = 10.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (emoji != null) Text(emoji, fontSize = 16.sp)
        if (label != null) {
            if (emoji != null) Spacer(Modifier.width(4.dp))
            Text(label, color = MousaText, style = MaterialTheme.typography.labelSmall)
        }
    }
}
