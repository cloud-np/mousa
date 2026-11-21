package dev.mousa.automotive.data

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
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

class ApiException(val status: Int, val code: String, override val message: String) : IOException(message)

/** Where the server is and who this car is (SettingsStore; a fixed value in tests). */
interface ApiSettings {
    val serverUrl: String
    val token: String
    val deviceId: String
    val deviceName: String
}

/** What the player's event stream delivers (see docs/API.md, "Events on /api/player/events"). */
sealed interface LiveEvent {
    /** The stream is open: the server answered. */
    data object Connected : LiveEvent

    /** A full player state (`event: state`). */
    data class State(val state: PlayerState) : LiveEvent

    /** The position heartbeat (`event: clock`): moves the clock of the state held, nothing else. */
    data class Clock(val frame: ClockFrame) : LiveEvent

    /** The account's connected devices (`event: devices`). */
    data class Devices(val devices: List<DeviceInfo>) : LiveEvent

    /** The stream dropped or could not open; it is retried with backoff. */
    data class Disconnected(val error: Throwable) : LiveEvent
}

/**
 * Client for the mousa server. The car is a view over the server-owned player state, exactly
 * like the web client, and names itself as a device so the server knows when the car is the
 * one that plays.
 */
class MousaApi(private val settings: ApiSettings) {

