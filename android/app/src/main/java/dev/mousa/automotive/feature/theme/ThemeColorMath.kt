package dev.mousa.automotive.feature.theme

import androidx.compose.ui.graphics.Color
import dev.mousa.automotive.data.ThemeColors
import dev.mousa.automotive.ui.Palette
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt

/** Port of web/src/theme-colors.ts: the arithmetic that makes a whole scheme from a few colours ("#rrggbb"). */

private val HEX = Regex("^#[0-9a-fA-F]{6}$")

fun isHex(value: String): Boolean = HEX.matches(value)

private fun toRgb(hex: String): DoubleArray {
    val n = hex.substring(1).toInt(16)
    return doubleArrayOf(((n shr 16) and 255).toDouble(), ((n shr 8) and 255).toDouble(), (n and 255).toDouble())
}

private fun toHex(rgb: DoubleArray): String {
    fun part(v: Double) = max(0.0, min(255.0, v)).roundToInt().toString(16).padStart(2, '0')
    return "#${part(rgb[0])}${part(rgb[1])}${part(rgb[2])}"
}

/** `amount` of the way from one colour to the other. */
fun mix(from: String, to: String, amount: Double): String {
    val a = toRgb(from)
    val b = toRgb(to)
    return toHex(DoubleArray(3) { a[it] + (b[it] - a[it]) * amount })
}

fun luminance(hex: String): Double {
    val c = toRgb(hex).map {
        val v = it / 255
        if (v <= 0.03928) v / 12.92 else ((v + 0.055) / 1.055).pow(2.4)
    }
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}

fun isLight(bg: String): Boolean = luminance(bg) > 0.4

private fun toHsl(hex: String): DoubleArray {
    val (r, g, b) = toRgb(hex).map { it / 255 }
    val mx = max(r, max(g, b))
    val mn = min(r, min(g, b))
    val l = (mx + mn) / 2
    if (mx == mn) return doubleArrayOf(0.0, 0.0, l)
    val d = mx - mn
    val s = if (l > 0.5) d / (2 - mx - mn) else d / (mx + mn)
    val h = when (mx) {
        r -> (g - b) / d + (if (g < b) 6 else 0)
        g -> (b - r) / d + 2
        else -> (r - g) / d + 4
    }
    return doubleArrayOf(h / 6, s, l)
}

private fun fromHsl(h: Double, s: Double, l: Double): String {
    if (s == 0.0) return toHex(doubleArrayOf(l * 255, l * 255, l * 255))
    val q = if (l < 0.5) l * (1 + s) else l + s - l * s
    val p = 2 * l - q
    fun channel(t: Double): Double {
        val u = if (t < 0) t + 1 else if (t > 1) t - 1 else t
        return when {
            u < 1.0 / 6 -> p + (q - p) * 6 * u
            u < 1.0 / 2 -> q
            u < 2.0 / 3 -> p + (q - p) * (2.0 / 3 - u) * 6
            else -> p
        }
    }
    return toHex(doubleArrayOf(channel(h + 1.0 / 3) * 255, channel(h) * 255, channel(h - 1.0 / 3) * 255))
}

/** The accent under the pointer: a little brighter on a dark background, a little deeper on a light one. */
fun accentStrong(accent: String, bg: String): String {
    val (h, s, l) = toHsl(accent)
    return fromHsl(h, min(1.0, s + 0.03), max(0.0, min(1.0, l + if (isLight(bg)) -0.06 else 0.06)))
}

/** Text and icons on the accent. */
fun onAccent(accent: String): String =
    if (luminance(accent) > 0.25) mix(accent, "#000000", 0.85) else "#ffffff"

/** The panels, the lines and the dim text of a scheme, mixed from its background and text. */
fun surfacesFrom(colors: ThemeColors): ThemeColors = colors.copy(
    bgSoft = mix(colors.bg, colors.text, 0.035),
    bgRaised = mix(colors.bg, colors.text, 0.055),
    bgHover = mix(colors.bg, colors.text, 0.085),
    line = mix(colors.bg, colors.text, 0.12),
    textDim = mix(colors.text, colors.bg, if (isLight(colors.bg)) 0.28 else 0.35),
)

