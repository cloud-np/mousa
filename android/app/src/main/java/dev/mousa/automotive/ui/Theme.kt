package dev.mousa.automotive.ui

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
    MaterialTheme(
        colorScheme = colors,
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
