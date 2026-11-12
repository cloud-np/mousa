package dev.mousa.automotive.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import dev.mousa.automotive.feature.theme.ThemeBackdrop

/**
 * The account's background image, under everything, as web/src/theme.ts + styles.css paint it:
 * at the theme's strength and blur, faded "bottom" (top to 95 %), "vignette" (centre out) or "even".
 */
@Composable
fun ThemeBackdropLayer(modifier: Modifier = Modifier) {
    val image = ThemeColors.backgroundImage ?: return
    val strength = ThemeBackdrop.strength.coerceIn(0f, 1f)
    val blurPx = ThemeBackdrop.blurPx
    val fade = ThemeBackdrop.fade
    Box(
        modifier
            .fillMaxSize()
            .graphicsLayer {
                compositingStrategy = CompositingStrategy.Offscreen
                alpha = strength
            }
            .drawWithContent {
                drawContent()
                val mask = when (fade) {
                    "bottom" -> Brush.verticalGradient(
                        0f to Color.Black,
                        0.5f to Color.Black.copy(alpha = 0.6f),
                        0.95f to Color.Transparent,
                    )
                    "vignette" -> Brush.radialGradient(
                        0.3f to Color.Black,
                        0.8f to Color.Transparent,
                        center = Offset(size.width / 2f, size.height / 2f),
                        radius = kotlin.math.hypot(size.width, size.height) / 2f,
                    )
                    else -> null
                }
                if (mask != null) drawRect(mask, blendMode = BlendMode.DstIn)
            },
    ) {
        AsyncImage(
            model = image,
            contentDescription = null,
            contentScale = ContentScale.Crop,
            modifier = Modifier.fillMaxSize().let { if (blurPx > 0f) it.blur(blurPx.dp) else it },
        )
    }
}
