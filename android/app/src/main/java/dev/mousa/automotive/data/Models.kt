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
    val missing: Boolean = false,
    val addedAt: Long = 0,
    val playCount: Int = 0,
)

@Serializable
data class SearchResult(
    val videoId: String,
    val title: String,
    val artist: String = "",
    val channel: String? = null,
    val durationMs: Long = 0,
    val thumbnailUrl: String? = null,
    val downloaded: Boolean = false,
    val trackId: Long? = null,
    val viewCount: Long? = null,
    val kind: String = "song",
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
)

@Serializable
data class QueueItem(val index: Int, val track: Track)

/** A browser or app instance signed in to the account (`X-Mousa-Device`). */
@Serializable
data class DeviceInfo(val id: String, val name: String = "")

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
    val autoplay: Boolean = true,
    val context: String? = null,
    val queue: List<QueueItem> = emptyList(),
    val queueIndex: Int = 0,
    /** Queue indices in the order they play (identity without shuffle). */
    val playOrder: List<Int> = emptyList(),
    /** Where the current item sits in [playOrder]; -1 with nothing loaded. */
    val playOrderIndex: Int = -1,
    /** Songs the user queued ("Next in queue"), as queue indices in play order. */
    val queued: List<Int> = emptyList(),
    val updatedAt: Long = 0,
    val sessionId: String = "",
    /** The one device that plays the audio; the others are remote controls. */
    val activeDevice: DeviceInfo? = null,
    val devices: List<DeviceInfo> = emptyList(),
) {
    /** Where playback should be right now, extrapolating from the server anchor. */
    fun livePosition(now: Long = System.currentTimeMillis()): Long {
        val raw = positionMs + if (isPlaying) (now - positionUpdatedAt).coerceAtLeast(0) else 0
        val duration = if (durationMs > 0) durationMs else track?.durationMs ?: 0
        return if (duration > 0) raw.coerceAtMost(duration) else raw
    }

    /**
     * The queue in play order: [playOrder] mapped to items, falling back to queue order for a
     * server that sends no play order. Items the queue no longer holds are dropped.
     */
    fun inPlayOrder(): List<QueueItem> {
        if (queue.isEmpty()) return emptyList()
        val byIndex = queue.associateBy { it.index }
        val order = playOrder.mapNotNull { byIndex[it] }
        return if (order.isNotEmpty()) order else queue
    }

    /** The current item's position in [inPlayOrder], or -1. */
    fun currentPlayPosition(ordered: List<QueueItem> = inPlayOrder()): Int {
        if (track == null) return -1
        return ordered.indexOfFirst { it.index == queueIndex }
    }
}

/** The `clock` event: the position heartbeat, without the queue. */
@Serializable
data class ClockFrame(
    val updatedAt: Long = 0,
    val trackId: Long? = null,
    val queueIndex: Int = 0,
    val isPlaying: Boolean = false,
    val positionMs: Long = 0,
    val positionUpdatedAt: Long = 0,
    val durationMs: Long = 0,
)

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
)

@Serializable
data class TracksResponse(val tracks: List<Track> = emptyList(), val total: Int = 0)

@Serializable
data class RecentResponse(val tracks: List<Track> = emptyList())

@Serializable
data class SearchResponse(val query: String = "", val results: List<SearchResult> = emptyList())

@Serializable
data class PlaylistsResponse(val playlists: List<Playlist> = emptyList())

@Serializable
data class PlaylistDetail(val playlist: Playlist, val tracks: List<Track> = emptyList())

@Serializable
data class DownloadsResponse(val jobs: List<DownloadJob> = emptyList(), val active: Int = 0)

@Serializable
data class HealthResponse(
    val ok: Boolean = false,
    val version: String = "",
    val musicDir: String = "",
    val ytdlpAvailable: Boolean = false,
    val ytdlp: Boolean = false,
    val spotifyApi: Boolean = false,
    val authRequired: Boolean = false,
    val dbTracks: Int = 0,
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
