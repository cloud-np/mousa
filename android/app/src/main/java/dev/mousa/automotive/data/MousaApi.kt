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

    /**
     * Long-lived SSE connection. The server pings every 15 s, so a stream silent for 45 s is
     * dead (a phone that changed networks keeps a half-open socket forever): time it out and
     * reconnect.
     */
    private val streamClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(45, TimeUnit.SECONDS)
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
        // name this device on every call: the server lets one device play and the rest
        // be remote controls, and tells them apart by this id
        builder.header("X-Mousa-Device", settings.deviceId)
        builder.header("X-Mousa-Device-Name", encode(settings.deviceName))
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

    suspend fun recent(limit: Int = 50): RecentResponse = decode(execute("GET", "/api/recent?limit=$limit"))

    suspend fun player(): PlayerState = decode(execute("GET", "/api/player"))

    suspend fun play(): PlayerState = mutate("PUT", "/api/player/play", "{}")
    suspend fun pause(): PlayerState = mutate("PUT", "/api/player/pause")

    /** Pause, telling the server where this device's audio stopped (only the device that plays). */
    suspend fun pause(positionMs: Long): PlayerState =
        mutate("PUT", "/api/player/pause", """{"positionMs":${positionMs.coerceAtLeast(0)}}""")

    /** "Listen here": move playback to this device, resuming as well when [play]. */
    suspend fun transferHere(play: Boolean): PlayerState =
        mutate("PUT", "/api/player/transfer", """{"play":$play}""")

    /**
     * Move playback here and play. A transfer keeps a queue that finished stopped, so
     * resume after it: play on a finished queue starts it again.
     */
    suspend fun playHere(): PlayerState {
        val state = transferHere(play = true)
        return if (state.isPlaying || state.track == null) state else play()
    }

    /** This device's audio for the item ended on its own: the server applies the natural-end rules. */
    suspend fun finished(trackId: Long, queueIndex: Int): PlayerState =
        mutate("PUT", "/api/player/finished", """{"trackId":$trackId,"queueIndex":$queueIndex}""")

    /** Where this device's audio actually is, so the server clock follows what is heard. */
    suspend fun sync(state: PlayerState, trackId: Long, queueIndex: Int, positionMs: Long, isPlaying: Boolean): PlayerState =
        mutate(
            "PUT",
            "/api/player/sync",
            """{"sessionId":${quote(state.sessionId)},"trackId":$trackId,"queueIndex":$queueIndex,""" +
                """"positionMs":${positionMs.coerceAtLeast(0)},"isPlaying":$isPlaying,"ifUpdatedAt":${state.updatedAt}}""",
        )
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

    /** One line of this device's playback log, printed by the server as `[playback] …` (docs/PLAYBACK.md). */
    suspend fun clientLog(message: String) {
        execute("POST", "/api/client-log", """{"entries":[{"at":${System.currentTimeMillis()},"msg":${quote(message.take(400))}}]}""")
    }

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

    private fun encode(value: String): String = java.net.URLEncoder.encode(value, "UTF-8").replace("+", "%20")

    // ------------------------------------------------------------ live state

    /**
     * Server-sent player state. Reconnects forever with backoff; a dropped car
     * connection must never wedge playback.
     */
    fun playerEvents(): Flow<PlayerState> = flow {
        var backoff = 1_000L
        while (currentCoroutineContext().isActive) {
            try {
                val path = "/api/player/events?device=${encode(settings.deviceId)}&deviceName=${encode(settings.deviceName)}"
                val call = streamClient.newCall(request(path, "GET"))
                call.execute().use { response ->
                    if (!response.isSuccessful) throw IOException("SSE HTTP ${response.code}")
                    val source = response.body?.source() ?: throw IOException("SSE had no body")
                    backoff = 1_000L
                    // Only `state` frames carry a PlayerState. `hello`, `clock` and `devices`
                    // carry other shapes, and decoding one of those as a PlayerState (unknown
                    // keys ignored) would yield an empty queue and stop the music.
                    var event = "message"
                    while (currentCoroutineContext().isActive) {
                        val line = source.readUtf8Line() ?: break
                        when {
                            line.isEmpty() -> event = "message"
                            line.startsWith("event:") -> event = line.removePrefix("event:").trim()
                            line.startsWith("data:") && event == "state" -> {
                                val payload = line.removePrefix("data:").trim()
                                if (payload.isNotEmpty() && payload != "null") {
                                    runCatching { json.decodeFromString<PlayerState>(payload) }
                                        .getOrNull()
                                        ?.let { emit(it) }
                                }
                            }
                        }
                    }
                }
                delay(1_500)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                android.util.Log.w("mousa", "player events: ${error.javaClass.simpleName}: ${error.message}")
                delay(backoff)
                backoff = (backoff * 2).coerceAtMost(15_000L)
            }
        }
        // the reads below are blocking; never let them touch the main thread
    }.flowOn(Dispatchers.IO)

    companion object {
        const val DEFAULT_SERVER = "https://music.cloud-np.eu"
    }
}
