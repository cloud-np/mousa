package dev.mousa.automotive.ui

import android.app.Activity
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** One color per role; the account theme (web: Theme view) fills these in at runtime. */
data class Palette(
    val background: Color,
    val surface: Color,
    val surfaceHigh: Color,
    val line: Color,
    val accent: Color,
    val accentBright: Color,
    val onAccent: Color,
    val text: Color,
    val textDim: Color,
    val danger: Color,
) {
    companion object {
        val Default = Palette(
            background = Color(0xFF0B0B0D),
            surface = Color(0xFF121215),
            surfaceHigh = Color(0xFF1B1B20),
            line = Color(0xFF26262C),
            accent = Color(0xFF1DB954),
            accentBright = Color(0xFF1ED760),
            onAccent = Color(0xFF05230F),
            text = Color(0xFFF2F2F4),
            textDim = Color(0xFFA5A5AD),
            danger = Color(0xFFE5484D),
        )
    }
}

/** The colors in use. Reads are snapshot-state reads, so the UI follows changes. */
object ThemeColors {
    var palette by mutableStateOf(Palette.Default)

    /** A background image URL the shell draws, faded, behind the content (null: none). */
    var backgroundImage: String? by mutableStateOf(null)
}

val MousaBackground: Color get() = ThemeColors.palette.background
val MousaSurface: Color get() = ThemeColors.palette.surface
val MousaSurfaceHigh: Color get() = ThemeColors.palette.surfaceHigh
val MousaLine: Color get() = ThemeColors.palette.line
val MousaAccent: Color get() = ThemeColors.palette.accent
val MousaAccentBright: Color get() = ThemeColors.palette.accentBright
val MousaOnAccent: Color get() = ThemeColors.palette.onAccent
val MousaText: Color get() = ThemeColors.palette.text
val MousaTextDim: Color get() = ThemeColors.palette.textDim
val MousaDanger: Color get() = ThemeColors.palette.danger

/** A light palette (relative luminance of its background above one half) gets Material's light scheme. */
private fun isLight(p: Palette) = p.background.luminance() > 0.5f

private fun colorsFor(p: Palette): ColorScheme {
    val base = if (isLight(p)) lightColorScheme() else darkColorScheme()
    return base.copy(
        primary = p.accent,
        onPrimary = p.onAccent,
        primaryContainer = p.accent,
        onPrimaryContainer = p.onAccent,
        secondary = p.textDim,
        onSecondary = p.background,
        background = p.background,
        onBackground = p.text,
        surface = p.surface,
        onSurface = p.text,
        surfaceVariant = p.surfaceHigh,
        onSurfaceVariant = p.textDim,
        outline = p.line,
        error = p.danger,
    )
}

/**
 * Car screens are viewed at a glance from across a cabin: everything is a size
 * bigger than a phone UI and contrasts are pushed up.
 */
private val carTypography = Typography(
    displaySmall = TextStyle(fontSize = 34.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.5).sp),
    headlineMedium = TextStyle(fontSize = 28.sp, fontWeight = FontWeight.Bold),
    headlineSmall = TextStyle(fontSize = 23.sp, fontWeight = FontWeight.SemiBold),
    titleLarge = TextStyle(fontSize = 20.sp, fontWeight = FontWeight.SemiBold),
    titleMedium = TextStyle(fontSize = 17.sp, fontWeight = FontWeight.SemiBold),
    bodyLarge = TextStyle(fontSize = 17.sp),
    bodyMedium = TextStyle(fontSize = 15.sp),
    bodySmall = TextStyle(fontSize = 13.sp),
    labelLarge = TextStyle(fontSize = 15.sp, fontWeight = FontWeight.SemiBold),
    labelSmall = TextStyle(fontSize = 12.sp, fontWeight = FontWeight.Medium, letterSpacing = 0.6.sp),
)

/** A phone is held in the hand: the usual Material sizes. */
private val phoneTypography = Typography(
    displaySmall = TextStyle(fontSize = 26.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.3).sp),
    headlineMedium = TextStyle(fontSize = 22.sp, fontWeight = FontWeight.Bold),
    headlineSmall = TextStyle(fontSize = 19.sp, fontWeight = FontWeight.SemiBold),
    titleLarge = TextStyle(fontSize = 18.sp, fontWeight = FontWeight.SemiBold),
    titleMedium = TextStyle(fontSize = 15.sp, fontWeight = FontWeight.SemiBold),
    bodyLarge = TextStyle(fontSize = 15.sp),
    bodyMedium = TextStyle(fontSize = 13.sp),
    bodySmall = TextStyle(fontSize = 12.sp),
    labelLarge = TextStyle(fontSize = 14.sp, fontWeight = FontWeight.SemiBold),
    labelSmall = TextStyle(fontSize = 11.sp, fontWeight = FontWeight.Medium, letterSpacing = 0.5.sp),
)

@Composable
fun MousaTheme(content: @Composable () -> Unit) {
    // the status and navigation bar icons follow the palette: dark icons on a light background
    val view = LocalView.current
    val light = isLight(ThemeColors.palette)
    if (!view.isInEditMode) {
        SideEffect {
            (view.context as? Activity)?.window?.let { window ->
                val controller = WindowCompat.getInsetsController(window, view)
                controller.isAppearanceLightStatusBars = light
                controller.isAppearanceLightNavigationBars = light
            }
        }
    }
    MaterialTheme(
        colorScheme = remember(ThemeColors.palette) { colorsFor(ThemeColors.palette) },
        typography = if (Dims.phone) phoneTypography else carTypography,
        content = content,
    )
}

/**
 * Shared spacing so every screen lines up. [phone] is set once at start (MainActivity):
 * the same APK runs on a car screen (Android Automotive OS) and on a phone.
 */
object Dims {
    var phone = false
    val gutter get() = if (phone) 16.dp else 28.dp
    val rowHeight get() = if (phone) 60.dp else 76.dp
    val artSmall get() = if (phone) 44.dp else 56.dp
    val artMedium get() = if (phone) 44.dp else 72.dp
    val artLarge get() = if (phone) 160.dp else 200.dp
    val navWidth = 190.dp
    val infoLabel get() = if (phone) 120.dp else 190.dp
}
