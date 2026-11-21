package dev.mousa.automotive.feature.theme

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import android.content.ContentResolver
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.net.Uri
import androidx.compose.runtime.mutableStateListOf
import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.ApiException
import dev.mousa.automotive.data.ThemeAnswer
import dev.mousa.automotive.data.ThemeBackground
import dev.mousa.automotive.data.ThemeSettings
import dev.mousa.automotive.offline.Offline
import dev.mousa.automotive.ui.ThemeColors
import dev.mousa.automotive.ui.Toasts
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Dispatchers
import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

private const val SAVE_DELAY_MS = 600L
/** Pictures are scaled to fit this (long edge, px) and re-encoded before they are uploaded. */
private const val MAX_EDGE_PX = 2560

/** How the background image shows (the shell's ThemeColors has only the URL, so these live here). */
object ThemeBackdrop {
    var strength by mutableStateOf(0.35f)
    var blurPx by mutableStateOf(0f)
    /** "bottom", "vignette" or "even" */
    var fade by mutableStateOf("bottom")
}

/** The account theme on this device: loaded from the server, painted into [ThemeColors], saved after edits. */
object ThemeStore {
    var theme by mutableStateOf(ThemeSettings(preset = "mousa"))
        private set
    val backgrounds = mutableStateListOf<ThemeBackground>()
    var status by mutableStateOf("")
        private set
    var uploading by mutableStateOf(false)
        private set

    private var container: AppContainer? = null
    /** Edits not saved yet: the server's copy must not overwrite them. */
    private var dirty = false
    private var saveJob: Job? = null

    fun backgroundUrl(id: String): String = container?.api?.backgroundUrl(id) ?: ""

    fun paint(next: ThemeSettings) {
        ThemeColors.palette = paletteOf(next.colors)
        val bg = next.background
        ThemeBackdrop.strength = bg.strength.toFloat()
        ThemeBackdrop.blurPx = bg.blur.toFloat()
        ThemeBackdrop.fade = bg.fade
        ThemeColors.backgroundImage = bg.id?.let { backgroundUrl(it) }
    }

    private fun isUsable(t: ThemeSettings) =
        t.colors.isValid() && t.background.fade in setOf("even", "bottom", "vignette")

    private fun adopt(answer: ThemeAnswer) {
        backgrounds.clear()
        backgrounds.addAll(answer.backgrounds)
        theme = answer.theme?.takeIf { isUsable(it) } ?: ThemeSettings(preset = "mousa")
        paint(theme)
    }

    suspend fun load() {
        val c = container ?: return
        try {
            val answer = c.api.theme()
            if (dirty) return
            adopt(answer)
        } catch (e: ApiException) {
            // keep the current look
        } catch (e: java.io.IOException) {
            // offline: the look in use stays
        }
    }

    /** Signed out: the default look again. */
    fun forget() {
        saveJob?.cancel()
        dirty = false
        backgrounds.clear()
        theme = ThemeSettings(preset = "mousa")
        status = ""
        paint(theme)
    }

    /** An edit from the Theme page: shown now, saved after a short pause. */
    fun edit(change: (ThemeSettings) -> ThemeSettings) {
        theme = change(theme)
        paint(theme)
        dirty = true
        status = "Saving…"
        saveJob?.cancel()
        saveJob = container?.appScope?.launch {
            delay(SAVE_DELAY_MS)
            save()
        }
    }

    private suspend fun save() {
        val c = container ?: return
        val sending = theme
        try {
            val answer = c.api.saveTheme(sending)
            backgrounds.clear()
            backgrounds.addAll(answer.backgrounds)
            if (theme !== sending) return
            dirty = false
            status = "Saved to your account"
        } catch (e: ApiException) {
            dirty = false
            status = ""
            Toasts.show("The theme was not saved: ${e.message}")
        } catch (e: java.io.IOException) {
            status = "Saved on this device — sent to your account once the server is back"
        }
    }

    /** The server is reachable again: edits made without it go now. */
    suspend fun flush() {
        if (!dirty) return
        saveJob?.cancel()
        save()
    }

    fun upload(resolver: ContentResolver, uri: Uri) {
        val c = container ?: return
        uploading = true
        c.appScope.launch {
            try {
                val jpeg = withContext(Dispatchers.IO) { shrinkImage(resolver, uri) }
                val answer = c.api.uploadBackground(jpeg, "image/jpeg")
                backgrounds.clear()
                backgrounds.addAll(answer.backgrounds)
                answer.background?.let { added -> edit { it.copy(background = it.background.copy(id = added.id)) } }
            } catch (e: Exception) {
                Toasts.show("That image could not be added: ${e.message}")
            } finally {
                uploading = false
            }
        }
    }

    fun delete(id: String) {
        val c = container ?: return
        c.appScope.launch {
            try {
                val answer = c.api.deleteBackground(id)
                backgrounds.clear()
                backgrounds.addAll(answer.backgrounds)
                if (theme.background.id == id) edit { it.copy(background = it.background.copy(id = null)) }
            } catch (e: Exception) {
                Toasts.show("That image could not be deleted: ${e.message}")
            }
        }
    }

    fun init(c: AppContainer) {
        container = c
    }
}

/** Draw the picture no bigger than MAX_EDGE_PX (EXIF orientation applied) and take it as a JPEG. */
private fun shrinkImage(resolver: ContentResolver, uri: Uri): ByteArray {
    val type = resolver.getType(uri)
    if (type != null && !type.startsWith("image/")) error("that file is not an image")
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) } ?: error("could not open that file")
    if (bounds.outWidth <= 0) error("that file is not an image")
    val longEdge = max(bounds.outWidth, bounds.outHeight)
    var sample = 1
    while (longEdge / (sample * 2) >= MAX_EDGE_PX) sample *= 2
    val decoded = resolver.openInputStream(uri)?.use {
        BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inSampleSize = sample })
    } ?: error("could not read that image")
    val rotation = try {
        resolver.openInputStream(uri)?.use {
            when (android.media.ExifInterface(it).getAttributeInt(android.media.ExifInterface.TAG_ORIENTATION, 1)) {
                android.media.ExifInterface.ORIENTATION_ROTATE_90 -> 90f
                android.media.ExifInterface.ORIENTATION_ROTATE_180 -> 180f
                android.media.ExifInterface.ORIENTATION_ROTATE_270 -> 270f
                else -> 0f
            }
        } ?: 0f
    } catch (e: Exception) {
        0f
    }
    val scale = min(1f, MAX_EDGE_PX.toFloat() / max(decoded.width, decoded.height))
    val matrix = Matrix().apply {
        if (scale < 1f) postScale(scale, scale)
        if (rotation != 0f) postRotate(rotation)
    }
    val out: Bitmap = if (scale < 1f || rotation != 0f) {
        Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, matrix, true)
    } else decoded
    val bytes = ByteArrayOutputStream()
    out.compress(Bitmap.CompressFormat.JPEG, 86, bytes)
    return bytes.toByteArray()
}

/** Starts following the account theme (colors, background image). Called once at start. */
fun startThemeSync(container: AppContainer) {
    ThemeStore.init(container)
    container.appScope.launch {
        container.signedIn.collect { signedIn ->
            if (signedIn) ThemeStore.load() else ThemeStore.forget()
        }
    }
    container.appScope.launch {
        Offline.serverReachable.collect { reachable ->
            if (reachable) ThemeStore.flush()
        }
    }
}