/** A whole scheme from three colours. */
fun scheme(bg: String, text: String, accent: String): ThemeColors {
    val light = isLight(bg)
    return surfacesFrom(
        ThemeColors(
            bg = bg, text = text, accent = accent,
            danger = if (light) "#d4343a" else "#e5484d",
            warn = if (light) "#a86400" else "#f5a524",
        ),
    )
}

data class Preset(val id: String, val name: String, val colors: ThemeColors)

val DEFAULT_COLORS = ThemeColors()

val PRESETS = listOf(
    Preset("mousa", "mousa", DEFAULT_COLORS),
    Preset("oled", "OLED black", scheme("#000000", "#ffffff", "#1ed760")),
    Preset("midnight", "Midnight", scheme("#0a0f1f", "#e8ecf8", "#5b8cff")),
    Preset("grape", "Grape", scheme("#120d1a", "#f1ecf8", "#a974ff")),
    Preset("rose", "Rose", scheme("#160b11", "#f8ecf1", "#ff5c8a")),
    Preset("ember", "Ember", scheme("#140d0a", "#f6eee9", "#ff7a3d")),
    Preset("ocean", "Ocean", scheme("#061416", "#e6f4f4", "#22c3b5")),
    Preset("daylight", "Daylight", scheme("#f6f6f4", "#17171a", "#15803d")),
    Preset("sand", "Sand", scheme("#f3ece2", "#2b2118", "#b9512a")),
)

data class ColorField(val key: String, val name: String, val hint: String)

val COLOR_FIELDS = listOf(
    ColorField("bg", "Background", "Behind everything"),
    ColorField("bgSoft", "Panels", "Sidebar, player bar, queue"),
    ColorField("bgRaised", "Raised", "Fields, buttons, dialogs"),
    ColorField("bgHover", "Hover", "Under the pointer"),
    ColorField("line", "Lines", "Borders and dividers"),
    ColorField("text", "Text", "Titles and labels"),
    ColorField("textDim", "Dim text", "Artists, notes, times"),
    ColorField("accent", "Accent", "Play, the song playing, links"),
    ColorField("danger", "Danger", "Delete, errors"),
    ColorField("warn", "Warning", "Notices"),
)

fun ThemeColors.get(key: String): String = when (key) {
    "bg" -> bg; "bgSoft" -> bgSoft; "bgRaised" -> bgRaised; "bgHover" -> bgHover; "line" -> line
    "text" -> text; "textDim" -> textDim; "accent" -> accent; "danger" -> danger; else -> warn
}

fun ThemeColors.with(key: String, value: String): ThemeColors = when (key) {
    "bg" -> copy(bg = value); "bgSoft" -> copy(bgSoft = value); "bgRaised" -> copy(bgRaised = value)
    "bgHover" -> copy(bgHover = value); "line" -> copy(line = value); "text" -> copy(text = value)
    "textDim" -> copy(textDim = value); "accent" -> copy(accent = value); "danger" -> copy(danger = value)
    else -> copy(warn = value)
}

fun parseColor(hex: String): Color {
    val n = hex.substring(1).toLong(16)
    return Color(0xFF000000L or n)
}

fun ThemeColors.isValid(): Boolean = COLOR_FIELDS.all { isHex(get(it.key)) }

/** The runtime palette the shell draws with, from an account scheme. */
fun paletteOf(c: ThemeColors): Palette = Palette(
    background = parseColor(c.bg),
    surface = parseColor(c.bgSoft),
    surfaceHigh = parseColor(c.bgRaised),
    line = parseColor(c.line),
    accent = parseColor(c.accent),
    accentBright = parseColor(accentStrong(c.accent, c.bg)),
    onAccent = parseColor(onAccent(c.accent)),
    text = parseColor(c.text),
    textDim = parseColor(c.textDim),
    danger = parseColor(c.danger),
)
