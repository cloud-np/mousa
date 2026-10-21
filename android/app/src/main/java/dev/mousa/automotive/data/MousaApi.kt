package dev.mousa.automotive.data

import dev.mousa.automotive.SettingsStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.util.concurrent.TimeUnit

class ApiException(val status: Int, val code: String, override val message: String) : IOException(message)

/**
 * Client for the mousa server. The car is a thin view over the server-owned player
 * state, exactly like the web client, so both stay in sync through /api/player/events.
 */
class MousaApi(private val settings: SettingsStore) {

    private val json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        encodeDefaults = true
    }

    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    private val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .build()

    /** Long-lived SSE connection: no read timeout. */
    private val streamClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    // ------------------------------------------------------------ plumbing

    fun baseUrl(): String {
        val raw = settings.serverUrl.trim().ifEmpty { DEFAULT_SERVER }
        val withScheme = if (raw.startsWith("http://") || raw.startsWith("https://")) raw else "http://$raw"
        return withScheme.trimEnd('/')
    }

    fun url(path: String): String = baseUrl() + path

    private fun request(path: String, method: String, body: String? = null): Request {
        val builder = Request.Builder().url(url(path))
        if (settings.token.isNotBlank()) {
            builder.header("Authorization", "Bearer ${settings.token.trim()}")
        }
        when (method) {
            "GET" -> builder.get()
            "POST" -> builder.post((body ?: "{}").toRequestBody(jsonMedia))
            "PUT" -> builder.put((body ?: "{}").toRequestBody(jsonMedia))
            "PATCH" -> builder.patch((body ?: "{}").toRequestBody(jsonMedia))
            "DELETE" -> builder.delete()
        }
        return builder.build()
    }

    /**
     * Blocking OkHttp call, deliberately confined to Dispatchers.IO.
     *
     * This must never run on the main thread: Android throws
     * NetworkOnMainThreadException, which is exactly what happened the first time the
     * app ran on an automotive emulator. Keeping the switch inside the client means no
     * caller can forget it.
     */
    private suspend fun execute(method: String, path: String, body: String? = null): String =
        withContext(Dispatchers.IO) {
            client.newCall(request(path, method, body)).execute().use { response ->
                val text = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    val parsed = runCatching { json.decodeFromString<ApiErrorEnvelope>(text) }.getOrNull()
                    val error = parsed?.error
                    throw ApiException(
                        response.code,
                        error?.code ?: "http_${response.code}",
                        error?.message ?: "HTTP ${response.code}",
                    )
                }
                text
            }
        }

    private inline fun <reified T> decode(text: String): T = json.decodeFromString(text)

    private suspend inline fun <reified T> mutate(method: String, path: String, body: String? = null): T =
        decode(execute(method, path, body))

    // ------------------------------------------------------------ endpoints

    suspend fun health(): HealthResponse = decode(execute("GET", "/api/health"))

    suspend fun tracks(limit: Int = 500, query: String? = null): TracksResponse {
        val search = buildString {
            append("/api/tracks?limit=").append(limit)
            if (!query.isNullOrBlank()) append("&q=").append(java.net.URLEncoder.encode(query, "UTF-8"))
        }
        return decode(execute("GET", search))
    }

    suspend fun search(query: String, limit: Int = 20): SearchResponse =
        decode(execute("GET", "/api/search?q=${java.net.URLEncoder.encode(query, "UTF-8")}&limit=$limit"))

    suspend fun playlists(): PlaylistsResponse = decode(execute("GET", "/api/playlists"))

    suspend fun playlist(id: Long): PlaylistDetail = decode(execute("GET", "/api/playlists/$id"))

    suspend fun player(): PlayerState = decode(execute("GET", "/api/player"))

    suspend fun play(): PlayerState = mutate("PUT", "/api/player/play", "{}")
    suspend fun pause(): PlayerState = mutate("PUT", "/api/player/pause")
    suspend fun toggle(): PlayerState = mutate("PUT", "/api/player/toggle")
    suspend fun next(): PlayerState = mutate("PUT", "/api/player/next")
    suspend fun previous(): PlayerState = mutate("PUT", "/api/player/previous")
    suspend fun seek(positionMs: Long): PlayerState =
        mutate("PUT", "/api/player/seek", """{"positionMs":$positionMs}""")

    suspend fun setVolume(volume: Float): PlayerState =
        mutate("PUT", "/api/player/volume", """{"volume":${volume.coerceIn(0f, 1f)}}""")

    suspend fun setShuffle(enabled: Boolean): PlayerState =
        mutate("PUT", "/api/player/shuffle", """{"enabled":$enabled}""")

    suspend fun setRepeat(mode: String): PlayerState =
        mutate("PUT", "/api/player/repeat", """{"mode":"$mode"}""")

    suspend fun playTrack(trackId: Long): PlayerState =
        mutate("PUT", "/api/player/play", """{"trackId":$trackId}""")

    suspend fun playQueue(trackIds: List<Long>, context: String?, startIndex: Int = 0): PlayerState {
        val ids = trackIds.joinToString(",")
        val ctx = context?.let { "\"$it\"" } ?: "null"
        return mutate("PUT", "/api/player/play", """{"trackIds":[$ids],"context":$ctx,"startIndex":$startIndex}""")
    }

    suspend fun queueAdd(trackId: Long, next: Boolean = true): PlayerState =
        mutate("POST", "/api/player/queue", """{"trackId":$trackId,"next":$next}""")

    suspend fun downloads(): DownloadsResponse = decode(execute("GET", "/api/downloads"))

    suspend fun download(videoId: String, title: String, artist: String): DownloadsResponse {
        val body = """{"videoIds":[{"videoId":"$videoId","title":${quote(title)},"artist":${quote(artist)}}]}"""
        return mutate("POST", "/api/downloads", body)
    }

    suspend fun scan(): ScanResponse = mutate("POST", "/api/library/scan")

    suspend fun createPlaylist(name: String): Playlist =
        mutate("POST", "/api/playlists", """{"name":${quote(name)}}""")

    suspend fun addToPlaylist(playlistId: Long, trackId: Long): Int {
        // the endpoint returns {"added":n,"skipped":n}; we only care that it worked
        execute("POST", "/api/playlists/$playlistId/tracks", """{"trackIds":[$trackId]}""")
        return 1
    }

    suspend fun deletePlaylist(id: Long) {
        execute("DELETE", "/api/playlists/$id")
    }

    fun streamUrl(trackId: Long): String {
        val token = settings.token.trim()
        val suffix = if (token.isNotEmpty()) "?token=${java.net.URLEncoder.encode(token, "UTF-8")}" else ""
        return url("/api/tracks/$trackId/stream$suffix")
    }

    fun coverUrl(track: Track): String? {
        val token = settings.token.trim()
        val suffix = if (token.isNotEmpty()) "?token=${java.net.URLEncoder.encode(token, "UTF-8")}" else ""
        return when {
            track.artUrl != null -> url("${track.artUrl}$suffix")
            track.thumbnailUrl != null -> track.thumbnailUrl
            else -> null
        }
    }

    private fun quote(value: String): String = json.encodeToString(String.serializer(), value)

    // ------------------------------------------------------------ live state

    /**
     * Server-sent player state. Reconnects forever with backoff; a dropped car
     * connection must never wedge playback.
     */
    fun playerEvents(): Flow<PlayerState> = flow {
        var backoff = 1_000L
        while (currentCoroutineContext().isActive) {
            try {
                val call = streamClient.newCall(request("/api/player/events", "GET"))
                call.execute().use { response ->
                    if (!response.isSuccessful) throw IOException("SSE HTTP ${response.code}")
                    val source = response.body?.source() ?: throw IOException("SSE had no body")
                    backoff = 1_000L
                    while (currentCoroutineContext().isActive) {
                        val line = source.readUtf8Line() ?: break
                        if (line.startsWith("data:")) {
                            val payload = line.removePrefix("data:").trim()
                            if (payload.isNotEmpty() && payload != "null") {
                                runCatching { json.decodeFromString<PlayerState>(payload) }
                                    .getOrNull()
                                    ?.let { emit(it) }
                            }
                        }
                    }
                }
                delay(1_500)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                delay(backoff)
                backoff = (backoff * 2).coerceAtMost(15_000L)
            }
        }
        // the reads below are blocking; never let them touch the main thread
    }.flowOn(Dispatchers.IO)

    companion object {
        const val DEFAULT_SERVER = "http://192.168.1.191:8787"
    }
}