    private val json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        encodeDefaults = true
        coerceInputValues = true
    }

    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    private val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .build()

    /**
     * The event stream. The server sends `ping` every 15s, so a read that waits 45s means the
     * connection is dead (a car leaving Wi-Fi or a tunnel often leaves it open but silent):
     * the read times out and the stream is reopened.
     */
    private val streamClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(STREAM_SILENCE_MS, TimeUnit.MILLISECONDS)
        .build()

    // ------------------------------------------------------------ plumbing

    fun baseUrl(): String {
        val raw = settings.serverUrl.trim().ifEmpty { DEFAULT_SERVER }
        val withScheme = if (raw.startsWith("http://") || raw.startsWith("https://")) raw else "http://$raw"
        return withScheme.trimEnd('/')
    }

    fun url(path: String): String = baseUrl() + path

    val deviceId: String get() = settings.deviceId

    private fun encode(value: String): String = URLEncoder.encode(value, "UTF-8")

    private fun request(path: String, method: String, body: String? = null): Request {
        val builder = Request.Builder().url(url(path))
        if (settings.token.isNotBlank()) {
            builder.header("Authorization", "Bearer ${settings.token.trim()}")
        }
        // name this car on every call: a play from here makes the car the device that plays
        builder.header("X-Mousa-Device", settings.deviceId)
        builder.header("X-Mousa-Device-Name", encode(settings.deviceName).replace("+", "%20"))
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
                if (!response.isSuccessful) throw errorFor(response.code, text)
                text
            }
        }

    private fun errorFor(status: Int, text: String): ApiException {
        val parsed = runCatching { json.decodeFromString<ApiErrorEnvelope>(text) }.getOrNull()
        val error = parsed?.error
        val message = when {
            status == 401 -> "The server refused this car's token — create a new one in the web app (Car access) and enter it in Settings"
            error?.message != null -> error.message
            else -> "HTTP $status"
        }
        return ApiException(status, error?.code ?: "http_$status", message)
    }

    private inline fun <reified T> decode(text: String): T = json.decodeFromString(text)

    private suspend inline fun <reified T> mutate(method: String, path: String, body: String? = null): T =
        decode(execute(method, path, body))

    private fun quote(value: String): String = json.encodeToString(String.serializer(), value)

    // ------------------------------------------------------------ library

    suspend fun health(): HealthResponse = decode(execute("GET", "/api/health"))

    suspend fun tracks(limit: Int = 500, query: String? = null, sort: String? = null): TracksResponse {
        val search = buildString {
            append("/api/tracks?limit=").append(limit)
            if (!query.isNullOrBlank()) append("&q=").append(encode(query))
            if (!sort.isNullOrBlank()) append("&sort=").append(sort)
        }
        return decode(execute("GET", search))
    }

    suspend fun recent(limit: Int = 50): RecentResponse = decode(execute("GET", "/api/recent?limit=$limit"))

    suspend fun search(query: String, limit: Int = 20): SearchResponse =
        decode(execute("GET", "/api/search?q=${encode(query)}&limit=$limit"))

    suspend fun playlists(): PlaylistsResponse = decode(execute("GET", "/api/playlists"))

    suspend fun playlist(id: Long): PlaylistDetail = decode(execute("GET", "/api/playlists/$id"))

    // ------------------------------------------------------------ player

    suspend fun player(): PlayerState = decode(execute("GET", "/api/player"))

    suspend fun play(): PlayerState = mutate("PUT", "/api/player/play", "{}")

    /** Pause; [positionMs] is where this car's audio stopped, when the car is the one playing. */
    suspend fun pause(positionMs: Long? = null): PlayerState =
        mutate("PUT", "/api/player/pause", positionMs?.let { """{"positionMs":$it}""" } ?: "{}")

    suspend fun next(): PlayerState = mutate("PUT", "/api/player/next")

    /** Previous: restarts the current song past its first 3s, unless [skip]. */
    suspend fun previous(skip: Boolean = false): PlayerState =
        mutate("PUT", "/api/player/previous", if (skip) """{"skip":true}""" else "{}")

    suspend fun seek(positionMs: Long): PlayerState =
        mutate("PUT", "/api/player/seek", """{"positionMs":${positionMs.coerceAtLeast(0)}}""")

    suspend fun setVolume(volume: Float): PlayerState =
        mutate("PUT", "/api/player/volume", """{"volume":${volume.coerceIn(0f, 1f)}}""")

    suspend fun setMuted(muted: Boolean): PlayerState =
        mutate("PUT", "/api/player/mute", """{"muted":$muted}""")

    suspend fun setShuffle(enabled: Boolean): PlayerState =
        mutate("PUT", "/api/player/shuffle", """{"enabled":$enabled}""")

    suspend fun setRepeat(mode: String): PlayerState =
        mutate("PUT", "/api/player/repeat", """{"mode":${quote(mode)}}""")

    suspend fun playTrack(trackId: Long): PlayerState =
        mutate("PUT", "/api/player/play", """{"trackId":$trackId}""")

    /**
     * Replace the queue and play it from [startIndex]. [keepOrder]: the ids are already in play
     * order (shuffle keeps them so). [queued]: that many ids right after the start are songs the
     * user queued. [shuffle]: set the shuffle mode in the same change.
     */
    suspend fun playQueue(
        trackIds: List<Long>,
        context: String?,
        startIndex: Int? = 0,
        keepOrder: Boolean = false,
        queued: Int? = null,
        shuffle: Boolean? = null,
    ): PlayerState {
        val body = buildString {
            append("{\"trackIds\":[").append(trackIds.joinToString(",")).append(']')
            append(",\"context\":").append(context?.let { quote(it) } ?: "null")
            if (startIndex != null) append(",\"startIndex\":").append(startIndex)
            if (keepOrder) append(",\"keepOrder\":true")
            if (queued != null) append(",\"queued\":").append(queued)
            if (shuffle != null) append(",\"shuffle\":").append(shuffle)
            append('}')
        }
        return mutate("PUT", "/api/player/play", body)
    }

    suspend fun queueAdd(trackId: Long, next: Boolean = true): PlayerState =
        mutate("POST", "/api/player/queue", """{"trackId":$trackId,"next":$next}""")

    suspend fun queueRemove(index: Int): PlayerState = mutate("DELETE", "/api/player/queue/$index")

    /** Move playback to this car ("Play here"), or to [deviceId]. */
    suspend fun transfer(deviceId: String? = null, play: Boolean = false, positionMs: Long? = null): PlayerState {
        val body = buildString {
            append('{')
            val parts = mutableListOf<String>()
            if (deviceId != null) parts += "\"deviceId\":${quote(deviceId)}"
            if (play) parts += "\"play\":true"
            if (positionMs != null) parts += "\"positionMs\":$positionMs"
            append(parts.joinToString(","))
            append('}')
        }
        return mutate("PUT", "/api/player/transfer", body)
    }

    /** This car's audio for that item ended on its own: the server applies the natural-end rules. */
    suspend fun finished(trackId: Long, queueIndex: Int): PlayerState =
        mutate("PUT", "/api/player/finished", """{"trackId":$trackId,"queueIndex":$queueIndex}""")

    /** Where this car's audio actually is, so the server clock follows what is heard. */
    suspend fun sync(
        sessionId: String,
        trackId: Long,
        queueIndex: Int,
        positionMs: Long,
        isPlaying: Boolean,
        ifUpdatedAt: Long? = null,
    ): PlayerState {
        val body = buildString {
            append("{\"sessionId\":").append(quote(sessionId))
            append(",\"trackId\":").append(trackId)
            append(",\"queueIndex\":").append(queueIndex)
            append(",\"positionMs\":").append(positionMs.coerceAtLeast(0))
            append(",\"isPlaying\":").append(isPlaying)
            if (ifUpdatedAt != null && ifUpdatedAt > 0) append(",\"ifUpdatedAt\":").append(ifUpdatedAt)
            append('}')
        }
        return mutate("PUT", "/api/player/sync", body)
    }

    // ------------------------------------------------------------ downloads & playlists

    suspend fun downloads(): DownloadsResponse = decode(execute("GET", "/api/downloads"))

    suspend fun download(videoId: String, title: String, artist: String): DownloadsResponse {
        val body = """{"videoIds":[{"videoId":${quote(videoId)},"title":${quote(title)},"artist":${quote(artist)}}]}"""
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
        val suffix = if (token.isNotEmpty()) "?token=${encode(token)}" else ""
        return url("/api/tracks/$trackId/stream$suffix")
    }

    fun coverUrl(track: Track): String? {
        val token = settings.token.trim()
        val suffix = if (token.isNotEmpty()) "?token=${encode(token)}" else ""
        return when {
            track.artUrl != null -> url("${track.artUrl}$suffix")
            track.thumbnailUrl != null -> track.thumbnailUrl
            else -> null
        }
    }

    // ------------------------------------------------------------ live state

    /**
     * The player's event stream, reconnected forever with backoff: a dropped car connection
     * must never wedge playback.
     *
     * Every frame is read by its `event:` name. The stream also carries `hello`, `ping`,
     * `clock` and `devices`, and each of those decodes "successfully" as an empty PlayerState
     * (every field has a default) — treating them as states made the car stop the music every
     * 15 seconds.
     */
    fun playerEvents(): Flow<LiveEvent> = flow {
        var backoff = 1_000L
        while (currentCoroutineContext().isActive) {
            try {
                val path = "/api/player/events?device=${encode(settings.deviceId)}&deviceName=${encode(settings.deviceName)}"
                val call = streamClient.newCall(request(path, "GET"))
                call.execute().use { response ->
                    if (!response.isSuccessful) throw errorFor(response.code, response.body?.string().orEmpty())
                    val source = response.body?.source() ?: throw IOException("the event stream had no body")
                    backoff = 1_000L
                    emit(LiveEvent.Connected)
                    var event = "message"
                    val data = StringBuilder()
                    while (currentCoroutineContext().isActive) {
                        val line = source.readUtf8Line() ?: break
                        when {
                            line.isEmpty() -> {
                                // a blank line ends the frame
                                if (data.isNotEmpty()) parseFrame(event, data.toString())?.let { emit(it) }
                                event = "message"
                                data.setLength(0)
                            }
                            line.startsWith(":") -> Unit // SSE comment
                            line.startsWith("event:") -> event = line.removePrefix("event:").trim()
                            line.startsWith("data:") -> {
                                if (data.isNotEmpty()) data.append('\n')
                                data.append(line.removePrefix("data:").trimStart())
                            }
                        }
                    }
                }
                emit(LiveEvent.Disconnected(IOException("the event stream closed")))
                delay(1_000)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                emit(LiveEvent.Disconnected(error))
                // a refused token will not start working by retrying quickly
                val wait = if (error is ApiException && error.status == 401) 30_000L else backoff
                delay(wait)
                backoff = (backoff * 2).coerceAtMost(15_000L)
            }
        }
    }.flowOn(Dispatchers.IO)

    private fun parseFrame(event: String, payload: String): LiveEvent? = runCatching {
        when (event) {
            // "message": an old server that sent states without a name
            "state", "message" -> if (payload == "null") null else LiveEvent.State(json.decodeFromString<PlayerState>(payload))
            "clock" -> LiveEvent.Clock(json.decodeFromString<ClockFrame>(payload))
            "devices" -> LiveEvent.Devices(json.decodeFromString<List<DeviceInfo>>(payload))
            else -> null // hello, ping: signs of life only
        }
    }.getOrNull()

    companion object {
        const val DEFAULT_SERVER = "http://192.168.1.191:8787"
        private const val STREAM_SILENCE_MS = 45_000L
    }
}
