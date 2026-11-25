package dev.mousa.automotive.feature.gifts

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.mousa.automotive.data.Gift
import dev.mousa.automotive.feature.friends.Avatar
import dev.mousa.automotive.state.GiftsData
import dev.mousa.automotive.ui.nav.LocalContainer
import kotlinx.coroutines.delay
import kotlin.math.sin

// ---- song gifts ---- the layers drawn over the whole app (AppRoot): the composer, the reveal, the banner

/** Drawn once at the root, after the menus; the reveal sits over the composer (its Preview). */
@Composable
fun GiftHost() {
    GiftUi.composer?.let { request -> key(request) { GiftComposer(request) } }
    GiftUi.reveal?.let { request -> key(request) { GiftReveal(request) } }
    GiftBanner()
}

/**
 * "💌 Maria sent you a song": slides in at the top in the gift's colours with Open and Later,
 * and goes by itself after ten seconds (the badge and the Messages list still say it). Open
 * goes straight into the reveal.
 */
@Composable
private fun GiftBanner() {
    val container = LocalContainer.current
    val actions = remember(container) { GiftActions(container) }
    val banner by GiftsData.banner.collectAsStateWithLifecycle()
    // the last one shown, so it can slide out after the flow has gone null
    val shown = remember { mutableListOf<Gift>() }
    banner?.let { shown.clear(); shown.add(it) }
    val gift = shown.firstOrNull()
    val context = LocalContext.current
    val reduced = remember { reducedMotion(context) }

    LaunchedEffect(banner?.id) {
        if (banner == null) return@LaunchedEffect
        delay(10_000)
        GiftsData.dismissBanner()
    }

    Box(Modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))) {
        AnimatedVisibility(
            visible = banner != null && GiftUi.reveal == null,
            enter = if (reduced) fadeIn() else slideInVertically { -it } + fadeIn(),
            exit = if (reduced) fadeOut() else slideOutVertically { -it } + fadeOut(),
            modifier = Modifier.align(Alignment.TopCenter),
        ) {
            if (gift != null) {
                BannerCard(gift, reduced, onOpen = {
                    GiftsData.dismissBanner()
                    actions.open(gift)
                }, onLater = { GiftsData.dismissBanner() })
            }
        }
    }
}

@Composable
private fun BannerCard(gift: Gift, reduced: Boolean, onOpen: () -> Unit, onLater: () -> Unit) {
    val theme = GiftThemes.of(gift.theme)
    Row(
        Modifier
            .padding(horizontal = 12.dp, vertical = 8.dp)
            .widthIn(max = 560.dp)
            .fillMaxWidth()
            .shadow(14.dp, RoundedCornerShape(22.dp))
            .clip(RoundedCornerShape(22.dp))
            .background(theme.brush())
            .clickable { onOpen() }
            .padding(start = 14.dp, end = 8.dp, top = 12.dp, bottom = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(contentAlignment = Alignment.BottomEnd) {
            Avatar(gift.from.name, gift.from.image, 46.dp)
            // the theme's glyph, nodding, on the sender's picture
            val wobble = if (reduced) null else rememberInfiniteTransition(label = "banner").animateFloat(
                initialValue = 0f,
                targetValue = 1f,
                animationSpec = infiniteRepeatable(tween(1400, easing = LinearEasing), RepeatMode.Restart),
                label = "banner-t",
            )
            Box(
                Modifier
                    .size(24.dp)
                    .graphicsLayer {
                        val t = wobble?.value ?: 0f
                        rotationZ = 14f * sin(t * 2f * Math.PI.toFloat())
                    }
                    .clip(CircleShape)
                    .background(Color.White),
                contentAlignment = Alignment.Center,
            ) { Text(theme.glyph, fontSize = 13.sp) }
        }
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Text(
                "${theme.glyph} ${gift.from.name} sent you a song",
                color = Color.White,
                fontWeight = FontWeight.Bold,
                fontSize = 16.sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                listOf(theme.label, gift.emojis.joinToString(" ")).filter { it.isNotBlank() }.joinToString(" · "),
                color = Color.White.copy(alpha = 0.85f),
                fontSize = 13.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        TextButton(onClick = onLater) { Text("Later", color = Color.White) }
        Button(
            onClick = onOpen,
            colors = ButtonDefaults.buttonColors(containerColor = Color.White, contentColor = theme.toColor),
        ) { Text("Open", fontWeight = FontWeight.Bold) }
    }
}
