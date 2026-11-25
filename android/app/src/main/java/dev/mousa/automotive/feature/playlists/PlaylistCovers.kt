package dev.mousa.automotive.feature.playlists

import android.content.ContentResolver
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import androidx.activity.compose.ManagedActivityResultLauncher
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.platform.LocalContext
import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.ui.ToastKind
import dev.mousa.automotive.ui.Toasts
import dev.mousa.automotive.state.AppData
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream

// ---- discover playlists / covers ----
// "Change cover" / "Reset cover" (web/src/covers.ts): the system photo picker, the picture scaled to a
// square on the phone, then the raw JPEG as the body of POST /api/playlists/{id}/cover.

/** At most this many pixels on a side: a cover is a small square, not a photo. */
private const val COVER_SIZE = 640

/** The picture scaled down and cropped to a square, as a JPEG (covers.ts squareCover). Null: not an image Android can read. */
internal suspend fun squareCoverJpeg(resolver: ContentResolver, uri: Uri): ByteArray? = withContext(Dispatchers.IO) {
    try {
        // ImageDecoder applies the photo's rotation; decode already at the target size (cover-cropped)
        val bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(resolver, uri)) { decoder, info, _ ->
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            val side = minOf(info.size.width, info.size.height)
            val scale = if (side > COVER_SIZE) COVER_SIZE.toFloat() / side else 1f
            decoder.setTargetSize(maxOf(1, (info.size.width * scale).toInt()), maxOf(1, (info.size.height * scale).toInt()))
        }
        val side = minOf(bitmap.width, bitmap.height)
        val square = Bitmap.createBitmap(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side)
        val out = ByteArrayOutputStream()
        square.compress(Bitmap.CompressFormat.JPEG, 88, out)
        out.toByteArray()
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        null
    }
}

/** Make [uri] the cover of playlist [id]; says how it went. Fire-and-forget on the app scope. */
fun changePlaylistCover(container: AppContainer, resolver: ContentResolver, id: Long, uri: Uri) {
    container.appScope.launch {
        val image = squareCoverJpeg(resolver, uri)
        if (image == null) {
            Toasts.show("That file is not a picture this phone can read", ToastKind.Error)
            return@launch
        }
        try {
            container.api.uploadPlaylistCover(id, image)
            AppData.refreshPlaylists(container)
            Toasts.show("Cover changed", ToastKind.Ok)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Toasts.show("Cover: ${e.message}", ToastKind.Error)
        }
    }
}

/** Back to the picture the playlist came with (an imported one's source cover) or none. */
fun resetPlaylistCover(container: AppContainer, id: Long) {
    container.appScope.launch {
        try {
            container.api.resetPlaylistCover(id)
            AppData.refreshPlaylists(container)
            Toasts.show("Cover reset", ToastKind.Ok)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Toasts.show("Cover: ${e.message}", ToastKind.Error)
        }
    }
}

/** The photo picker for [playlistId]'s cover: call `launch()` on the result to open it ([onPicked] after the user chose). */
@Composable
fun rememberCoverPicker(container: AppContainer, playlistId: Long, onPicked: () -> Unit = {}): () -> Unit {
    val resolver = LocalContext.current.contentResolver
    val picked = rememberUpdatedState(onPicked)
    val launcher: ManagedActivityResultLauncher<PickVisualMediaRequest, Uri?> =
        rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
            if (uri != null) {
                picked.value()
                changePlaylistCover(container, resolver, playlistId, uri)
            }
        }
    return { launcher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }
}

// ---- end discover playlists / covers ----
