package dev.mousa.automotive.feature.gifts

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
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
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Replay
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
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
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.unit.Constraints
import kotlin.math.roundToInt
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.mousa.automotive.feature.friends.Avatar
import dev.mousa.automotive.ui.formatDuration
import dev.mousa.automotive.ui.nav.LocalContainer
import kotlinx.coroutines.launch
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin

private enum class Stage { Sealed, Opening, Revealed }

private val Night = Color(0xFF0E0A12)

/**
 * The full-screen opening of a gift (web gift-reveal.ts). Sealed: the theme's card with the
 * cover blurred past recognition, who it is from, the emoji, a big Open. Opening (~2.4 s): the
 * theme's animation with the sender's emoji as particles while the song fades in from the
 * clip's start. Revealed: the sharp cover, title and artist, the note, the clip's progress
 * with play / pause and replay, "Play the whole song" and the reactions. Back or the close
 * button closes it and stops the sound. "Remove animations" turns it all into cross-fades.
 */
@Composable
fun GiftReveal(request: RevealRequest) {
    val context = LocalContext.current
    val container = LocalContainer.current
    val gift = request.gift
    val theme = GiftThemes.of(gift.theme)
    val reduced = remember { reducedMotion(context) }
    val scope = rememberCoroutineScope()
    var stage by remember { mutableStateOf(if (request.sealed) Stage.Sealed else Stage.Revealed) }
    val anim = remember { Animatable(if (request.sealed) 0f else 1f) }
    var reaction by remember { mutableStateOf(gift.reaction) }
    val cover = container.api.coverUrl(gift.track)
    val particles = remember(gift) { GiftThemes.particles(theme, gift.emojis) }
    // the card's middle within the layer: confetti bursts from it, family's emoji circle it
    var layerAt by remember { mutableStateOf(Offset.Zero) }
    var cardBounds by remember { mutableStateOf<Rect?>(null) }

    fun startClip() = GiftAudio.play(context, container, gift.track.id, gift.startMs, gift.endMs)

    // a replay was opened by a tap: its sound starts at once
    LaunchedEffect(Unit) { if (!request.sealed) startClip() }
    BackHandler { GiftUi.closeReveal() }

    fun open() {
        if (stage != Stage.Sealed) return
        stage = Stage.Opening
        request.onOpened?.invoke()
        startClip()
        scope.launch {
            anim.animateTo(1f, tween(if (reduced) 450 else 2400, easing = LinearEasing))
            stage = Stage.Revealed
        }
    }

    Box(
        Modifier
            .fillMaxSize()
            .onGloballyPositioned { layerAt = it.positionInRoot() }
            .background(Night)
            .background(
                Brush.verticalGradient(
                    listOf(theme.fromColor.copy(alpha = 0.55f), theme.toColor.copy(alpha = 0.6f), Night.copy(alpha = 0.95f)),
                ),
            )
            // the warm light behind the card: family's sunrise (it rises and spreads as the gift
            // opens), a steady soft halo for the others; drawn here so the scrolling never clips it
            .drawBehind {
                val card = cardBounds ?: return@drawBehind
                val p = anim.value
                val rise = if (theme.motion == GiftMotion.Orbit) easeOut(p) else 0.5f
                val centre = card.center - layerAt + Offset(0f, (1f - rise) * card.height * 0.35f)
                val radius = card.width * (0.6f + 0.45f * rise)
                drawCircle(
                    Brush.radialGradient(
                        listOf(theme.accentColor.copy(alpha = 0.2f + 0.4f * rise), Color.Transparent),
                        center = centre,
                        radius = radius,
                    ),
                    radius = radius,
                    center = centre,
                )
            }
            // nothing underneath takes a tap
            .clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) {},
    ) {
        Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)) {
            TopRow(request, onClose = { GiftUi.closeReveal() })
            BoxWithConstraints(Modifier.fillMaxWidth().weight(1f)) {
                val cardSize = min(maxWidth.value * 0.72f, 300f).dp
                // once open the card makes room for the note and the controls
                val openSize = min(maxWidth.value * 0.5f, 210f).dp
                Column(
                    Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Spacer(Modifier.height(20.dp))
                    Box(Modifier.onGloballyPositioned { cardBounds = it.boundsInRoot() }) {
                        GiftCard(gift, theme, cover, cardSize, openSize, anim::value, reduced, onTap = { open() })
                    }
                    Spacer(Modifier.height(22.dp))
                    if (stage == Stage.Sealed) {
                        SealedInfo(request, theme, onOpen = { open() })
                    } else {
                        Column(
                            Modifier.fillMaxWidth().graphicsLayer { alpha = ((anim.value - 0.55f) / 0.45f).coerceIn(0f, 1f) },
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            RevealedInfo(
                                request = request,
                                theme = theme,
                                reaction = reaction,
                                onReact = { emoji ->
                                    reaction = emoji
                                    request.onReact?.invoke(emoji)
                                },
                                onReplay = { startClip() },
                            )
                        }
                    }
                    Spacer(Modifier.height(24.dp))
                }
            }
        }
        if (!reduced && stage == Stage.Opening) {
            EmojiParticles(theme.motion, particles, progress = anim::value, modifier = Modifier.fillMaxSize(), seed = gift.track.id.toInt(), glyphSize = 32,
                origin = { cardBounds?.let { it.center - layerAt } },
            )
        }
    }
}

