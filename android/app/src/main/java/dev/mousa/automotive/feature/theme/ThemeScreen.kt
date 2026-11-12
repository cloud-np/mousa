package dev.mousa.automotive.feature.theme

import android.graphics.Color.HSVToColor
import android.graphics.Color.colorToHSV
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AddPhotoAlternate
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import dev.mousa.automotive.data.ThemeColors
import dev.mousa.automotive.offline.Offline
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaDanger
import dev.mousa.automotive.ui.MousaLine
import dev.mousa.automotive.ui.MousaOnAccent
import dev.mousa.automotive.ui.MousaSurface
import dev.mousa.automotive.ui.MousaSurfaceHigh
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.ScreenHeader
import dev.mousa.automotive.ui.SectionHeader
import androidx.compose.runtime.collectAsState

private val FADES = listOf(
    "bottom" to "Fade towards the bottom",
    "vignette" to "Fade at the edges",
    "even" to "Even all over",
)

private val MAIN_COLORS = listOf("bg", "text", "accent")
private const val MAX_BACKGROUNDS = 12

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ThemeScreen() {
    val theme = ThemeStore.theme
    val background = theme.background
    val images = ThemeStore.backgrounds
    val reachable by Offline.serverReachable.collectAsState()
    val context = LocalContext.current
    var picking by remember { mutableStateOf<Pair<String, Boolean>?>(null) }
    var deleting by remember { mutableStateOf<String?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) ThemeStore.upload(context.contentResolver, uri)
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = Dims.gutter),
    ) {
        ScreenHeader(
            title = "Theme",
            subtitle = "Colours and a background for your account — they follow you to every device.",
        ) {
            if (ThemeStore.status.isNotEmpty()) {
                Text(ThemeStore.status, style = MaterialTheme.typography.bodySmall, color = MousaTextDim, modifier = Modifier.weight(1f, fill = false))
            }
            OutlinedButton(onClick = {
                ThemeStore.edit { it.copy(preset = "mousa", colors = DEFAULT_COLORS, background = dev.mousa.automotive.data.ThemeBackgroundSettings()) }
            }) {
                Icon(Icons.Filled.Refresh, null, Modifier.size(18.dp))
                Text("Reset to default", Modifier.padding(start = 6.dp))
            }
        }

        SectionHeader("Presets")
        FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            for (preset in PRESETS) {
                PresetCard(preset, active = theme.preset == preset.id) {
                    ThemeStore.edit { it.copy(preset = preset.id, colors = preset.colors) }
                }
            }
        }

        SectionHeader("Colours")
        Text(
            "Pick a background, a text colour and an accent — the shades between them follow." +
                if (theme.preset == null) " (Your own scheme.)" else "",
            style = MaterialTheme.typography.bodySmall, color = MousaTextDim,
        )
        Column(Modifier.padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            for (key in MAIN_COLORS) ColorRow(key, theme.colors.get(key)) { picking = key to true }
        }
        var more by remember { mutableStateOf(false) }
        TextButton(onClick = { more = !more }) { Text(if (more) "Every colour ▾" else "Every colour ▸", color = MousaText) }
        if (more) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                for (field in COLOR_FIELDS) ColorRow(field.key, theme.colors.get(field.key)) { picking = field.key to false }
            }
        }

        SectionHeader("Background image")
        Text(
            "Shown faded behind the app. Pictures are scaled down before they are uploaded; your account keeps up to 12.",
            style = MaterialTheme.typography.bodySmall, color = MousaTextDim,
        )
        FlowRow(
            Modifier.padding(top = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            BackgroundTile(active = background.id == null, onClick = {
                ThemeStore.edit { it.copy(background = it.background.copy(id = null)) }
            }) { Text("None", color = MousaTextDim, style = MaterialTheme.typography.bodySmall) }
            for (image in images) {
                Box {
                    BackgroundTile(active = background.id == image.id, onClick = {
                        ThemeStore.edit { it.copy(background = it.background.copy(id = image.id)) }
                    }) {
                        AsyncImage(ThemeStore.backgroundUrl(image.id), "Use this background", contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
                    }
                    IconButton(
                        onClick = { deleting = image.id },
                        modifier = Modifier.align(Alignment.TopEnd).size(28.dp).padding(2.dp).clip(CircleShape).background(Color(0xAA000000)),
                    ) { Icon(Icons.Filled.Close, "Delete this image", tint = Color.White, modifier = Modifier.size(14.dp)) }
                }
            }
            if (!reachable) {
                BackgroundTile(active = false, onClick = {}) { Text("Offline", color = MousaTextDim, style = MaterialTheme.typography.bodySmall) }
            } else if (images.size < MAX_BACKGROUNDS) {
                BackgroundTile(active = false, onClick = { if (!ThemeStore.uploading) picker.launch(arrayOf("image/*")) }) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Icon(Icons.Filled.AddPhotoAlternate, null, tint = MousaTextDim)
                        Text(if (ThemeStore.uploading) "Uploading…" else "Add an image", color = MousaTextDim, style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }

        val enabled = background.id != null
        Column(Modifier.padding(top = 12.dp, bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Strength  ${Math.round(background.strength * 100)}%", color = if (enabled) MousaText else MousaTextDim)
            Slider(
                value = (background.strength * 100).toFloat(),
                onValueChange = { v -> ThemeStore.edit { it.copy(background = it.background.copy(strength = Math.round(v) / 100.0)) } },
                valueRange = 5f..80f, enabled = enabled, colors = sliderColors(),
            )
            Text("Blur  ${Math.round(background.blur)} px", color = if (enabled) MousaText else MousaTextDim)
            Slider(
                value = background.blur.toFloat(),
                onValueChange = { v -> ThemeStore.edit { it.copy(background = it.background.copy(blur = Math.round(v).toDouble())) } },
                valueRange = 0f..30f, enabled = enabled, colors = sliderColors(),
            )
            Text("Fade", color = if (enabled) MousaText else MousaTextDim)
            var open by remember { mutableStateOf(false) }
            Box {
                OutlinedButton(onClick = { open = true }, enabled = enabled) {
                    Text(FADES.firstOrNull { it.first == background.fade }?.second ?: background.fade, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
                    for ((value, label) in FADES) {
                        DropdownMenuItem(text = { Text(label) }, onClick = {
                            open = false
                            ThemeStore.edit { it.copy(background = it.background.copy(fade = value)) }
                        })
                    }
                }
            }
        }
    }

    picking?.let { (key, main) ->
        ColorDialog(
            title = COLOR_FIELDS.first { it.key == key }.name,
            initial = theme.colors.get(key),
            onChange = { value ->
                ThemeStore.edit { t ->
                    var colors = t.colors.with(key, value)
                    // the background or text from the three main pickers: the shades between follow
                    if (main && (key == "bg" || key == "text")) colors = surfacesFrom(colors)
                    t.copy(preset = null, colors = colors)
                }
            },
            onClose = { picking = null },
        )
    }
    deleting?.let { id ->
        AlertDialog(
            onDismissRequest = { deleting = null },
            title = { Text("Delete this background image?") },
            confirmButton = { TextButton(onClick = { deleting = null; ThemeStore.delete(id) }) { Text("Delete", color = MousaDanger) } },
            dismissButton = { TextButton(onClick = { deleting = null }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun sliderColors() = SliderDefaults.colors(thumbColor = MousaAccent, activeTrackColor = MousaAccent, inactiveTrackColor = MousaLine)

@Composable
private fun PresetCard(preset: Preset, active: Boolean, onClick: () -> Unit) {
    val c = preset.colors
    Column(
        Modifier
            .size(width = 104.dp, height = 92.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(parseColor(c.bgRaised))
            .border(BorderStroke(if (active) 2.dp else 1.dp, if (active) MousaAccent else MousaLine), RoundedCornerShape(10.dp))
            .clickable(onClick = onClick),
    ) {
        Row(Modifier.weight(1f).fillMaxWidth().background(parseColor(c.bg))) {
            Box(Modifier.weight(0.28f).fillMaxSize().background(parseColor(c.bgSoft)))
            Column(Modifier.weight(0.72f).padding(8.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                Box(Modifier.fillMaxWidth().size(width = 60.dp, height = 5.dp).background(parseColor(c.text), RoundedCornerShape(3.dp)))
                Box(Modifier.size(width = 36.dp, height = 5.dp).background(parseColor(c.textDim), RoundedCornerShape(3.dp)))
                Box(Modifier.size(14.dp).background(parseColor(c.accent), CircleShape))
            }
        }
        Text(
            preset.name, style = MaterialTheme.typography.bodySmall, color = parseColor(c.text),
            maxLines = 1, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.fillMaxWidth().background(parseColor(c.bgRaised)).padding(horizontal = 8.dp, vertical = 5.dp),
        )
    }
}

@Composable
private fun ColorRow(key: String, value: String, onClick: () -> Unit) {
    val field = COLOR_FIELDS.first { it.key == key }
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(MousaSurface)
            .clickable(onClick = onClick)
            .padding(10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(Modifier.size(36.dp).clip(RoundedCornerShape(8.dp)).background(parseColor(value)).border(1.dp, MousaLine, RoundedCornerShape(8.dp)))
        Column {
            Text(field.name, color = MousaText, style = MaterialTheme.typography.bodyLarge)
            Text("${field.hint} · $value", color = MousaTextDim, style = MaterialTheme.typography.bodySmall)
        }
    }
}

@Composable
private fun BackgroundTile(active: Boolean, onClick: () -> Unit, content: @Composable () -> Unit) {
    Box(
        Modifier
            .size(width = 104.dp, height = 66.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(MousaSurfaceHigh)
            .border(BorderStroke(if (active) 2.dp else 1.dp, if (active) MousaAccent else MousaLine), RoundedCornerShape(10.dp))
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) { content() }
}

/** A simple HSV picker: hue, saturation and value sliders plus a hex field; every move applies live. */
@Composable
private fun ColorDialog(title: String, initial: String, onChange: (String) -> Unit, onClose: () -> Unit) {
    val hsv = remember {
        val out = FloatArray(3)
        colorToHSV(android.graphics.Color.parseColor(initial), out)
        mutableStateOf(out.toList())
    }
    var hex by remember { mutableStateOf(initial) }
    fun apply(h: Float, s: Float, v: Float) {
        hsv.value = listOf(h, s, v)
        val argb = HSVToColor(floatArrayOf(h, s, v))
        val value = "#%06x".format(argb and 0xFFFFFF)
        hex = value
        onChange(value)
    }
    val (h, s, v) = hsv.value
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(title) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Box(Modifier.fillMaxWidth().size(48.dp).clip(RoundedCornerShape(8.dp)).background(Color(HSVToColor(floatArrayOf(h, s, v)))).border(1.dp, MousaLine, RoundedCornerShape(8.dp)))
                Text("Hue", style = MaterialTheme.typography.bodySmall)
                Slider(h, { apply(it, s, v) }, valueRange = 0f..360f, colors = sliderColors())
                Text("Saturation", style = MaterialTheme.typography.bodySmall)
                Slider(s, { apply(h, it, v) }, valueRange = 0f..1f, colors = sliderColors())
                Text("Brightness", style = MaterialTheme.typography.bodySmall)
                Slider(v, { apply(h, s, it) }, valueRange = 0f..1f, colors = sliderColors())
                OutlinedTextField(
                    value = hex,
                    onValueChange = { text ->
                        hex = text
                        if (isHex(text)) {
                            val out = FloatArray(3)
                            colorToHSV(android.graphics.Color.parseColor(text), out)
                            hsv.value = out.toList()
                            onChange(text.lowercase())
                        }
                    },
                    singleLine = true,
                    label = { Text("Hex") },
                )
            }
        },
        confirmButton = { TextButton(onClick = onClose) { Text("Done", color = MousaAccent) } },
    )
}
