package dev.mousa.automotive.data

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Wire models. These mirror docs/API.md exactly; unknown fields are ignored so a
 * newer server never breaks an older client.
 */

@Serializable
data class Track(
    val id: Long,
    val videoId: String? = null,
    val title: String,
    val rawTitle: String? = null,
    val artist: String = "",
    val album: String? = null,
    val durationMs: Long = 0,
    val fileName: String = "",
    val fileSize: Long = 0,
    val mime: String = "audio/mp4",
    val thumbnailUrl: String? = null,
    val artUrl: String? = null,
    val channel: String? = null,
    val source: String = "youtube",
    val addedAt: Long = 0,
    val playCount: Int = 0,
    val filePath: String = "",
    val downloaded: Boolean = true,
    val lastPlayedAt: Long? = null,
    /** Album tags, when the file has them (newer servers only). */
    val albumArtist: String? = null,
    val trackNumber: Int? = null,
    val discNumber: Int? = null,
    /** Lives in an external library (e.g. Lidarr): it can be played but not deleted here. */
    val readOnly: Boolean = false,
    /** The file is temporarily gone from disk. It stays in playlists but cannot play. */
    val missing: Boolean = false,
)

@Serializable
data class SearchResult(
    val videoId: String,
    val title: String,
    val rawTitle: String = "",
    val artist: String = "",
    val channel: String? = null,
    val durationMs: Long = 0,
    val thumbnailUrl: String? = null,
    val downloaded: Boolean = false,
    val trackId: Long? = null,
    val viewCount: Long? = null,
    /** "song" for the YouTube Music catalogue, "video" for user uploads. */
    val kind: String = "song",
    val score: Double = 0.0,
)

@Serializable
data class Playlist(
    val id: Long,
    val name: String,
    val description: String? = null,
    val coverUrl: String? = null,
    val source: String = "user",
    val sourceUrl: String? = null,
    val trackCount: Int = 0,
    val totalDurationMs: Long = 0,
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
    // ---- friends & sharing ----
    /** Who may see it: "private" (default), "friends" or "network" (everyone on this server). */
    val visibility: String = "private",
    /** Someone else's playlist (followed, or opened from a friend): it cannot be edited. */
    val readOnly: Boolean = false,
    /** The owner, on a playlist that is not mine. */
    val owner: PersonRef? = null,
    /** Whether I follow it (shared playlist views). */
    val following: Boolean = false,
)

@Serializable
data class QueueItem(val index: Int, val track: Track)

@Serializable
data class PlayerState(
    val track: Track? = null,
    val isPlaying: Boolean = false,
    val positionMs: Long = 0,
    val positionUpdatedAt: Long = 0,
    val durationMs: Long = 0,
    val volume: Float = 0.8f,
    val muted: Boolean = false,
    val shuffle: Boolean = false,
    val repeat: String = "off",
    val context: String? = null,
    val autoplay: Boolean = true,
    val queue: List<QueueItem> = emptyList(),
    val queueIndex: Int = 0,
    /** Queue indices in the order they play (identity without shuffle). */
    val playOrder: List<Int> = emptyList(),
    /** Where the current item sits in [playOrder]; -1 with nothing loaded. */
    val playOrderIndex: Int = -1,
    /** The songs the user queued, next after the current one (queue indices, in play order). */
    val queued: List<Int> = emptyList(),
    /** Monotonic per account; bumps only on a real change. */
    val updatedAt: Long = 0,
    val sessionId: String = "",
    /** The one device that plays the audio; every other device is a remote control. */
    val activeDevice: Device? = null,
    val devices: List<Device> = emptyList(),
) {
    /** The queue in play order, and where the current item sits in it. */
    fun itemsInPlayOrder(): Pair<List<QueueItem>, Int> {
        val byIndex = queue.associateBy { it.index }
        val order = playOrder.ifEmpty { queue.map { it.index } }
        val items = order.mapNotNull { byIndex[it] }
        val current = items.indexOfFirst { it.index == queueIndex }
        return items to current
    }

    /** Where playback should be right now, extrapolating from the server anchor. */
    fun livePosition(now: Long = System.currentTimeMillis()): Long =
        positionMs + if (isPlaying) (now - positionUpdatedAt).coerceAtLeast(0) else 0
}

@Serializable
data class Device(val id: String, val name: String = "")

@Serializable
data class RecentResponse(val tracks: List<Track> = emptyList())

@Serializable
data class DownloadJob(
    val id: Long,
    val videoId: String,
    val title: String = "",
    val artist: String = "",
    val thumbnailUrl: String? = null,
    val status: String = "queued",
    val progress: Float = 0f,
    val speed: String? = null,
    val eta: String? = null,
    val error: String? = null,
    val trackId: Long? = null,
    val playlistId: Long? = null,
    val position: Int? = null,
    val createdAt: Long = 0,
    val startedAt: Long? = null,
    val finishedAt: Long? = null,
)

@Serializable
data class TracksResponse(val tracks: List<Track> = emptyList(), val total: Int = 0)

@Serializable
data class SearchResponse(val query: String = "", val results: List<SearchResult> = emptyList())

@Serializable
data class PlaylistsResponse(val playlists: List<Playlist> = emptyList())

@Serializable
data class PlaylistDetail(
    val playlist: Playlist,
    val tracks: List<Track> = emptyList(),
    /** `addedAt[i]`: when `tracks[i]` went into the playlist (an older server leaves it out). */
    val addedAt: List<Long> = emptyList(),
)

@Serializable
data class DownloadsResponse(
    val jobs: List<DownloadJob> = emptyList(),
    val active: Int = 0,
    /** POST /api/downloads: songs already on the server, added to the library at once (no job). */
    val inLibrary: List<InLibrary> = emptyList(),
)

@Serializable
data class InLibrary(val videoId: String, val trackId: Long)

@Serializable
data class HealthResponse(
    val ok: Boolean = false,
    val version: String = "",
    val musicDir: String = "",
    val ytdlpAvailable: Boolean = false,
    val spotifyApi: Boolean = false,
    val authRequired: Boolean = false,
    val dbTracks: Int = 0,
    val ytdlpError: String? = null,
    val scan: ScanState? = null,
)

@Serializable
data class ScanState(
    val scanning: Boolean = false,
    val done: Int = 0,
    val total: Int = 0,
    val lastReport: ScanResponse? = null,
)

@Serializable
data class ImportResponse(
    val playlist: Playlist,
    val matched: Int = 0,
    val enqueued: Int = 0,
    @SerialName("alreadyInLibrary") val alreadyInLibrary: Int = 0,
)

@Serializable
data class ScanResponse(val added: Int = 0, val updated: Int = 0, val removed: Int = 0, val files: Int = 0)

@Serializable
data class ApiErrorBody(val code: String = "", val message: String = "")

@Serializable
data class ApiErrorEnvelope(val error: ApiErrorBody? = null)
