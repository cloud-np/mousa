package dev.mousa.automotive.playback

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import dev.mousa.automotive.MousaApplication
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileNotFoundException
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/**
 * Cover art for the car's media centre.
 *
 * The system media app (and Android Auto) only load artwork from `content://` or
 * `android.resource://` URIs — never from the web — so the covers the server serves are
 * fetched here and handed over as files. The provider only fetches covers this app itself
 * registered ([Artwork.uriFor]); it is not a general-purpose proxy for other apps.
 */
class ArtworkProvider : ContentProvider() {

    private val client = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    override fun onCreate(): Boolean = true

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        val context = context ?: throw FileNotFoundException("no context")
        val key = uri.lastPathSegment ?: throw FileNotFoundException("no key")
        val remote = Artwork.remoteFor(key) ?: throw FileNotFoundException("unknown artwork $key")
        val dir = File(context.cacheDir, "artwork").apply { mkdirs() }
        val file = File(dir, sha1(remote))
        if (!file.exists() || file.length() == 0L) {
            val tmp = File(dir, file.name + ".part")
            try {
                client.newCall(Request.Builder().url(remote).build()).execute().use { response ->
                    if (!response.isSuccessful) throw FileNotFoundException("HTTP ${response.code}")
                    val body = response.body ?: throw FileNotFoundException("empty body")
                    tmp.outputStream().use { out -> body.byteStream().copyTo(out) }
                }
                if (!tmp.renameTo(file)) throw FileNotFoundException("could not store artwork")
            } catch (error: FileNotFoundException) {
                tmp.delete()
                throw error
            } catch (error: Exception) {
                tmp.delete()
                throw FileNotFoundException(error.message ?: "download failed")
            }
            trim(dir)
        }
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    /** Keep the cache to a few hundred covers. */
    private fun trim(dir: File) {
        val files = dir.listFiles()?.filter { !it.name.endsWith(".part") } ?: return
        if (files.size <= MAX_FILES) return
        files.sortedBy { it.lastModified() }.take(files.size - MAX_FILES).forEach { it.delete() }
    }

    private fun sha1(value: String): String =
        MessageDigest.getInstance("SHA-1").digest(value.toByteArray()).joinToString("") { "%02x".format(it) }

    override fun getType(uri: Uri): String = "image/*"
    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0

    private companion object {
        const val MAX_FILES = 400
    }
}

/** The covers the provider may fetch, keyed by an opaque name in the content URI. */
object Artwork {
    private val remotes = ConcurrentHashMap<String, String>()

    /** A `content://` URI the car can load for [remoteUrl], or null without one. */
    fun uriFor(context: Context, remoteUrl: String?): Uri? {
        if (remoteUrl.isNullOrBlank()) return null
        val key = Integer.toHexString(remoteUrl.hashCode()) + remoteUrl.length.toString(16)
        remotes[key] = remoteUrl
        return Uri.Builder()
            .scheme("content")
            .authority(context.packageName + ".artwork")
            .appendPath("cover")
            .appendPath(key)
            .build()
    }

    internal fun remoteFor(key: String): String? = remotes[key]

    /** The cover URI for a track, through the app's API client. */
    fun forTrack(context: Context, track: dev.mousa.automotive.data.Track): Uri? {
        val app = context.applicationContext as? MousaApplication ?: return null
        return uriFor(context, app.container.api.coverUrl(track))
    }
}
