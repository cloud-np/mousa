package dev.mousa.automotive.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

val MousaBackground = Color(0xFF0B0B0D)
val MousaSurface = Color(0xFF121215)
val MousaSurfaceHigh = Color(0xFF1B1B20)
val MousaLine = Color(0xFF26262C)
val MousaAccent = Color(0xFF1DB954)
val MousaAccentBright = Color(0xFF1ED760)
val MousaOnAccent = Color(0xFF05230F)
val MousaText = Color(0xFFF2F2F4)
val MousaTextDim = Color(0xFFA5A5AD)
val MousaDanger = Color(0xFFE5484D)

private val colors = darkColorScheme(
    primary = MousaAccent,
    onPrimary = MousaOnAccent,
    primaryContainer = MousaAccent,
    onPrimaryContainer = MousaOnAccent,
    secondary = MousaTextDim,
    onSecondary = MousaBackground,
    background = MousaBackground,
    onBackground = MousaText,
    surface = MousaSurface,
    onSurface = MousaText,
    surfaceVariant = MousaSurfaceHigh,
    onSurfaceVariant = MousaTextDim,
    outline = MousaLine,
    error = MousaDanger,
)

/**
 * Car screens are viewed at a glance from across a cabin: everything is a size
 * bigger than a phone UI and contrasts are pushed up.
 */
private val typography = Typography(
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

@Composable
fun MousaTheme(content: @Composable () -> Unit) {
    // Automotive is always dark; isSystemInDarkTheme() kept only to make the intent clear.
    @Suppress("UNUSED_EXPRESSION")
    isSystemInDarkTheme()
    MaterialTheme(
        colorScheme = colors,
        typography = typography,
        content = content,
    )
}

/** Shared spacing so every screen lines up on a car display. */
object Dims {
    val gutter = 28.dp
    val rowHeight = 76.dp
    val artSmall = 56.dp
    val artMedium = 72.dp
    val artLarge = 200.dp
    val navWidth = 190.dp
}
