@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class, androidx.compose.material3.ExperimentalMaterial3Api::class)

package dev.mousa.automotive.feature.gifts

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Headphones
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RangeSlider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.mousa.automotive.data.NewGift
import dev.mousa.automotive.data.PersonRef
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.feature.friends.Avatar
import dev.mousa.automotive.state.FriendsData
import dev.mousa.automotive.state.GiftsData
import dev.mousa.automotive.ui.Artwork
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaAccentBright
import dev.mousa.automotive.ui.MousaBackground
import dev.mousa.automotive.ui.MousaLine
import dev.mousa.automotive.ui.MousaOnAccent
import dev.mousa.automotive.ui.MousaSurface
import dev.mousa.automotive.ui.MousaSurfaceHigh
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.ToastKind
import dev.mousa.automotive.ui.Toasts
import dev.mousa.automotive.ui.formatDuration
import dev.mousa.automotive.ui.nav.LocalContainer
import dev.mousa.automotive.ui.nav.Route
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.roundToLong

// ---- song gifts ---- "Send a song" (web gift-composer.ts)

/**
 * The composer, full screen: the song (preset from a track's menu, else picked from my
 * library), who it is for (friend chips), the vibe (three theme cards, each playing its own
 * little animation), up to three emoji, a note, and optionally just a part of the song (a
 * range with a listen button, so the part is heard while it is chosen). Preview opens the
 * reveal exactly as the friend will see it; Send is on once there is a song and a person.
 */
@Composable
fun GiftComposer(request: ComposerRequest) {
    val container = LocalContainer.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val reduced = remember { reducedMotion(context) }
    var track by remember { mutableStateOf(request.track) }
    var to by remember { mutableStateOf(request.to) }
    var theme by remember { mutableStateOf(GiftThemes.love) }
    var emojis by remember { mutableStateOf(emptyList<String>()) }
    var note by remember { mutableStateOf("") }
    var partOn by remember { mutableStateOf(false) }
    var sending by remember { mutableStateOf(false) }
    var sent by remember { mutableStateOf(false) }
    var me by remember { mutableStateOf(PersonRef("me", "You")) }
    val friendsOverview by FriendsData.overview.collectAsStateWithLifecycle()
    val friends = friendsOverview?.friends.orEmpty().map { PersonRef(it.id, it.name, it.image) }

    val duration = track?.durationMs ?: 0L
    // a part starts a third of the way in and lasts half a minute until it is moved
    var range by remember(track?.id) {
        mutableStateOf(constrainRange(roundSecond(duration / 3), roundSecond(duration / 3) + 30_000, duration, movedEnd = true))
    }

    LaunchedEffect(Unit) {
        if (FriendsData.overview.value == null) FriendsData.refresh(container)
        runCatching { container.api.me().user }.getOrNull()?.let { me = PersonRef(it.id, it.name.ifBlank { "You" }, it.image) }
    }
    // the reveal (its Preview) handles back first: it is drawn later
    BackHandler { GiftUi.closeComposer() }

    fun wire(): Pair<Long?, Long?> = if (partOn && duration > GiftThemes.MIN_CLIP_MS) wireRange(range, duration) else null to null

    fun preview() {
        val song = track ?: return
        val (start, end) = wire()
        GiftUi.showReveal(
            RevealRequest(
                RevealGift(me, to ?: PersonRef("", "your friend"), song, theme.id, emojis, note.trim(), start, end),
                RevealMode.Preview,
            ),
        )
    }

    fun send() {
        val song = track ?: return
        val person = to ?: return
        val (start, end) = wire()
        rangeProblem(start, end, duration)?.let {
            Toasts.show(it, ToastKind.Error)
            return
        }
        sending = true
        scope.launch {
            runCatching {
                container.api.sendGift(NewGift(person.id, song.id, theme.id, emojis, note.trim(), start, end))
            }.onSuccess {
                GiftAudio.stop()
                sent = true
                GiftsData.refresh(container)
                delay(if (reduced) 500 else 1100)
                Toasts.show("Sent to ${person.name}", ToastKind.Ok)
                GiftUi.closeComposer()
            }.onFailure {
                sending = false
                Toasts.show("Couldn't send it: ${it.message}", ToastKind.Error)
            }
        }
    }

    Box(
        Modifier
            .fillMaxSize()
            .background(MousaBackground)
            .clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) {},
    ) {
        Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing).imePadding()) {
            Row(Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { GiftUi.closeComposer() }) { Icon(Icons.Filled.Close, contentDescription = "Close", tint = MousaText) }
                Text("Send a song", style = MaterialTheme.typography.titleLarge, color = MousaText)
            }
            Column(
                Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp),
            ) {
                Section("Song")
                SongPicker(track, onPick = { track = it; GiftAudio.stop() })

                Section("To")
                FriendChips(friends, to, onPick = { to = it }, onNoFriends = {
                    GiftUi.closeComposer()
                    container.navigator.open(Route.Friends)
                })

                Section("Vibe")
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GiftThemes.order.forEach { t ->
                        ThemeCard(t, emojis, selected = t == theme, animate = !reduced, modifier = Modifier.weight(1f)) { theme = t }
                    }
                }

                Section("Emoji", "${emojis.size}/${GiftThemes.MAX_EMOJIS} · they fly when it opens")
                EmojiPicker(theme, emojis) { emojis = toggleEmoji(emojis, it) }

                Section("Note", "${note.length}/${GiftThemes.MAX_NOTE}")
                OutlinedTextField(
                    value = note,
                    onValueChange = { note = clampNote(it) },
                    minLines = 3,
                    placeholder = { Text("Say something (optional)") },
                    modifier = Modifier.fillMaxWidth(),
                )

                Section("Clip")
                val song = track
                when {
                    song == null -> Text("Pick a song first.", color = MousaTextDim, style = MaterialTheme.typography.bodySmall)
                    duration <= GiftThemes.MIN_CLIP_MS -> Text(
                        if (duration <= 0) "This song's length is unknown: it plays whole." else "This song is short: it plays whole.",
                        color = MousaTextDim,
                        style = MaterialTheme.typography.bodySmall,
                    )
                    else -> ClipPicker(
                        song = song,
                        on = partOn,
                        onToggle = {
                            partOn = it
                            if (!it) GiftAudio.stop()
                        },
                        range = range,
                        onRange = { range = it },
                    )
                }
                Spacer(Modifier.height(24.dp))
            }
            HorizontalDivider(color = MousaLine)
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                OutlinedButton(onClick = { preview() }, enabled = track != null, modifier = Modifier.weight(1f)) {
                    Text("Preview", color = if (track != null) MousaText else MousaTextDim)
                }
                Button(
                    onClick = { send() },
                    enabled = track != null && to != null && !sending,
                    colors = ButtonDefaults.buttonColors(containerColor = theme.toColor, contentColor = Color.White),
                    modifier = Modifier.weight(1.4f),
                ) { Text(if (sending) "Sending…" else "Send 💌", fontWeight = FontWeight.Bold) }
            }
        }
        if (sent) SentFlourish(theme, to?.name.orEmpty(), reduced)
    }
}