@Composable
private fun TopRow(request: RevealRequest, onClose: () -> Unit) {
    if (request.mode == RevealMode.Preview) {
        Row(
            Modifier
                .fillMaxWidth()
                .background(Color.Black.copy(alpha = 0.35f))
                .padding(start = 16.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                "Preview — this is what ${request.gift.to.name} will see",
                color = Color.White,
                fontSize = 13.sp,
                modifier = Modifier.weight(1f),
            )
            TextButton(onClick = onClose) { Text("Back to editing", color = Color.White, fontWeight = FontWeight.SemiBold) }
        }
        return
    }
    Row(Modifier.fillMaxWidth().padding(4.dp), horizontalArrangement = Arrangement.End) {
        IconButton(onClick = onClose) { Icon(Icons.Filled.Close, contentDescription = "Close", tint = Color.White) }
    }
}

/**
 * The card itself, both faces. love: the blur melts off the cover as the hearts rise;
 * friends: the card flips over to the sharp cover; family: the cover slowly comes out of the
 * blur in the sunrise. [progress] is the opening's 0..1, read while drawing.
 */
@Composable
private fun GiftCard(
    gift: RevealGift,
    theme: GiftThemeInfo,
    cover: String?,
    size: Dp,
    openSize: Dp,
    progress: () -> Float,
    reduced: Boolean,
    onTap: () -> Unit,
) {
    val flip = theme.motion == GiftMotion.Burst && !reduced
    // the flip turns the card over in the first half; past 90° the sharp face shows
    fun turned(): Float = if (flip) 180f * easeInOut(progress() / 0.5f) else 0f
    fun clarity(): Float = when {
        reduced -> progress()
        flip -> if (turned() > 90f) 1f else 0f
        theme.motion == GiftMotion.Orbit -> easeInOut((progress() - 0.15f) / 0.85f)
        else -> easeOut(progress() / 0.85f)
    }
    fun seal(): Float = when {
        flip -> if (turned() > 90f) 0f else 1f
        else -> (1f - progress() * 2.2f).coerceIn(0f, 1f)
    }
    Box(
        Modifier
            // shrinks to [openSize] over the opening's last part (measured, not recomposed, per frame)
            .layout { measurable, _ ->
                val shrink = easeInOut((progress() - 0.62f) / 0.38f)
                val side = (size.toPx() + (openSize.toPx() - size.toPx()) * shrink).roundToInt()
                val placeable = measurable.measure(Constraints.fixed(side, side))
                layout(side, side) { placeable.place(0, 0) }
            }
            .graphicsLayer {
                val p = progress()
                val angle = turned()
                rotationY = if (angle > 90f) angle - 180f else angle
                cameraDistance = 14f * density
                val pop = if (reduced) 0f else if (flip) 0.08f * sin(PI.toFloat() * (p / 0.5f).coerceIn(0f, 1f)) else 0.04f * sin(PI.toFloat() * p)
                scaleX = 1f + pop
                scaleY = 1f + pop
            }
            .clip(RoundedCornerShape(26.dp))
            .border(1.dp, Color.White.copy(alpha = 0.18f), RoundedCornerShape(26.dp))
            .clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) { onTap() }
            .semantics { contentDescription = "A song from ${gift.from.name}" },
    ) {
        GiftCover(cover, theme, Modifier.fillMaxSize(), clarity = { clarity() })
        // the sealed face: the theme's colours over the smear, its glyph as the seal, the emoji
        Box(Modifier.fillMaxSize().graphicsLayer { alpha = seal() * 0.55f }.background(theme.brush()))
        Column(
            Modifier.fillMaxSize().graphicsLayer { alpha = seal() },
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Box(
                Modifier
                    .size(size * 0.36f)
                    .clip(CircleShape)
                    .background(Color.White.copy(alpha = 0.92f)),
                contentAlignment = Alignment.Center,
            ) { Text(theme.glyph, fontSize = (size.value * 0.17f).sp) }
            if (gift.emojis.isNotEmpty()) {
                Spacer(Modifier.height(14.dp))
                Text(gift.emojis.joinToString("  "), fontSize = 26.sp)
            }
        }
    }
}

