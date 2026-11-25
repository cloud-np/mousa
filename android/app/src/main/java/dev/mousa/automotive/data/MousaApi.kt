package dev.mousa.automotive.data

import dev.mousa.automotive.SettingsStore
import dev.mousa.automotive.offline.Connectivity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.map
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Headers
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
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

    private fun request(path: String, method: String, body: String? = null): Request =
        build(path, method, (body ?: "{}").toRequestBody(jsonMedia))

    /**
     * A request to [path] carrying this device's name and, when one is set, the Bearer token.
     * [body] is used for POST, PUT and PATCH only.
     */
    private fun build(path: String, method: String, body: RequestBody?, bearer: Boolean = true): Request {
        val builder = Request.Builder().url(url(path))
        if (bearer && settings.token.isNotBlank()) {
            builder.header("Authorization", "Bearer ${settings.token.trim()}")
        }
        // name this device on every call: the server lets one device play and the rest
        // be remote controls, and tells them apart by this id
        builder.header("X-Mousa-Device", settings.deviceId)
        builder.header("X-Mousa-Device-Name", encode(settings.deviceName))
        val payload = body ?: "{}".toRequestBody(jsonMedia)
        when (method) {
            "GET" -> builder.get()
            "POST" -> builder.post(payload)
            "PUT" -> builder.put(payload)
            "PATCH" -> builder.patch(payload)
            "DELETE" -> builder.delete()
        }
        return builder.build()
    }

    /** One answer: status, body text and headers (the Set-Cookie of a sign-in, the 200/201 of an import). */
    private class Reply(val code: Int, val text: String, val headers: Headers)

    /**
     * Blocking OkHttp call, deliberately confined to Dispatchers.IO.
     *
     * This must never run on the main thread: Android throws
     * NetworkOnMainThreadException, which is exactly what happened the first time the
     * app ran on an automotive emulator. Keeping the switch inside the client means no
     * caller can forget it.
     *
     * [timeoutMs] replaces the read timeout for this one call (0: none, for a library scan);
     * null keeps the client's.
     */
    private suspend fun send(request: Request, timeoutMs: Long? = null): Reply =
        withContext(Dispatchers.IO) {
            val call = if (timeoutMs == null) client else client.newBuilder()
                .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                .writeTimeout(if (timeoutMs == 0L) 0 else maxOf(timeoutMs, 20_000L), TimeUnit.MILLISECONDS)
                .build()
            val response = try {
                call.newCall(request).execute()
            } catch (error: IOException) {
                // never got an answer: whether the server is gone, the health probe decides
                Connectivity.reportFailure()
                throw error
            }
            response.use {
                noteAnswer(response.code, response.header("Content-Type"))
                val text = response.body?.string().orEmpty()
                if (!response.isSuccessful) throw apiError(response.code, text)
                Reply(response.code, text, response.headers)
            }
        }

    /**
     * Every answer says whether the server is there (web api.ts): mousa's own answers, errors
     * included, mean it is; a proxy's 502-504 page means the container is down. Without this,
     * a moment of "unreachable" held until the next health probe, however many requests went
     * through meanwhile, and the app stayed in offline mode ("Needs the server").
     */
    private fun noteAnswer(code: Int, contentType: String?) {
        if (code in 502..504 && contentType?.contains("application/json") != true) {
            Connectivity.reportFailure()
        } else {
            Connectivity.reportOk()
        }
    }

    private suspend fun execute(method: String, path: String, body: String? = null, timeoutMs: Long? = null): String =
        send(request(path, method, body), timeoutMs).text

    /**
     * The server's error answer as an ApiException. Mousa's own errors are
     * `{"error":{"code","message"}}` (a bare `{"error":"code"}` is tolerated); the sign-in
     * routes answer better-auth's flat `{"code","message"}`.
     */
    private fun apiError(status: Int, text: String): ApiException {
        var code: String? = null
        var message: String? = null
        runCatching {
            val root = json.parseToJsonElement(text).jsonObject
            val error = root["error"]
            when {
                error is JsonObject -> {
                    code = error["code"]?.jsonPrimitive?.contentOrNull
                    message = error["message"]?.jsonPrimitive?.contentOrNull
                }
                error is JsonPrimitive -> code = error.contentOrNull
                else -> {
                    code = root["code"]?.jsonPrimitive?.contentOrNull
                    message = root["message"]?.jsonPrimitive?.contentOrNull
                }
            }
        }
        val resolvedCode = code?.takeIf { it.isNotBlank() } ?: "http_$status"
        val resolvedMessage = message?.takeIf { it.isNotBlank() }
            ?: CODE_MESSAGES[resolvedCode]
            ?: "HTTP $status" + if (code.isNullOrBlank()) "" else " ($code)"
        return ApiException(status, resolvedCode, resolvedMessage)
    }

    private inline fun <reified T> decode(text: String): T = json.decodeFromString(text)

    private suspend inline fun <reified T> mutate(method: String, path: String, body: String? = null, timeoutMs: Long? = null): T =
        decode(execute(method, path, body, timeoutMs))

    /** A JSON object body built with the kotlinx builder (null values are left out). */
    private fun obj(block: JsonObjectBuilder.() -> Unit): String = buildJsonObject(block).toString()

    // ------------------------------------------------------------ endpoints: server and library

    /** `GET /api/health`: open; version, yt-dlp and Spotify availability, scan progress. */
    suspend fun health(): HealthResponse = decode(execute("GET", "/api/health"))

    /** `GET /api/tracks`: the library (this account's view), optionally filtered by [query] and sorted. */
    suspend fun tracks(
        limit: Int = 500,
        query: String? = null,
        sort: String? = null,
        order: String? = null,
        offset: Int = 0,
    ): TracksResponse {
        val search = buildString {
            append("/api/tracks?limit=").append(limit)
            if (offset > 0) append("&offset=").append(offset)
            if (!query.isNullOrBlank()) append("&q=").append(encode(query))
            if (!sort.isNullOrBlank()) append("&sort=").append(encode(sort))
            if (!order.isNullOrBlank()) append("&order=").append(encode(order))
        }
        return decode(execute("GET", search))
    }

    /** `GET /api/tracks/{id}`: one song (a download queued in an earlier visit that only kept its id). */
    suspend fun track(id: Long): Track = decode(execute("GET", "/api/tracks/$id"))

    /** `GET /api/artists`. */
    suspend fun artists(): ArtistsResponse = decode(execute("GET", "/api/artists"))

    /** `GET /api/stats`: library totals. */
    suspend fun stats(): StatsResponse = decode(execute("GET", "/api/stats"))

    /** `GET /api/recent`: this account's play history, newest first. */
    suspend fun recent(limit: Int = 50): RecentResponse = decode(execute("GET", "/api/recent?limit=$limit"))

    /** `DELETE /api/tracks/{id}`: [files] also removes the file from disk (409 `read_only` for an external library). */
    suspend fun deleteTrack(id: Long, files: Boolean = false): DeletedResponse =
        mutate("DELETE", "/api/tracks/$id?files=$files")

    /** `POST /api/library/scan`: answers only once the whole scan is done, which can take minutes (no timeout). */
    suspend fun scan(): ScanResponse = mutate("POST", "/api/library/scan", timeoutMs = 0)

    /** `GET /api/search`: YouTube Music search, results marked with what is already downloaded (30 s timeout). */
    suspend fun search(query: String, limit: Int = 20): SearchResponse =
        decode(execute("GET", "/api/search?q=${encode(query)}&limit=$limit", timeoutMs = 30_000))

    /** `GET /api/suggest`: search-box suggestions for [query]. */
    suspend fun suggest(query: String): SuggestResponse = decode(execute("GET", "/api/suggest?q=${encode(query)}"))

    // ------------------------------------------------------------ endpoints: Discover

    /** `GET /api/discover`: the library shelves (history, playlists, the library); instant. */
    suspend fun discover(): DiscoverResponse = decode(execute("GET", "/api/discover"))

    /** `GET /api/discover/youtube`: YouTube Music shelves; may take seconds cold, fails soft with [DiscoverYoutubeResponse.error] (45 s timeout). */
    suspend fun discoverYoutube(): DiscoverYoutubeResponse =
        decode(execute("GET", "/api/discover/youtube", timeoutMs = 45_000))

    /** `GET /api/discover/list`: the tracks of a YouTube album, playlist or radio ([videoId] seeds a radio); 502 `youtube_unavailable` when YouTube is out of reach. */
    suspend fun discoverList(playlistId: String, videoId: String? = null): DiscoverListResponse {
        val query = "playlistId=${encode(playlistId)}" + if (videoId.isNullOrEmpty()) "" else "&videoId=${encode(videoId)}"
        return decode(execute("GET", "/api/discover/list?$query", timeoutMs = 30_000))
    }

    /** `GET /api/discover/mood`: a moods and genres page ([params] is [MoodChip.params]). */
    suspend fun discoverMood(params: String): DiscoverMoodResponse =
        decode(execute("GET", "/api/discover/mood?params=${encode(params)}", timeoutMs = 30_000))

    // ------------------------------------------------------------ endpoints: downloads

    /** `GET /api/downloads`: the account's download jobs; [status] is "all", "queued", "running", "done", "error" or "canceled". */
    suspend fun downloads(status: String = "all"): DownloadsResponse =
        decode(execute("GET", if (status == "all") "/api/downloads" else "/api/downloads?status=${encode(status)}"))

    /** `POST /api/downloads` for one YouTube video. */
    suspend fun download(videoId: String, title: String, artist: String): DownloadsResponse =
        downloadItems(listOf(DownloadItem(videoId, title, artist)))

    /**
     * `POST /api/downloads`: queue several videos, optionally into [playlistId]. Songs the server
     * already holds come back in [DownloadsResponse.inLibrary] (added to the library at once, no job).
     * [query] downloads the best match for a text instead.
     */
    suspend fun downloadItems(items: List<DownloadItem>, playlistId: Long? = null, query: String? = null): DownloadsResponse =
        mutate(
            "POST",
            "/api/downloads",
            obj {
                if (items.isNotEmpty()) {
                    put(
                        "videoIds",
                        buildJsonArray {
                            for (item in items) add(
                                buildJsonObject {
                                    put("videoId", item.videoId)
                                    item.title?.let { put("title", it) }
                                    item.artist?.let { put("artist", it) }
                                    item.thumbnailUrl?.let { put("thumbnailUrl", it) }
                                },
                            )
                        },
                    )
                }
                query?.let { put("query", it) }
                playlistId?.let { put("playlistId", it) }
            },
        )

    /** `DELETE /api/downloads/{id}`: cancel or forget one job. */
    suspend fun cancelDownload(id: Long): DeletedResponse = mutate("DELETE", "/api/downloads/$id")

    /** `POST /api/downloads/clear`: forget the jobs with [status] ("all", "done", "error"...). */
    suspend fun clearDownloads(status: String = "all"): ClearedResponse =
        mutate("POST", "/api/downloads/clear", obj { put("status", status) })

    // ------------------------------------------------------------ endpoints: playlists

    /** `GET /api/playlists`. */
    suspend fun playlists(): PlaylistsResponse = decode(execute("GET", "/api/playlists"))

    /** `GET /api/playlists/{id}`: the playlist and its tracks in order. */
    suspend fun playlist(id: Long): PlaylistDetail = decode(execute("GET", "/api/playlists/$id"))

    /** `POST /api/playlists`: a new playlist, optionally with [trackIds] already in it. */
    suspend fun createPlaylist(name: String, trackIds: List<Long> = emptyList()): Playlist =
        mutate(
            "POST",
            "/api/playlists",
            obj {
                put("name", name)
                put("trackIds", buildJsonArray { trackIds.forEach { add(JsonPrimitive(it)) } })
            },
        )

    /** `PATCH /api/playlists/{id}`. */
    suspend fun renamePlaylist(id: Long, name: String): Playlist =
        mutate("PATCH", "/api/playlists/$id", obj { put("name", name) })

    /** `DELETE /api/playlists/{id}`. */
    suspend fun deletePlaylist(id: Long) {
        execute("DELETE", "/api/playlists/$id")
    }

    /** `POST /api/playlists/{id}/tracks` for one track; always returns 1 (see [addTracksToPlaylist] for the counts). */
    suspend fun addToPlaylist(playlistId: Long, trackId: Long): Int {
        // the endpoint returns {"added":n,"skipped":n}; we only care that it worked
        execute("POST", "/api/playlists/$playlistId/tracks", """{"trackIds":[$trackId]}""")
        return 1
    }

    /** `POST /api/playlists/{id}/tracks`: [AddedResponse.skipped] counts tracks the playlist already had. */
    suspend fun addTracksToPlaylist(playlistId: Long, trackIds: List<Long>): AddedResponse =
        mutate("POST", "/api/playlists/$playlistId/tracks", obj { put("trackIds", buildJsonArray { trackIds.forEach { add(JsonPrimitive(it)) } }) })

    /** `DELETE /api/playlists/{id}/tracks/{trackId}`. */
    suspend fun removeFromPlaylist(playlistId: Long, trackId: Long): DeletedResponse =
        mutate("DELETE", "/api/playlists/$playlistId/tracks/$trackId")

    /** `PUT /api/playlists/{id}/order`: [trackIds] is the whole playlist in its new order. */
    suspend fun reorderPlaylist(playlistId: Long, trackIds: List<Long>): OkResponse =
        mutate("PUT", "/api/playlists/$playlistId/order", obj { put("trackIds", buildJsonArray { trackIds.forEach { add(JsonPrimitive(it)) } }) })

    // ------------------------------------------------------------ endpoints: imports (whole-playlist background jobs)

    /** `GET /api/import/jobs`. */
    suspend fun importJobs(): ImportJobsResponse = decode(execute("GET", "/api/import/jobs"))

    /**
     * `POST /api/import/jobs`: start an import from a Spotify [url], pasted [text] (Exportify CSV or
     * JSON), or [likedSongs]; [name] names the playlist. [CreatedImport.existing]: this account already
     * had an active import of that source and it is returned instead (120 s timeout).
     */
    suspend fun createImportJob(url: String? = null, text: String? = null, name: String? = null, likedSongs: Boolean = false): CreatedImport {
        val body = obj {
            url?.let { put("url", it) }
            text?.let { put("text", it) }
            name?.let { put("name", it) }
            if (likedSongs) put("likedSongs", true)
        }
        val reply = send(request("/api/import/jobs", "POST", body), 120_000)
        val parsed = json.decodeFromString<CreateImportBody>(reply.text)
        return CreatedImport(parsed.job, existing = reply.code == 200, upgraded = parsed.upgraded, added = parsed.added)
    }

    /** `GET /api/import/jobs/{id}`: the job plus a page of its tracks ([tracks]: which ones to list). */
    suspend fun importJob(id: Long, tracks: ImportTrackFilter = ImportTrackFilter.Review, offset: Int = 0, limit: Int = 50): ImportJobDetail =
        decode(execute("GET", "/api/import/jobs/$id?tracks=${tracks.wire}&offset=$offset&limit=$limit"))

    /** `POST /api/import/jobs/{id}/{pause|resume|cancel}`. */
    suspend fun importJobAction(id: Long, action: ImportAction): ImportJobResponse =
        mutate("POST", "/api/import/jobs/$id/${action.wire}")

    /** `POST /api/import/jobs/{id}/pick`: choose the YouTube video for an ambiguous track (or retry a failed download). */
    suspend fun pickImportTrack(id: Long, position: Int, videoId: String): ImportPickResponse =
        mutate("POST", "/api/import/jobs/$id/pick", obj { put("position", position); put("videoId", videoId) })

    /** `POST /api/import/jobs/{id}/pick`: skip a track. */
    suspend fun skipImportTrack(id: Long, position: Int): ImportPickResponse =
        mutate("POST", "/api/import/jobs/$id/pick", obj { put("position", position); put("skip", true) })

    /** `POST /api/import/jobs/{id}/extend`: add the rest of a truncated list from pasted [text] (120 s timeout). */
    suspend fun extendImportJob(id: Long, text: String): ImportExtendResponse =
        mutate("POST", "/api/import/jobs/$id/extend", obj { put("text", text) }, timeoutMs = 120_000)

    /** `DELETE /api/import/jobs/{id}`. */
    suspend fun deleteImportJob(id: Long): DeletedResponse = mutate("DELETE", "/api/import/jobs/$id")

    // ------------------------------------------------------------ endpoints: Connect Spotify (tokens stay on the server)

    /** `GET /api/spotify/status`. */
    suspend fun spotifyStatus(): SpotifyStatus = decode(execute("GET", "/api/spotify/status"))

    /** `GET /api/spotify/playlists`: 400 `spotify_not_connected` until linked. */
    suspend fun spotifyPlaylists(offset: Int = 0, limit: Int = 50): SpotifyPlaylistsResponse =
        decode(execute("GET", "/api/spotify/playlists?offset=$offset&limit=$limit"))

    /** `DELETE /api/spotify/link`. */
    suspend fun spotifyDisconnect(): SpotifyDisconnectResponse = mutate("DELETE", "/api/spotify/link")

    /**
     * Where "Connect Spotify" goes: open this URL in a browser (Custom Tab / ACTION_VIEW). A browser
     * carries no Authorization header, so the device token rides in the query; the callback lands on
     * the server's own page afterwards.
     */
    fun spotifyConnectUrl(): String = url("/api/spotify/connect" + tokenSuffix("?"))

    // ------------------------------------------------------------ endpoints: player (the server owns the queue)

    /** `GET /api/player`. */
    suspend fun player(): PlayerState = decode(execute("GET", "/api/player"))

    /** `PUT /api/player/play` with no payload: resume (a finished queue starts again). */
    suspend fun play(): PlayerState = mutate("PUT", "/api/player/play", "{}")

    /** `PUT /api/player/pause`. */
    suspend fun pause(): PlayerState = mutate("PUT", "/api/player/pause")

    /** Pause, telling the server where this device's audio stopped (only the device that plays). */
    suspend fun pause(positionMs: Long): PlayerState =
        mutate("PUT", "/api/player/pause", """{"positionMs":${positionMs.coerceAtLeast(0)}}""")

    /** `PUT /api/player/transfer` to this device: "Listen here", resuming as well when [play]. */
    suspend fun transferHere(play: Boolean): PlayerState =
        mutate("PUT", "/api/player/transfer", """{"play":$play}""")

    /**
     * `PUT /api/player/transfer`: move playback to [deviceId] (this device when null). It becomes the
     * one device that plays; the others fall silent. [play] also resumes.
     */
    suspend fun transfer(deviceId: String? = null, play: Boolean? = null, positionMs: Long? = null): PlayerState =
        mutate(
            "PUT",
            "/api/player/transfer",
            obj {
                deviceId?.let { put("deviceId", it) }
                play?.let { put("play", it) }
                positionMs?.let { put("positionMs", it) }
            },
        )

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
        playerSync(state.sessionId, trackId, queueIndex, positionMs, isPlaying, state.updatedAt)

    /**
     * `PUT /api/player/sync`. 409 `session_changed` / `queue_changed` / `track_unavailable`: the queue
     * moved on elsewhere, take the server's state. [ifUpdatedAt]: apply only while the server still
     * holds the state with that updatedAt (a plain position correction).
     */
    suspend fun playerSync(
        sessionId: String,
        trackId: Long,
        queueIndex: Int,
        positionMs: Long,
        isPlaying: Boolean,
        ifUpdatedAt: Long? = null,
    ): PlayerState =
        mutate(
            "PUT",
            "/api/player/sync",
            obj {
                put("sessionId", sessionId)
                put("trackId", trackId)
                put("queueIndex", queueIndex)
                put("positionMs", positionMs.coerceAtLeast(0))
                put("isPlaying", isPlaying)
                ifUpdatedAt?.let { put("ifUpdatedAt", it) }
            },
        )

    /** `PUT /api/player/toggle`; [positionMs]: where this device's audio is, when it is the one playing. */
    suspend fun toggle(positionMs: Long? = null): PlayerState =
        mutate("PUT", "/api/player/toggle", positionMs?.let { """{"positionMs":${it.coerceAtLeast(0)}}""" })

    /** `PUT /api/player/next`. */
    suspend fun next(): PlayerState = mutate("PUT", "/api/player/next")

    /** `PUT /api/player/previous`; [skip]: to the previous song even past its first seconds (a swipe), not a restart. */
    suspend fun previous(skip: Boolean = false): PlayerState =
        mutate("PUT", "/api/player/previous", if (skip) """{"skip":true}""" else null)

    /** `PUT /api/player/seek`. */
    suspend fun seek(positionMs: Long): PlayerState =
        mutate("PUT", "/api/player/seek", """{"positionMs":$positionMs}""")

    /** `PUT /api/player/volume`. */
    suspend fun setVolume(volume: Float): PlayerState =
        mutate("PUT", "/api/player/volume", """{"volume":${volume.coerceIn(0f, 1f)}}""")

    /** `PUT /api/player/mute`: its own flag, not volume 0, so unmuting restores the previous level. */
    suspend fun setMuted(muted: Boolean): PlayerState =
        mutate("PUT", "/api/player/mute", """{"muted":$muted}""")

    /** `PUT /api/player/shuffle`. */
    suspend fun setShuffle(enabled: Boolean): PlayerState =
        mutate("PUT", "/api/player/shuffle", """{"enabled":$enabled}""")

    /** `PUT /api/player/repeat`; [mode] is "off", "all" or "one". */
    suspend fun setRepeat(mode: String): PlayerState =
        mutate("PUT", "/api/player/repeat", """{"mode":"$mode"}""")

    /** `PUT /api/player/autoplay`: more songs when the queue runs out. */
    suspend fun setAutoplay(enabled: Boolean): PlayerState =
        mutate("PUT", "/api/player/autoplay", """{"enabled":$enabled}""")

    /** `PUT /api/player/play` with one track. */
    suspend fun playTrack(trackId: Long): PlayerState =
        mutate("PUT", "/api/player/play", """{"trackId":$trackId}""")

    /**
     * `PUT /api/player/play` with a list. A null [startIndex] under shuffle starts on a random track;
     * [shuffle] sets the mode in the same call; [keepOrder] says [trackIds] are already in play order,
     * so shuffle does not reorder them; [queued]: that many tracks after the start are songs the user
     * queued (left out, the songs already queued stay queued).
     */
    suspend fun playQueue(
        trackIds: List<Long>,
        context: String?,
        startIndex: Int? = 0,
        shuffle: Boolean? = null,
        keepOrder: Boolean = false,
        queued: Int? = null,
    ): PlayerState =
        mutate(
            "PUT",
            "/api/player/play",
            obj {
                put("trackIds", buildJsonArray { trackIds.forEach { add(JsonPrimitive(it)) } })
                put("context", context)
                startIndex?.let { put("startIndex", it) }
                shuffle?.let { put("shuffle", it) }
                if (keepOrder) put("keepOrder", true)
                queued?.let { put("queued", it) }
            },
        )

    /** `POST /api/player/queue` with one track: [next] puts it right after the current one, else at the end. */
    suspend fun queueAdd(trackId: Long, next: Boolean = true): PlayerState =
        mutate("POST", "/api/player/queue", """{"trackId":$trackId,"next":$next}""")

    /** `POST /api/player/queue` with several tracks, in that order (a playlist added to the queue). */
    suspend fun queueAddMany(trackIds: List<Long>, next: Boolean = false): PlayerState =
        mutate(
            "POST",
            "/api/player/queue",
            obj {
                put("trackIds", buildJsonArray { trackIds.forEach { add(JsonPrimitive(it)) } })
                put("next", next)
            },
        )

    /** `DELETE /api/player/queue/{index}`: [index] is QueueItem.index. */
    suspend fun queueRemove(index: Int): PlayerState = mutate("DELETE", "/api/player/queue/$index")

    /** `POST /api/player/queue/clear`; [keepCurrent]: the playing song stays as the only entry, else everything stops. */
    suspend fun queueClear(keepCurrent: Boolean = false): PlayerState =
        mutate("POST", "/api/player/queue/clear", """{"keepCurrent":$keepCurrent}""")

    /**
     * `POST /api/player/queue/move`: an upcoming entry [index] goes in front of [before] (both
     * QueueItem.index; null: to the end), in play order. [trackId] guards against a queue that changed.
     */
    suspend fun queueMove(index: Int, before: Int?, trackId: Long): PlayerState =
        mutate(
            "POST",
            "/api/player/queue/move",
            obj {
                put("index", index)
                put("before", before)
                put("trackId", trackId)
            },
        )

    /** `POST /api/player/queue/sort`: the upcoming entries sorted by a track field ([by], or "reverse"); [desc] the other way round. */
    suspend fun queueSort(by: String, desc: Boolean? = null): PlayerState =
        mutate(
            "POST",
            "/api/player/queue/sort",
            obj {
                put("by", by)
                desc?.let { put("desc", it) }
            },
        )

    /** One line of this device's playback log, printed by the server as `[playback] ...` (docs/PLAYBACK.md). */
    suspend fun clientLog(message: String) {
        execute("POST", "/api/client-log", """{"entries":[{"at":${System.currentTimeMillis()},"msg":${quote(message.take(400))}}]}""")
    }

    /** `GET /api/sync/manifest`: everything this account's playlists hold (and, with [includeLibrary], the whole library) for offline use (30 s timeout). */
    suspend fun syncManifest(includeLibrary: Boolean = false): SyncManifest =
        decode(execute("GET", "/api/sync/manifest" + if (includeLibrary) "?library=1" else "", timeoutMs = 30_000))

    // ------------------------------------------------------------ endpoints: theme (per account)

    /** `GET /api/theme`: the account's look (null: the default) and its background images. */
    suspend fun theme(): ThemeAnswer = decode(execute("GET", "/api/theme"))

    /** `PUT /api/theme`. */
    suspend fun saveTheme(theme: ThemeSettings): ThemeAnswer =
        mutate("PUT", "/api/theme", json.encodeToString(ThemeSettings.serializer(), theme))

    /** `DELETE /api/theme`: back to the default look (uploaded images stay). */
    suspend fun resetTheme(): ThemeAnswer = mutate("DELETE", "/api/theme")

    /**
     * `POST /api/theme/backgrounds`: the picture itself is the body (the web client sends it raw, not
     * multipart; scale it down first, the server caps the size with 413 `too_large`). 120 s timeout.
     */
    suspend fun uploadBackground(image: ByteArray, mime: String = "image/jpeg"): ThemeUploadAnswer {
        val body = image.toRequestBody(mime.toMediaType())
        return decode(send(build("/api/theme/backgrounds", "POST", body), 120_000).text)
    }

    /** `DELETE /api/theme/backgrounds/{id}`. */
    suspend fun deleteBackground(id: String): ThemeAnswer = mutate("DELETE", "/api/theme/backgrounds/${encode(id)}")

    // ------------------------------------------------------------ endpoints: account and device tokens

    /** `GET /api/me`: who the server thinks this client is (user is null when not signed in), plus the sign-in options. Open: works without credentials. */
    suspend fun me(): MeResponse = decode(execute("GET", "/api/me"))

    /**
     * Sign in with an email address or a username and a password, then mint a device token for
     * this device; returns the token (the caller stores it as the Bearer token). It posts
     * `/api/auth/sign-in/email` — the server resolves a username to its account there — with
     * the `Origin` header the server's origin check requires, takes the session cookie from
     * `Set-Cookie`, then calls `POST /api/device-tokens` with that cookie (no Bearer).
     * Throws [ApiException] with the server's code and message: a wrong password is 401
     * `INVALID_EMAIL_OR_PASSWORD`, a closed account `EMAIL_NOT_ALLOWED`, and so on.
     */
    suspend fun signInWithEmail(email: String, password: String, label: String): String {
        val origin = baseUrl()
        val signIn = try {
            send(
                Request.Builder()
                    .url(url("/api/auth/sign-in/email"))
                    .header("Origin", origin)
                    .header("X-Mousa-Device", settings.deviceId)
                    .header("X-Mousa-Device-Name", encode(settings.deviceName))
                    .post(obj { put("email", email.trim()); put("password", password) }.toRequestBody(jsonMedia))
                    .build(),
            )
        } catch (error: ApiException) {
            throw ApiException(error.status, error.code, signInMessage(error))
        }
        val cookie = signIn.headers.values("Set-Cookie")
            .map { it.substringBefore(';').trim() }
            .filter { it.contains('=') }
            .joinToString("; ")
        if (cookie.isEmpty()) {
            throw ApiException(signIn.code, "session_not_set", "the server accepted the sign-in but sent no session")
        }
        val created = send(
            Request.Builder()
                .url(url("/api/device-tokens"))
                .header("Origin", origin)
                .header("Cookie", cookie)
                .header("X-Mousa-Device", settings.deviceId)
                .header("X-Mousa-Device-Name", encode(settings.deviceName))
                .post(obj { put("label", label) }.toRequestBody(jsonMedia))
                .build(),
        )
        val token = decode<CreatedDeviceToken>(created.text).token
        if (token.isBlank()) throw ApiException(created.code, "no_token", "the server did not return a device token")
        return token
    }

    /** better-auth's terse sign-in errors as something a person can act on (the web client's wording). */
    private fun signInMessage(error: ApiException): String = when {
        error.code == "PASSWORD_TOO_SHORT" || error.message.contains("password too short", true) ->
            "Password must be at least 4 characters."
        error.message.contains("invalid email or password", true) -> "Wrong email, username or password."
        error.code == "EMAIL_PASSWORD_SIGN_UP_DISABLED" || error.code == "EMAIL_NOT_ALLOWED" ->
            "This server does not take sign-ups. Ask the owner for an account."
        error.code == "EMAIL_NOT_VERIFIED" -> "This account is not activated yet. Ask the owner to set it up again."
        error.message.contains("too many requests", true) -> "Too many attempts. Wait a few seconds and try again."
        else -> error.message
    }

    /** `GET /api/device-tokens`: the account's device tokens (ids are display handles, never the secret). Needs a real account. */
    suspend fun deviceTokens(): DeviceTokensResponse = decode(execute("GET", "/api/device-tokens"))

    /** `POST /api/device-tokens`: mint a token for this signed-in account; [CreatedDeviceToken.token] is shown once. */
    suspend fun createDeviceToken(label: String): CreatedDeviceToken =
        mutate("POST", "/api/device-tokens", obj { put("label", label) })

    /**
     * `DELETE /api/device-tokens/{id}`. There is no sign-out call: the API never says which listed id
     * is this device's own token, so signing out is the caller forgetting the token locally (the
     * token stays valid until revoked here, e.g. from the device-tokens list).
     */
    suspend fun revokeDeviceToken(id: String): RevokedDeviceToken =
        mutate("DELETE", "/api/device-tokens/${encode(id)}")

    // ------------------------------------------------------------ media URLs (no headers on an image or audio request: the token rides in the query)

    /** "?token=..." (or "&token=...") when a device token is set, else empty. */
    private fun tokenSuffix(separator: String): String {
        val token = settings.token.trim()
        return if (token.isNotEmpty()) "${separator}token=${java.net.URLEncoder.encode(token, "UTF-8")}" else ""
    }

    /**
     * An absolute URL for something the server hands out as a relative path (`artUrl`, a playlist
     * `coverUrl`), with the token appended; a URL that is already absolute (a YouTube thumbnail) is
     * returned unchanged. Null stays null.
     */
    fun mediaUrl(pathOrUrl: String?): String? {
        if (pathOrUrl.isNullOrEmpty()) return null
        if (pathOrUrl.startsWith("http://") || pathOrUrl.startsWith("https://")) return pathOrUrl
        val sep = if (pathOrUrl.contains('?')) "&" else "?"
        return url(if (pathOrUrl.startsWith("/")) pathOrUrl else "/$pathOrUrl") + tokenSuffix(sep)
    }

    /** `GET /api/tracks/{id}/stream`: the audio for the player. */
    fun streamUrl(trackId: Long): String = url("/api/tracks/$trackId/stream" + tokenSuffix("?"))

    /** `GET /api/youtube/{videoId}/audio`: a search result's audio before it is downloaded (preview). */
    fun previewUrl(videoId: String): String = url("/api/youtube/${encode(videoId)}/audio" + tokenSuffix("?"))

    /** `GET /api/tracks/{id}/cover`: the cached cover of a track that has one. */
    fun trackCoverUrl(trackId: Long): String = url("/api/tracks/$trackId/cover" + tokenSuffix("?"))

    /** Cover art for a track: our own cached cover first, then the remote thumbnail. */
    fun coverUrl(track: Track): String? = coverUrl(track.artUrl, track.thumbnailUrl)

    /** Cover art from a track's [artUrl] (relative, ours) and [thumbnailUrl] (remote), as cards in Discover carry them. */
    fun coverUrl(artUrl: String?, thumbnailUrl: String?): String? =
        if (artUrl != null) mediaUrl(artUrl) else thumbnailUrl

    // ---- discover playlists / covers ----

    /** `GET /api/discover/playlists`: the popular Spotify / YouTube Music shelves; always 200, `[]` when nothing is reachable (45 s timeout). */
    suspend fun discoverPlaylists(): PopularShelvesResponse =
        decode(execute("GET", "/api/discover/playlists", timeoutMs = 45_000))

    /** `GET /api/discover/playlists/{source}/{id}`: one popular playlist's tracks; 502 `playlist_unavailable` when it cannot be read. */
    suspend fun discoverPlaylist(source: String, id: String): PopularDetailResponse =
        decode(execute("GET", "/api/discover/playlists/${encode(source)}/${encode(id)}", timeoutMs = 45_000))

    /** `POST /api/import/jobs` with `{youtubePlaylistId}`: import a YouTube Music playlist (120 s timeout). */
    suspend fun createYoutubePlaylistImport(youtubePlaylistId: String): CreatedImport {
        val reply = send(request("/api/import/jobs", "POST", obj { put("youtubePlaylistId", youtubePlaylistId) }), 120_000)
        val parsed = json.decodeFromString<CreateImportBody>(reply.text)
        return CreatedImport(parsed.job, existing = reply.code == 200, upgraded = parsed.upgraded, added = parsed.added)
    }

    /** `POST /api/playlists/{id}/cover`: the picture itself is the body (a JPEG scaled to a square first). Answers the playlist. */
    suspend fun uploadPlaylistCover(id: Long, image: ByteArray, mime: String = "image/jpeg"): Playlist =
        decode(send(build("/api/playlists/$id/cover", "POST", image.toRequestBody(mime.toMediaType())), 60_000).text)

    /** `DELETE /api/playlists/{id}/cover`: back to the source's picture (an imported playlist) or none. Answers the playlist. */
    suspend fun resetPlaylistCover(id: Long): Playlist = mutate("DELETE", "/api/playlists/$id/cover")

    // ---- end discover playlists / covers ----

    /** `GET /api/theme/backgrounds/{id}`: an uploaded background image. */
    fun backgroundUrl(id: String): String = url("/api/theme/backgrounds/${encode(id)}" + tokenSuffix("?"))

    private fun quote(value: String): String = json.encodeToString(String.serializer(), value)

    private fun encode(value: String): String = java.net.URLEncoder.encode(value, "UTF-8").replace("+", "%20")

    // ------------------------------------------------------------ live state

    /**
     * Server-sent player state: only the full `state` frames (the car and the notification need
     * nothing else). Reconnects forever with backoff; a dropped car connection must never wedge playback.
     */
    fun playerEvents(): Flow<PlayerState> = events().filterIsInstance<PlayerEvent.State>().map { it.state }

    /**
     * Every frame of `GET /api/player/events`: `state` (the full player state), `devices` (the
     * account's connected devices), `clock` (the position heartbeat without the queue) and `hello`
     * (the web build the server hands out). Reconnects forever with the same backoff as [playerEvents].
     */
    fun events(): Flow<PlayerEvent> = flow {
        var backoff = 1_000L
        while (currentCoroutineContext().isActive) {
            try {
                val path = "/api/player/events?device=${encode(settings.deviceId)}&deviceName=${encode(settings.deviceName)}"
                val call = streamClient.newCall(request(path, "GET"))
                call.execute().use { response ->
                    noteAnswer(response.code, response.header("Content-Type"))
                    if (!response.isSuccessful) throw ApiException(response.code, "sse", "SSE HTTP ${response.code}")
                    val source = response.body?.source() ?: throw IOException("SSE had no body")
                    backoff = 1_000L
                    // Each frame has its own shape. Decoding a `clock` or `devices` payload as a
                    // PlayerState (unknown keys ignored) would yield an empty queue and stop the
                    // music, so the decoder is chosen by the event name.
                    var event = "message"
                    while (currentCoroutineContext().isActive) {
                        val line = source.readUtf8Line() ?: break
                        when {
                            line.isEmpty() -> event = "message"
                            line.startsWith("event:") -> event = line.removePrefix("event:").trim()
                            line.startsWith("data:") -> {
                                // a frame arrived: the server is there (pings included)
                                Connectivity.reportOk()
                                val payload = line.removePrefix("data:").trim()
                                if (payload.isNotEmpty() && payload != "null") frameOf(event, payload)?.let { emit(it) }
                            }
                        }
                    }
                }
                delay(1_500)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                android.util.Log.w("mousa", "player events: ${error.javaClass.simpleName}: ${error.message}")
                if (error is IOException && error !is ApiException) Connectivity.reportFailure()
                delay(backoff)
                backoff = (backoff * 2).coerceAtMost(15_000L)
            }
        }
        // the reads below are blocking; never let them touch the main thread
    }.flowOn(Dispatchers.IO)

    /** One SSE frame as an event; null for a frame this client does not use or cannot read. */
    private fun frameOf(event: String, payload: String): PlayerEvent? = runCatching {
        when (event) {
            "state" -> PlayerEvent.State(json.decodeFromString<PlayerState>(payload))
            "devices" -> PlayerEvent.Devices(json.decodeFromString(ListSerializer(Device.serializer()), payload))
            "clock" -> PlayerEvent.Clock(json.decodeFromString<ClockFrame>(payload))
            "hello" -> PlayerEvent.Hello(json.decodeFromString<HelloFrame>(payload).build)
            "friends" -> PlayerEvent.Friends
            "gifts" -> PlayerEvent.Gifts(json.decodeFromString<GiftEvent>(payload)) // ---- song gifts ----
            else -> null
        }
    }.getOrNull()

    companion object {
        const val DEFAULT_SERVER = "https://music.cloud-np.eu"

        /** Readable text for error codes the server may send without a message of its own. */
        private val CODE_MESSAGES = mapOf(
            "queue_full" to "the queue is full - remove something first",
            "read_only" to "that track belongs to the external library and cannot be deleted here",
            "ytdlp_unavailable" to "yt-dlp is not available on the server, so nothing can be downloaded",
            "unauthorized" to "this server needs its access token",
            // ---- song gifts ----
            "not_friends" to "you can only send songs to friends",
            "already_opened" to "they already opened it, so it can't be unsent",
        )
    }

    // ---- friends & sharing ----

    /** `GET /api/people?q=`: the other accounts (never emails), filtered by name or exact email. */
    suspend fun people(query: String = ""): PeopleResponse =
        decode(execute("GET", "/api/people" + if (query.isBlank()) "" else "?q=${encode(query)}"))

    /** `GET /api/friends`: my friends and the requests in both directions. */
    suspend fun friends(): FriendsOverview = decode(execute("GET", "/api/friends"))

    /** `POST /api/friends/requests` by account id; 409 `already_requested` / `already_friends`. */
    suspend fun requestFriend(userId: String): FriendRequestResult =
        mutate("POST", "/api/friends/requests", obj { put("userId", userId) })

    /** `POST /api/friends/requests/{id}/accept`. */
    suspend fun acceptFriend(requestId: Long) {
        execute("POST", "/api/friends/requests/$requestId/accept")
    }

    /** `POST /api/friends/requests/{id}/decline`: declines, or cancels a request I sent. */
    suspend fun declineFriend(requestId: Long) {
        execute("POST", "/api/friends/requests/$requestId/decline")
    }

    /** `DELETE /api/friends/{userId}`. */
    suspend fun unfriend(userId: String) {
        execute("DELETE", "/api/friends/${encode(userId)}")
    }

    /** `PATCH /api/playlists/{id}/visibility` (owner only): "private", "friends" or "network". */
    suspend fun setVisibility(id: Long, visibility: String): Playlist =
        mutate("PATCH", "/api/playlists/$id/visibility", obj { put("visibility", visibility) })

    /** `GET /api/shared/playlists`: playlists others share with me, newest first. */
    suspend fun sharedPlaylists(): PlaylistsResponse = decode(execute("GET", "/api/shared/playlists"))

    /** `POST` / `DELETE /api/shared/playlists/{id}/follow`: keep a shared playlist in my list (read-only). */
    suspend fun followPlaylist(id: Long, follow: Boolean): FollowResponse =
        mutate(if (follow) "POST" else "DELETE", "/api/shared/playlists/$id/follow")

    /** `POST /api/shared/playlists/{id}/copy`: a new playlist of mine with the same songs. */
    suspend fun copyPlaylist(id: Long): Playlist = mutate("POST", "/api/shared/playlists/$id/copy")

    // ---- song gifts ----

    /** `GET /api/gifts[?with=userId]`: my sent and received gifts, newest first; [with] narrows to one person. */
    suspend fun gifts(with: String? = null): GiftsOverview =
        decode(execute("GET", "/api/gifts" + if (with.isNullOrBlank()) "" else "?with=${encode(with)}"))

    /** `POST /api/gifts`: 201 with the gift; 403 `not_friends`, 400 `invalid_field`, 404 when the track is gone. */
    suspend fun sendGift(gift: NewGift): Gift =
        mutate("POST", "/api/gifts", json.encodeToString(NewGift.serializer(), gift))

    /** `POST /api/gifts/{id}/open` (recipient): idempotent; the first open tells the sender. */
    suspend fun openGift(id: Long): Gift = mutate("POST", "/api/gifts/$id/open")

    /** `PUT /api/gifts/{id}/reaction` (recipient): null takes it back; opens a sealed gift too. */
    suspend fun reactToGift(id: Long, emoji: String?): Gift =
        mutate("PUT", "/api/gifts/$id/reaction", obj { put("emoji", emoji) })

    /** `DELETE /api/gifts/{id}` (sender): unsend while still sealed; 409 `already_opened` otherwise. */
    suspend fun unsendGift(id: Long) {
        execute("DELETE", "/api/gifts/$id")
    }
}