private fun roundSecond(ms: Long): Long = (ms / 1000.0).roundToLong() * 1000

@Composable
private fun Section(title: String, trailing: String? = null) {
    Row(Modifier.fillMaxWidth().padding(top = 18.dp, bottom = 8.dp), verticalAlignment = Alignment.Bottom) {
        Text(title, style = MaterialTheme.typography.titleMedium, color = MousaText, modifier = Modifier.weight(1f))
        if (trailing != null) Text(trailing, style = MaterialTheme.typography.bodySmall, color = MousaTextDim)
    }
}

/** The chosen song with "Change", or a search over my library (recent songs while the box is empty). */
@Composable
private fun SongPicker(track: Track?, onPick: (Track?) -> Unit) {
    val container = LocalContainer.current
    if (track != null) {
        Row(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(MousaSurface).padding(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Artwork(container.api.coverUrl(track), 52.dp)
            Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                Text(track.title, color = MousaText, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    listOf(track.artist.ifBlank { "Unknown artist" }, formatDuration(track.durationMs)).joinToString(" · "),
                    color = MousaTextDim,
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            TextButton(onClick = { onPick(null) }) { Text("Change", color = MousaAccentBright) }
        }
        return
    }
    var query by remember { mutableStateOf("") }
    var results by remember { mutableStateOf<List<Track>?>(null) }
    LaunchedEffect(query) {
        if (query.isNotBlank()) delay(250)
        runCatching { container.api.tracks(limit = if (query.isBlank()) 8 else 20, query = query.trim().ifBlank { null }).tracks }
            .onSuccess { found -> results = found.filter { !it.missing } }
    }
    OutlinedTextField(
        value = query,
        onValueChange = { query = it },
        singleLine = true,
        placeholder = { Text("Search your library") },
        leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
        modifier = Modifier.fillMaxWidth(),
    )
    val list = results
    when {
        list == null -> Text("Loading…", color = MousaTextDim, modifier = Modifier.padding(top = 8.dp))
        list.isEmpty() -> Text(
            if (query.isBlank()) "Your library is empty." else "Nothing in your library matches “${query.trim()}”.",
            color = MousaTextDim,
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.padding(top = 8.dp),
        )
        else -> Column(Modifier.padding(top = 6.dp)) {
            if (query.isBlank()) Text("Recently added", color = MousaTextDim, style = MaterialTheme.typography.labelSmall, modifier = Modifier.padding(vertical = 4.dp))
            list.forEach { t ->
                Row(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).clickable { onPick(t) }.padding(vertical = 6.dp, horizontal = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Artwork(container.api.coverUrl(t), 40.dp)
                    Column(Modifier.weight(1f).padding(start = 12.dp)) {
                        Text(t.title, color = MousaText, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(t.artist, color = MousaTextDim, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }
    }
}

@Composable
private fun FriendChips(friends: List<PersonRef>, selected: PersonRef?, onPick: (PersonRef) -> Unit, onNoFriends: () -> Unit) {
    // a preset person who is not (or no longer) a friend still shows: the server says no if it must
    val people = if (selected != null && friends.none { it.id == selected.id }) listOf(selected) + friends else friends
    if (people.isEmpty()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("Songs go to friends. Add one first.", color = MousaTextDim, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
            TextButton(onClick = onNoFriends) { Text("Find friends", color = MousaAccentBright) }
        }
        return
    }
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        people.forEach { p ->
            val on = p.id == selected?.id
            Row(
                Modifier
                    .clip(RoundedCornerShape(50))
                    .background(if (on) MousaAccent else MousaSurfaceHigh)
                    .clickable { onPick(p) }
                    .padding(start = 4.dp, end = 14.dp, top = 4.dp, bottom = 4.dp)
                    .semantics { contentDescription = if (on) "To ${p.name}, chosen" else "To ${p.name}" },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Avatar(p.name, p.image, 28.dp)
                Spacer(Modifier.width(8.dp))
                Text(p.name, color = if (on) MousaOnAccent else MousaText, fontWeight = if (on) FontWeight.SemiBold else FontWeight.Normal)
            }
        }
    }
}

/** A theme to pick: its colours, a live little loop of the emoji, its name and line. */
@Composable
private fun ThemeCard(theme: GiftThemeInfo, emojis: List<String>, selected: Boolean, animate: Boolean, modifier: Modifier, onClick: () -> Unit) {
    Column(
        modifier
            .height(150.dp)
            .clip(RoundedCornerShape(18.dp))
            .background(theme.brush())
            .border(if (selected) 3.dp else 0.dp, if (selected) Color.White else Color.Transparent, RoundedCornerShape(18.dp))
            .graphicsLayer { alpha = if (selected) 1f else 0.72f }
            .clickable(onClick = onClick)
            .padding(10.dp)
            .semantics { contentDescription = "${theme.label}${if (selected) ", chosen" else ""}" },
    ) {
        ThemeSwatchMotion(theme, GiftThemes.particles(theme, emojis), animate, Modifier.fillMaxWidth().height(62.dp))
        Spacer(Modifier.weight(1f))
        Text(theme.glyph, fontSize = 18.sp)
        Text(theme.label, color = Color.White, fontWeight = FontWeight.Bold, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(theme.tagline, color = Color.White.copy(alpha = 0.85f), fontSize = 11.sp, maxLines = 2, overflow = TextOverflow.Ellipsis, lineHeight = 13.sp)
    }
}

/** The picked emoji (tap one to drop it) over the theme's suggestions. */
@Composable
private fun EmojiPicker(theme: GiftThemeInfo, selected: List<String>, onToggle: (String) -> Unit) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        repeat(GiftThemes.MAX_EMOJIS) { i ->
            val emoji = selected.getOrNull(i)
            Box(
                Modifier
                    .size(48.dp)
                    .clip(RoundedCornerShape(14.dp))
                    .background(if (emoji != null) theme.accentColor.copy(alpha = 0.25f) else MousaSurface)
                    .border(1.dp, if (emoji != null) theme.accentColor else MousaLine, RoundedCornerShape(14.dp))
                    .clickable(enabled = emoji != null) { emoji?.let(onToggle) }
                    .semantics { contentDescription = emoji?.let { "Remove $it" } ?: "Empty emoji slot" },
                contentAlignment = Alignment.Center,
            ) { Text(emoji ?: "", fontSize = 24.sp) }
        }
        if (selected.isEmpty()) {
            Text(
                "None picked: ${theme.defaultEmojis.joinToString(" ")} will fly",
                color = MousaTextDim,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(start = 4.dp),
            )
        }
    }
    Spacer(Modifier.height(10.dp))
    val full = selected.size >= GiftThemes.MAX_EMOJIS
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        (selected.filter { it !in theme.suggestions } + theme.suggestions).forEach { emoji ->
            val on = emoji in selected
            Box(
                Modifier
                    .size(42.dp)
                    .clip(CircleShape)
                    .background(if (on) theme.accentColor.copy(alpha = 0.35f) else MousaSurface)
                    .graphicsLayer { alpha = if (full && !on) 0.4f else 1f }
                    .clickable { onToggle(emoji) },
                contentAlignment = Alignment.Center,
            ) { Text(emoji, fontSize = 21.sp) }
        }
    }
}

/**
 * "Play just a part": a range over the song (whole seconds, at least five long) with its own
 * listen button. While listening, letting go of a thumb plays from there: the start from the
 * start, the end from a few seconds before it, so the cut is heard.
 */
@Composable
private fun ClipPicker(song: Track, on: Boolean, onToggle: (Boolean) -> Unit, range: ClipBounds, onRange: (ClipBounds) -> Unit) {
    val context = LocalContext.current
    val container = LocalContainer.current
    val duration = song.durationMs
    var movedEnd by remember { mutableStateOf(false) }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text("Play just a part", color = MousaText)
            Text(
                if (on) "${formatDuration(range.startMs)} – ${formatDuration(range.endMs)} · ${range.lengthMs / 1000} s" else "Otherwise the whole song plays",
                color = MousaTextDim,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        Switch(checked = on, onCheckedChange = onToggle, colors = SwitchDefaults.colors(checkedTrackColor = MousaAccent))
    }
    if (!on) return
    val listening = GiftAudio.trackId == song.id && GiftAudio.status != ClipStatus.Idle && GiftAudio.status != ClipStatus.Paused
    fun listen(fromEnd: Boolean) {
        val start = if (fromEnd) maxOf(range.startMs, range.endMs - 4000) else range.startMs
        GiftAudio.play(context, container, song.id, start, range.endMs, fadeIn = false)
    }
    RangeSlider(
        value = range.startMs.toFloat()..range.endMs.toFloat(),
        onValueChange = { r ->
            val start = roundSecond(r.start.toLong())
            val end = roundSecond(r.endInclusive.toLong())
            movedEnd = end != range.endMs
            onRange(constrainRange(start, end, duration, movedEnd))
        },
        valueRange = 0f..duration.toFloat(),
        onValueChangeFinished = { if (listening) listen(fromEnd = movedEnd) },
        colors = SliderDefaults.colors(thumbColor = MousaAccentBright, activeTrackColor = MousaAccent),
    )
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text("0:00", color = MousaTextDim, style = MaterialTheme.typography.bodySmall)
        Spacer(Modifier.weight(1f))
        OutlinedButton(onClick = { if (listening) GiftAudio.stop() else listen(fromEnd = false) }) {
            Icon(if (listening) Icons.Filled.Pause else Icons.Filled.Headphones, contentDescription = null, tint = MousaText)
            Text(if (listening) "Stop" else "Listen to this part", color = MousaText, modifier = Modifier.padding(start = 6.dp))
        }
        Spacer(Modifier.weight(1f))
        Text(formatDuration(duration), color = MousaTextDim, style = MaterialTheme.typography.bodySmall)
    }
}

/** Sent: the theme's glyph flies off, "Sent to <name>" glows for a moment. */
@Composable
private fun SentFlourish(theme: GiftThemeInfo, name: String, reduced: Boolean) {
    val fly = remember { Animatable(0f) }
    LaunchedEffect(Unit) { fly.animateTo(1f, tween(if (reduced) 300 else 1000, easing = FastOutSlowInEasing)) }
    Box(
        Modifier
            .fillMaxSize()
            .background(Color.Black.copy(alpha = 0.55f))
            .clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) {},
        contentAlignment = Alignment.Center,
    ) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text(
                theme.glyph,
                fontSize = 72.sp,
                modifier = Modifier.graphicsLayer {
                    val p = fly.value
                    if (!reduced) {
                        translationY = -p * p * 420f
                        rotationZ = -12f * p
                        scaleX = 1f + 0.4f * p
                        scaleY = scaleX
                    }
                    alpha = if (reduced) p else (1f - p * p).coerceIn(0f, 1f)
                },
            )
            Text(
                "Sent to $name",
                color = Color.White,
                fontSize = 22.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.graphicsLayer { alpha = (fly.value * 2f).coerceIn(0f, 1f) },
            )
        }
    }
}