@Composable
private fun SealedInfo(request: RevealRequest, theme: GiftThemeInfo, onOpen: () -> Unit) {
    val gift = request.gift
    Text(theme.label.uppercase(), color = Color.White.copy(alpha = 0.75f), fontSize = 12.sp, letterSpacing = 1.6.sp, fontWeight = FontWeight.SemiBold)
    Spacer(Modifier.height(10.dp))
    Row(verticalAlignment = Alignment.CenterVertically) {
        Avatar(gift.from.name, gift.from.image, 40.dp)
        Spacer(Modifier.width(12.dp))
        Text(
            "From ${gift.from.name}",
            color = Color.White,
            fontSize = 28.sp,
            fontWeight = FontWeight.Bold,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
    Spacer(Modifier.height(8.dp))
    Text(
        if (gift.note.isNotBlank()) "There's a note inside" else "A song, just for you",
        color = Color.White.copy(alpha = 0.8f),
        fontSize = 15.sp,
    )
    Spacer(Modifier.height(26.dp))
    Button(
        onClick = onOpen,
        colors = ButtonDefaults.buttonColors(containerColor = Color.White, contentColor = theme.toColor),
        shape = RoundedCornerShape(50),
        modifier = Modifier.fillMaxWidth(0.7f).heightIn(min = 58.dp),
    ) { Text("Open", fontSize = 20.sp, fontWeight = FontWeight.Bold) }
}

@Composable
private fun RevealedInfo(
    request: RevealRequest,
    theme: GiftThemeInfo,
    reaction: String?,
    onReact: (String?) -> Unit,
    onReplay: () -> Unit,
) {
    val gift = request.gift
    val track = gift.track
    val bounds = clipBounds(gift.startMs, gift.endMs, track.durationMs)
    val clip = clipLabel(gift.startMs, gift.endMs, track.durationMs)
    val mine = request.mode == RevealMode.Replay && request.onReact == null

    Text(track.title, color = Color.White, fontSize = 24.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis)
    Text(track.artist.ifBlank { "Unknown artist" }, color = Color.White.copy(alpha = 0.78f), fontSize = 16.sp, textAlign = TextAlign.Center, maxLines = 1, overflow = TextOverflow.Ellipsis)
    Spacer(Modifier.height(10.dp))
    Row(verticalAlignment = Alignment.CenterVertically) {
        val who = if (mine) gift.to else gift.from
        Avatar(who.name, who.image, 22.dp)
        Spacer(Modifier.width(8.dp))
        Text(if (mine) "You sent this to ${gift.to.name}" else "From ${gift.from.name}", color = Color.White.copy(alpha = 0.85f), fontSize = 14.sp)
    }
    if (gift.note.isNotBlank()) {
        Spacer(Modifier.height(18.dp))
        Text(
            "“${gift.note}”",
            color = Color.White,
            fontSize = 21.sp,
            lineHeight = 29.sp,
            fontFamily = FontFamily.Serif,
            fontStyle = FontStyle.Italic,
            textAlign = TextAlign.Center,
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(18.dp))
                .background(Color.White.copy(alpha = 0.10f))
                .padding(horizontal = 18.dp, vertical = 16.dp),
        )
    }
    Spacer(Modifier.height(20.dp))
    ClipControls(theme, track.id, track.durationMs, bounds, clip, onReplay)
    TextButton(onClick = { request.onPlayFull?.invoke() ?: GiftUi.closeReveal() }, enabled = request.onPlayFull != null) {
        Text("Play the whole song", color = Color.White, fontWeight = FontWeight.SemiBold)
    }
    when {
        request.onReact != null || request.mode == RevealMode.Preview -> {
            Spacer(Modifier.height(10.dp))
            Text(
                if (request.mode == RevealMode.Preview) "${gift.to.name} can react with" else "React",
                color = Color.White.copy(alpha = 0.75f),
                fontSize = 13.sp,
            )
            Spacer(Modifier.height(8.dp))
            ReactionRow(reaction, onReact)
        }
        mine && gift.reaction != null -> {
            Spacer(Modifier.height(10.dp))
            Text("${gift.to.name} reacted ${gift.reaction}", color = Color.White, fontSize = 16.sp)
        }
    }
}

/** The clip's bar with its times, play / pause and replay. */
@Composable
private fun ClipControls(theme: GiftThemeInfo, trackId: Long, durationMs: Long, bounds: ClipBounds, clip: String?, onReplay: () -> Unit) {
    val ours = GiftAudio.trackId == trackId
    val status = if (ours) GiftAudio.status else ClipStatus.Idle
    val position = if (ours) GiftAudio.positionMs else bounds.startMs
    val length = bounds.lengthMs
    val fraction = if (ours) GiftAudio.progress(durationMs) else 0f
    if (clip != null) {
        Text(
            "Part $clip",
            color = Color.White,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            modifier = Modifier.clip(RoundedCornerShape(50)).background(Color.White.copy(alpha = 0.16f)).padding(horizontal = 10.dp, vertical = 4.dp),
        )
        Spacer(Modifier.height(10.dp))
    }
    Box(Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)).background(Color.White.copy(alpha = 0.2f))) {
        Box(Modifier.fillMaxWidth(fraction).height(6.dp).background(Brush.horizontalGradient(listOf(theme.accentColor, Color.White))))
    }
    Row(Modifier.fillMaxWidth().padding(top = 4.dp)) {
        Text(formatDuration((position - bounds.startMs).coerceAtLeast(0L)), color = Color.White.copy(alpha = 0.75f), fontSize = 12.sp)
        Spacer(Modifier.weight(1f))
        Text(if (length > 0) formatDuration(length) else "–:––", color = Color.White.copy(alpha = 0.75f), fontSize = 12.sp)
    }
    Spacer(Modifier.height(6.dp))
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
        IconButton(onClick = onReplay) { Icon(Icons.Filled.Replay, contentDescription = "Play it again", tint = Color.White) }
        Spacer(Modifier.width(18.dp))
        Box(
            Modifier
                .size(64.dp)
                .clip(CircleShape)
                .background(Color.White)
                .clickable { if (ours) GiftAudio.toggle() else onReplay() },
            contentAlignment = Alignment.Center,
        ) {
            when (status) {
                ClipStatus.Loading -> CircularProgressIndicator(color = theme.toColor, strokeWidth = 3.dp, modifier = Modifier.size(28.dp))
                ClipStatus.Playing -> Icon(Icons.Filled.Pause, contentDescription = "Pause", tint = theme.toColor, modifier = Modifier.size(34.dp))
                else -> Icon(Icons.Filled.PlayArrow, contentDescription = "Play", tint = theme.toColor, modifier = Modifier.size(34.dp))
            }
        }
        Spacer(Modifier.width(18.dp))
        // balances the replay button so play / pause sits in the middle
        Spacer(Modifier.size(48.dp))
    }
}

