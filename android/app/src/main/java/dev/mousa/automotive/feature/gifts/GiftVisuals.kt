package dev.mousa.automotive.feature.gifts

import android.os.Build
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlurEffect
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.TileMode
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import coil.request.ImageRequest
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sin
import kotlin.random.Random

// ---- song gifts ---- the pieces the reveal, the composer and the thread share: colours, the sealed cover, the particles

val GiftThemeInfo.fromColor: Color get() = Color(from)
val GiftThemeInfo.toColor: Color get() = Color(to)
val GiftThemeInfo.accentColor: Color get() = Color(accent)

/** The theme's gradient, corner to corner. */
fun GiftThemeInfo.brush(): Brush = Brush.linearGradient(listOf(fromColor, toColor))

/** 0..1 → 0..1, fast then gentle. */
internal fun easeOut(t: Float): Float = 1f - (1f - t.coerceIn(0f, 1f)).pow(3)

internal fun easeInOut(t: Float): Float {
    val x = t.coerceIn(0f, 1f)
    return if (x < 0.5f) 4f * x * x * x else 1f - (-2f * x + 2f).pow(3) / 2f
}

/**
 * A cover that can be unrecognisable: [clarity] 0 is a smear of its colours, 1 is the sharp
 * picture. The smear is the image decoded at 10 px and stretched back up (a heavy blur on
 * every Android version), softened further with a RenderEffect blur on Android 12+ where the
 * platform has one. The sharp copy fades in over it (and un-blurs, on 12+), so the blur
 * "melts away" as [clarity] rises. [clarity] is read in the draw phase: animating it does not
 * recompose.
 */
@Composable
fun GiftCover(url: String?, theme: GiftThemeInfo, modifier: Modifier = Modifier, clarity: () -> Float = { 0f }) {
    val context = LocalContext.current
    val density = LocalDensity.current
    val heavy = with(density) { 28.dp.toPx() }
    Box(modifier.background(theme.brush()), contentAlignment = Alignment.Center) {
        if (url == null) {
            Icon(Icons.Filled.MusicNote, contentDescription = null, tint = Color.White.copy(alpha = 0.6f), modifier = Modifier.size(48.dp))
            return@Box
        }
        val tiny = remember(url) { ImageRequest.Builder(context).data(url).size(10).build() }
        AsyncImage(
            model = url,
            contentDescription = null,
            contentScale = ContentScale.Crop,
            modifier = Modifier.fillMaxSize().graphicsLayer {
                val c = clarity()
                alpha = c
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && c < 1f) {
                    val r = heavy * (1f - c)
                    if (r > 0.5f) renderEffect = BlurEffect(r, r, TileMode.Clamp)
                }
            },
        )
        AsyncImage(
            model = tiny,
            contentDescription = null,
            contentScale = ContentScale.Crop,
            filterQuality = FilterQuality.High,
            modifier = Modifier.fillMaxSize().graphicsLayer {
                alpha = 1f - clarity()
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) renderEffect = BlurEffect(heavy, heavy, TileMode.Clamp)
            },
        )
    }
}

/** One flying emoji: where it starts and how it moves, picked once per opening. */
private class Particle(
    val glyph: String,
    val x: Float,
    val angle: Float,
    val speed: Float,
    val delay: Float,
    val span: Float,
    val scale: Float,
    val spin: Float,
)

private fun particlesFor(motion: GiftMotion, glyphs: List<String>, seed: Int, share: Float): List<Particle> {
    val random = Random(seed)
    // love's hearts rise with the sender's emoji among them
    val pool = when (motion) {
        GiftMotion.Rise -> glyphs + listOf("💗", "❤️", "💕").filter { it !in glyphs }.take(if (glyphs.size >= 2) 1 else 2)
        else -> glyphs
    }
    val full = when (motion) {
        GiftMotion.Rise -> 22
        GiftMotion.Burst -> 34
        GiftMotion.Orbit -> 12
    }
    val count = (full * share).toInt().coerceAtLeast(4)
    return List(count) { i ->
        Particle(
            glyph = pool[i % pool.size],
            x = random.nextFloat(),
            angle = when (motion) {
                GiftMotion.Orbit -> (2 * PI * i / count).toFloat()
                else -> (random.nextFloat() * 2 * PI).toFloat()
            },
            speed = 0.55f + random.nextFloat() * 0.45f,
            delay = when (motion) {
                GiftMotion.Rise -> random.nextFloat() * 0.45f
                GiftMotion.Burst -> random.nextFloat() * 0.08f
                GiftMotion.Orbit -> random.nextFloat() * 0.15f
            },
            span = when (motion) {
                GiftMotion.Rise -> 0.5f + random.nextFloat() * 0.1f
                GiftMotion.Burst -> 0.7f + random.nextFloat() * 0.2f
                GiftMotion.Orbit -> 0.85f
            },
            scale = 0.75f + random.nextFloat() * 0.7f,
            spin = (random.nextFloat() - 0.5f) * 2f,
        )
    }
}

