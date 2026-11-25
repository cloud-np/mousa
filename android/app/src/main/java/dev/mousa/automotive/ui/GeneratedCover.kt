package dev.mousa.automotive.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shadow
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import dev.mousa.automotive.ui.nav.LocalContainer
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin

/**
 * A cover drawn from nothing but a title (web/src/cover-gen.ts): a gradient whose colours come
 * from a hash of the title, with the title written on it. The same title always looks the same,
 * here and on the web.
 */
data class GeneratedCoverSpec(
    val hue: Int,
    val hue2: Int,
    /** percent */
    val saturation: Int,
    /** degrees, CSS convention (0 = towards the top, clockwise) */
    val angle: Int,
    /** what is written on it: the title, tidied and cut to what fits */
    val text: String,
)

/** FNV-1a over the UTF-16 code units, as an unsigned 32-bit value (cover-gen.ts hashTitle). */
fun hashTitle(title: String): Long {
    var h = 2166136261L.toInt()
    for (c in title) {
        h = h xor c.code
        h *= 16777619
    }
    return h.toLong() and 0xFFFFFFFFL
}

private const val MAX_TEXT = 44
private val WHITESPACE = Regex("\\s+")

/** The look of a title's cover (cover-gen.ts generatedCover). */
fun generatedCoverSpec(title: String): GeneratedCoverSpec {
    val clean = title.replace(WHITESPACE, " ").trim()
    val h = hashTitle(clean.lowercase())
    val hue = (h % 360).toInt()
    val hue2 = ((hue + 50 + ((h ushr 9) % 70)) % 360).toInt()
    val sat = (55 + ((h ushr 17) % 20)).toInt()
    return GeneratedCoverSpec(
        hue = hue,
        hue2 = hue2,
        saturation = sat,
        angle = (120 + ((h ushr 5) % 60)).toInt(),
        text = if (clean.length > MAX_TEXT) clean.take(MAX_TEXT - 1).trimEnd() + "…" else clean,
    )
}

/** Whether a playlist's `coverUrl` is a picture uploaded to this server (it can be reset), not a source's. */
fun isUploadedCover(coverUrl: String?): Boolean =
    !coverUrl.isNullOrEmpty() && Regex("^/api/playlists/\\d+/cover(\\?|$)").containsMatchIn(coverUrl)

/** The generated cover for [title], [size] square. */
@Composable
fun GeneratedCover(title: String, size: Dp, modifier: Modifier = Modifier) {
    val spec = remember(title) { generatedCoverSpec(title) }
    val from = remember(spec) { Color.hsl(spec.hue.toFloat(), spec.saturation / 100f, 0.42f) }
    val to = remember(spec) { Color.hsl(spec.hue2.toFloat(), spec.saturation / 100f, 0.26f) }
    BoxWithConstraints(
        modifier
            .size(size)
            .clip(RoundedCornerShape(10.dp))
            .drawBehind {
                // a CSS linear-gradient(angle, from, to): the line runs through the centre, long enough to reach the corners
                val rad = Math.toRadians(spec.angle.toDouble())
                val dx = sin(rad).toFloat()
                val dy = -cos(rad).toFloat()
                val half = (abs(this.size.width * dx) + abs(this.size.height * dy)) / 2f
                val c = Offset(this.size.width / 2f, this.size.height / 2f)
                drawRect(Brush.linearGradient(listOf(from, to), c - Offset(dx * half, dy * half), c + Offset(dx * half, dy * half)))
            }
            .padding(size * 0.09f),
        contentAlignment = Alignment.Center,
    ) {
        // font-size: clamp(0px, 11cqw, 30px), container-query width = the whole cover
        val fontSize = (size.value * 0.11f).coerceAtMost(30f)
        if (fontSize >= 6f) {
            Text(
                spec.text,
                style = TextStyle(
                    color = Color.White,
                    fontSize = fontSize.sp,
                    lineHeight = (fontSize * 1.15f).sp,
                    fontWeight = FontWeight.ExtraBold,
                    textAlign = TextAlign.Center,
                    shadow = Shadow(Color.Black.copy(alpha = 0.35f), Offset(0f, 2f), 6f),
                ),
                maxLines = 4,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/**
 * A playlist's or card's picture: [coverUrl] (our own `/api/…` paths get the token, like every
 * API image), else [fallbackUrl] (the first song's art), else the generated cover for [title] —
 * also when the picture fails to load. Never an empty box (web covers.ts coverArt).
 */
@Composable
fun CoverArt(coverUrl: String?, title: String, size: Dp, modifier: Modifier = Modifier, fallbackUrl: String? = null) {
    val api = LocalContainer.current.api
    val url = api.mediaUrl(coverUrl) ?: fallbackUrl
    var failed by remember(url) { mutableStateOf(false) }
    if (url.isNullOrBlank() || failed) {
        GeneratedCover(title, size, modifier)
        return
    }
    AsyncImage(
        model = url,
        contentDescription = null,
        contentScale = ContentScale.Crop,
        onError = { failed = true },
        modifier = modifier.size(size).clip(RoundedCornerShape(10.dp)).background(MousaSurfaceHigh),
    )
}
