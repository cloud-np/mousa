package dev.mousa.automotive.feature.nowplaying

import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import dev.mousa.automotive.ui.nav.LocalContainer
import kotlinx.coroutines.launch

/**
 * A sideways swipe across the song changes it, as on the web: left is next, right is
 * previous (always the previous song, never a restart: that song is what slid into view).
 */
@Composable
fun Modifier.trackSwipe(enabled: Boolean = true): Modifier {
    val container = LocalContainer.current
    val scope = rememberCoroutineScope()
    val offset = remember { Animatable(0f) }
    val threshold = with(LocalDensity.current) { 72.dp.toPx() }
    return this
        .graphicsLayer { translationX = offset.value; alpha = 1f - (kotlin.math.abs(offset.value) / (threshold * 6)).coerceIn(0f, 0.5f) }
        .pointerInput(enabled) {
            if (!enabled) return@pointerInput
            detectHorizontalDragGestures(
                onDragEnd = {
                    val dx = offset.value
                    scope.launch {
                        if (dx <= -threshold) container.playerSync.command("Next") { next() }
                        else if (dx >= threshold) container.playerSync.command("Previous") { previous(skip = true) }
                        offset.animateTo(0f)
                    }
                },
                onDragCancel = { scope.launch { offset.animateTo(0f) } },
                onHorizontalDrag = { change, delta ->
                    change.consume()
                    scope.launch { offset.snapTo(offset.value + delta) }
                },
            )
        }
}