/** The reactions; the picked one is ringed and pops; tapping it again takes it back. */
@Composable
private fun ReactionRow(selected: String?, onReact: (String?) -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        GiftThemes.reactions.forEach { emoji ->
            val on = emoji == selected
            val pop = remember(emoji) { Animatable(1f) }
            val scope = rememberCoroutineScope()
            Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
                Box(
                    Modifier
                        .size(42.dp)
                        .graphicsLayer {
                            scaleX = pop.value
                            scaleY = pop.value
                        }
                        .clip(CircleShape)
                        .background(if (on) Color.White.copy(alpha = 0.32f) else Color.Transparent)
                        .border(if (on) 2.dp else 0.dp, if (on) Color.White else Color.Transparent, CircleShape)
                        .clickable {
                            val next = if (on) null else emoji
                            onReact(next)
                            if (next != null) {
                                scope.launch {
                                    pop.snapTo(0.6f)
                                    pop.animateTo(1f, spring(dampingRatio = Spring.DampingRatioMediumBouncy, stiffness = Spring.StiffnessMediumLow))
                                }
                            }
                        }
                        .semantics { contentDescription = if (on) "Take back $emoji" else "React $emoji" },
                    contentAlignment = Alignment.Center,
                ) { Text(emoji, fontSize = 21.sp) }
            }
        }
    }
}