/**
 * The theme's animation, with the gift's emoji as its particles (web gift-reveal.ts):
 * [GiftMotion.Rise] floats them up from below with a soft sway, [GiftMotion.Burst] pops them
 * out of the centre like confetti that then falls, [GiftMotion.Orbit] circles them slowly
 * around the centre, widening. [progress] (0..1) is read in the draw phase only.
 */
@Composable
fun EmojiParticles(
    motion: GiftMotion,
    glyphs: List<String>,
    progress: () -> Float,
    modifier: Modifier = Modifier,
    seed: Int = 7,
    glyphSize: Int = 30,
    /** Where bursts and orbits are centred, in px within this box (null: its middle); read while drawing. */
    origin: () -> Offset? = { null },
    /** A share of the full particle count (the composer's small swatches want fewer). */
    share: Float = 1f,
) {
    val particles = remember(motion, glyphs, seed, share) { particlesFor(motion, glyphs.ifEmpty { listOf("✨") }, seed, share) }
    BoxWithConstraints(modifier) {
        val density = LocalDensity.current
        val w = with(density) { maxWidth.toPx() }
        val h = with(density) { maxHeight.toPx() }
        val half = with(density) { (glyphSize * 0.8f).dp.toPx() }
        val box = (glyphSize * 1.6f).dp
        particles.forEach { p ->
            Box(
                Modifier
                    .size(box)
                    .graphicsLayer {
                        val t = ((progress() - p.delay) / p.span).coerceIn(0f, 1f)
                        if (t <= 0f || t >= 1f) {
                            alpha = 0f
                            return@graphicsLayer
                        }
                        val centre = origin()
                        val cx = centre?.x ?: (w / 2f)
                        val cy = centre?.y ?: (h / 2f)
                        val minDim = min(w, h)
                        var s = p.scale
                        when (motion) {
                            GiftMotion.Rise -> {
                                translationX = w * (0.08f + 0.84f * p.x) + sin(t * PI.toFloat() * 2f + p.angle) * w * 0.04f - half
                                translationY = h * 0.92f - easeOut(t) * h * (0.45f + 0.4f * p.speed) - half
                                alpha = sin(t * PI.toFloat()).coerceIn(0f, 1f)
                                s *= 0.7f + 0.4f * t
                                rotationZ = p.spin * 18f * sin(t * PI.toFloat() * 2f)
                            }
                            GiftMotion.Burst -> {
                                val dist = easeOut(t) * p.speed * minDim * 0.6f
                                translationX = cx + cos(p.angle) * dist - half
                                translationY = cy + sin(p.angle) * dist + t * t * h * 0.3f - half
                                alpha = (1f - t.pow(3)).coerceIn(0f, 1f)
                                s *= 0.5f + 0.7f * min(1f, t * 5f)
                                rotationZ = p.spin * 540f * t
                            }
                            GiftMotion.Orbit -> {
                                val a = p.angle + t * PI.toFloat() * 1.1f
                                val r = minDim * (0.18f + 0.32f * easeOut(t)) * (0.85f + 0.3f * p.speed)
                                translationX = cx + cos(a) * r - half
                                translationY = cy + sin(a) * r * 0.9f - half
                                alpha = (sin(t * PI.toFloat()) * 1.4f).coerceIn(0f, 1f)
                                s *= 0.8f + 0.25f * sin(t * PI.toFloat())
                            }
                        }
                        scaleX = s
                        scaleY = s
                    },
                contentAlignment = Alignment.Center,
            ) { Text(p.glyph, fontSize = glyphSize.sp) }
        }
    }
}

/**
 * A theme card's own little loop in the composer: its emoji moving the way the full reveal
 * will (rising, popping, circling). Still when [animate] is off (reduced motion).
 */
@Composable
fun ThemeSwatchMotion(theme: GiftThemeInfo, glyphs: List<String>, animate: Boolean, modifier: Modifier = Modifier) {
    if (!animate) {
        Box(modifier, contentAlignment = Alignment.Center) { Text(glyphs.firstOrNull() ?: theme.glyph, fontSize = 22.sp) }
        return
    }
    val loop = rememberInfiniteTransition(label = "swatch")
    val t by loop.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(2600, easing = LinearEasing), RepeatMode.Restart),
        label = "swatch-t",
    )
    EmojiParticles(theme.motion, glyphs, progress = { t }, modifier = modifier, seed = theme.id.hashCode(), glyphSize = 14, share = 0.45f)
}
