package dev.mousa.automotive.data

import kotlinx.serialization.Serializable

/** Wire models beyond the player and library basics: account, theme, imports, Spotify, Discover, sync. */

// ------------------------------------------------------------ account

/** GET /api/me: the signed-in account (null: nobody, or only the server token) and the sign-in options. */
@Serializable
data class MeResponse(
    val user: MeUser? = null,
    val signedIn: Boolean = false,
    val googleEnabled: Boolean = false,
    val requireLogin: Boolean = true,
    /** the MOUSA_TOKEN gate lets this client through (true when the server has no token) */
    val tokenAccepted: Boolean = true,
    /** the request carried only the shared server token */
    val tokenAccess: Boolean = false,
    /** people may create their own account (false: closed sign-up) */
    val signUpEnabled: Boolean = false,
    /** an account signs in with a username as well as an email address */
    val usernameEnabled: Boolean = false,
)

@Serializable
data class MeUser(
    val id: String = "",
    val name: String = "",
    val email: String? = null,
    /** the account's username, when it has one (it can sign in with this or the email) */
    val username: String? = null,
    val image: String? = null,
    val isAnonymous: Boolean = false,
    /** how the request was authenticated: "session", "token", "legacy"… */
    val via: String = "",
)

@Serializable
data class DeviceToken(
    val id: String,
    val label: String? = null,
    val createdAt: Long = 0,
    val lastUsedAt: Long? = null,
)

@Serializable
data class DeviceTokensResponse(val tokens: List<DeviceToken> = emptyList())

/** POST /api/device-tokens: [token] is the secret, shown once. */
@Serializable
data class CreatedDeviceToken(
    val token: String = "",
    val label: String = "",
    val tokens: List<DeviceToken> = emptyList(),
)

@Serializable
data class RevokedDeviceToken(val deleted: Boolean = false, val tokens: List<DeviceToken> = emptyList())

// ------------------------------------------------------------ library

@Serializable
data class DeletedResponse(val deleted: Boolean = false)

@Serializable
data class OkResponse(val ok: Boolean = false)

@Serializable
data class AddedResponse(val added: Int = 0, val skipped: Int = 0)

@Serializable
data class ArtistSummary(val name: String, val trackCount: Int = 0, val albumCount: Int = 0)

@Serializable
data class ArtistsResponse(val artists: List<ArtistSummary> = emptyList())

@Serializable
data class StatsResponse(
    val tracks: Int = 0,
    val playlists: Int = 0,
    val bytes: Long = 0,
    val downloadsActive: Int = 0,
)

@Serializable
data class SuggestResponse(val suggestions: List<String> = emptyList())

@Serializable
data class ClearedResponse(val cleared: Int = 0)

@Serializable
data class ClientLogResponse(val received: Int = 0)

// ------------------------------------------------------------ player events

/** SSE `clock`: the 5-second heartbeat without the queue (apply when updatedAt and trackId match). */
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

/** One frame of GET /api/player/events (see [MousaApi.events]). */
sealed interface PlayerEvent {
    data class State(val state: PlayerState) : PlayerEvent
    data class Devices(val devices: List<Device>) : PlayerEvent
    data class Clock(val clock: ClockFrame) : PlayerEvent

    /** The web client build the server hands out now, said on every open. */
    data class Hello(val build: String) : PlayerEvent

    /** The account's friends or friend requests changed: reload GET /api/friends. */
    data object Friends : PlayerEvent

    /** ---- song gifts ---- something happened to a gift involving me: reload GET /api/gifts. */
    data class Gifts(val event: GiftEvent) : PlayerEvent
}

@Serializable
internal data class HelloFrame(val build: String = "")

// ------------------------------------------------------------ offline sync

@Serializable
data class SyncPlaylist(
    val id: Long,
    val name: String = "",
    val updatedAt: Long = 0,
    val trackIds: List<Long> = emptyList(),
)

/** GET /api/sync/manifest: the account's playlists (ids only) plus every track they reference. */
@Serializable
data class SyncManifest(
    val playlists: List<SyncPlaylist> = emptyList(),
    val tracks: List<Track> = emptyList(),
    /** with ?library=1: every playable library track id, newest first */
    val libraryTrackIds: List<Long>? = null,
)

// ------------------------------------------------------------ theme

/** The colours a theme sets, each "#rrggbb". Defaults are mousa's own look. */
@Serializable
data class ThemeColors(
    val bg: String = "#0b0b0d",
    val bgSoft: String = "#121215",
    val bgRaised: String = "#17171b",
    val bgHover: String = "#1e1e23",
    val line: String = "#26262c",
    val text: String = "#f2f2f4",
    val textDim: String = "#a5a5ad",
    val accent: String = "#1db954",
    val danger: String = "#e5484d",
    val warn: String = "#f5a524",
)

@Serializable
data class ThemeBackgroundSettings(
    /** one of the account's own backgrounds (ThemeBackground.id), or none */
    val id: String? = null,
    /** how much of the image shows, 0.05 to 1 */
    val strength: Double = 0.35,
    /** in px, 0 to 30 */
    val blur: Double = 0.0,
    /** "even", "bottom" or "vignette" */
    val fade: String = "bottom",
)

/** One account's look (GET / PUT /api/theme). */
@Serializable
data class ThemeSettings(
    /** the preset the colours came from; null once they were changed by hand */
    val preset: String? = null,
    val colors: ThemeColors = ThemeColors(),
    val background: ThemeBackgroundSettings = ThemeBackgroundSettings(),
)

/** An image an account uploaded for its background. */
@Serializable
data class ThemeBackground(
    val id: String,
    val type: String = "",
    val bytes: Long = 0,
    val createdAt: Long = 0,
)

/** Every /api/theme answer: the account's look (null: the default) and its background images. */
@Serializable
data class ThemeAnswer(
    val theme: ThemeSettings? = null,
    val backgrounds: List<ThemeBackground> = emptyList(),
)

/** POST /api/theme/backgrounds: the answer plus the new image. */
@Serializable
data class ThemeUploadAnswer(
    val theme: ThemeSettings? = null,
    val backgrounds: List<ThemeBackground> = emptyList(),
    val background: ThemeBackground? = null,
)

// ------------------------------------------------------------ imports

@Serializable
data class ImportCounts(
    /** matched to a YouTube video (download queued or done) */
    val matched: Int = 0,
    val alreadyInLibrary: Int = 0,
    /** ambiguous: candidates exist, needs a human pick */
    val review: Int = 0,
    /** nothing usable found */
    val unmatched: Int = 0,
    /** the user chose to skip */
    val skipped: Int = 0,
    /** now actually in the playlist */
    val placed: Int = 0,
)

/** A whole-playlist import working through its list in the background. */
@Serializable
data class ImportJob(
    val id: Long,
    /** the mousa playlist being filled */
    val playlistId: Long = 0,
    val name: String = "",
    /** "spotify", "liked" or "pasted" */
    val source: String = "spotify",
    /** how the list was read: "api", "embed" or "pasted" */
    val via: String = "api",
    val sourceUrl: String? = null,
    /** "running", "waiting", "paused", "done", "canceled" or "error" */
    val status: String = "running",
    val total: Int = 0,
    val processed: Int = 0,
    val batchSize: Int = 0,
    val counts: ImportCounts = ImportCounts(),
    /** this job's downloads still queued or running */
    val pendingDownloads: Int = 0,
    /** matched tracks whose download failed or was canceled (pick them again to retry) */
    val downloadsFailed: Int = 0,
    /** the source only gave part of the list (embed: first 100) */
    val truncated: Boolean = false,
    val truncatedReason: String? = null,
    val nextBatchAt: Long? = null,
    val waitingReason: String? = null,
    val error: String? = null,
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
    val finishedAt: Long? = null,
)

@Serializable
data class ImportJobTrack(
    /** 0-based position in the source list (= playlist order) */
    val position: Int,
    val title: String = "",
    val artist: String = "",
    val album: String? = null,
    val durationMs: Long? = null,
    /** "pending", "matched", "already-in-library", "ambiguous", "unmatched" or "skipped" */
    val status: String = "pending",
    val confidence: Double = 0.0,
    val match: SearchResult? = null,
    val alternatives: List<SearchResult> = emptyList(),
    /** the library track, once it exists */
    val trackId: Long? = null,
    val placed: Boolean = false,
    /** why a matched track never arrived; null otherwise */
    val downloadError: String? = null,
)

@Serializable
data class ImportJobsResponse(val jobs: List<ImportJob> = emptyList())

/** GET /api/import/jobs/{id}. */
@Serializable
data class ImportJobDetail(
    val job: ImportJob,
    val tracks: List<ImportJobTrack> = emptyList(),
    val tracksTotal: Int = 0,
)

@Serializable
data class ImportJobResponse(val job: ImportJob)

@Serializable
data class ImportPickResponse(val job: ImportJob, val track: ImportJobTrack? = null)

@Serializable
data class ImportExtendResponse(val job: ImportJob, val added: Int = 0)

/**
 * POST /api/import/jobs, reduced like the web client does: [existing] is true when the server
 * answered 200 (an active import of the same source was returned), [upgraded] when an earlier
 * 100-track import now reads the whole list, with [added] more tracks.
 */
data class CreatedImport(val job: ImportJob, val existing: Boolean, val upgraded: Boolean, val added: Int)

@Serializable
internal data class CreateImportBody(val job: ImportJob, val upgraded: Boolean = false, val added: Int = 0)

/** What to do with a running import: POST /api/import/jobs/{id}/{wire}. */
enum class ImportAction(val wire: String) { Pause("pause"), Resume("resume"), Cancel("cancel") }

/** One video for POST /api/downloads; everything but [videoId] is a hint the server may replace. */
data class DownloadItem(
    val videoId: String,
    val title: String? = null,
    val artist: String? = null,
    val thumbnailUrl: String? = null,
)

/** Which of a job's tracks to list. */
enum class ImportTrackFilter(val wire: String) { Review("review"), Failed("failed"), All("all") }

// ------------------------------------------------------------ Spotify

/** GET /api/spotify/status. */
@Serializable
data class SpotifyStatus(
    val configured: Boolean = false,
    val connected: Boolean = false,
    val displayName: String? = null,
    val spotifyUserId: String? = null,
    /** the exact URI to register in the Spotify dashboard */
    val redirectUri: String = "",
    val scopes: List<String> = emptyList(),
)

@Serializable
data class SpotifyPlaylistSummary(
    val id: String,
    val name: String = "",
    val url: String = "",
    val owner: String? = null,
    val ownedByMe: Boolean = false,
    val collaborative: Boolean = false,
    val trackCount: Int = 0,
    val imageUrl: String? = null,
    /** owned or collaborative: the whole list can be read; anything else only its first 100 */
    val fullImport: Boolean = false,
)

@Serializable
data class SpotifyLikedSongs(val trackCount: Int = 0)

@Serializable
data class SpotifyPlaylistsResponse(
    val playlists: List<SpotifyPlaylistSummary> = emptyList(),
    val total: Int = 0,
    val likedSongs: SpotifyLikedSongs? = null,
)

@Serializable
data class SpotifyDisconnectResponse(val connected: Boolean = false)

// ------------------------------------------------------------ Discover

/** One YouTube Music card: type is "song", "video", "album", "playlist" or "artist". */
@Serializable
data class YtItem(
    val type: String = "song",
    val title: String = "",
    /** "Album - Artist", "Artist - 2.2B plays", as YouTube Music words it */
    val subtitle: String = "",
    val artist: String = "",
    val thumbnailUrl: String? = null,
    /** songs and videos */
    val videoId: String? = null,
    /** albums and playlists: the watch playlist that lists their tracks */
    val playlistId: String? = null,
    val durationMs: Long = 0,
    /** already a library track (songs and videos only) */
    val downloaded: Boolean = false,
    val trackId: Long? = null,
)

/** A "Moods & genres" tile: opens [MousaApi.discoverMood] with [params]. */
@Serializable
data class MoodChip(val title: String = "", val params: String = "", val color: String? = null)

@Serializable
data class ArtistCard(
    val name: String = "",
    val trackCount: Int = 0,
    val plays: Int = 0,
    val artTrackId: Long? = null,
    val artUrl: String? = null,
    val thumbnailUrl: String? = null,
)

@Serializable
data class PlaylistCover(val artUrl: String? = null, val thumbnailUrl: String? = null)

@Serializable
data class PlaylistCard(val playlist: Playlist, val covers: List<PlaylistCover> = emptyList())

/**
 * A Discover shelf. [layout] says which one list is filled: "tracks" ([tracks]), "artists"
 * ([artists]), "playlists" ([playlists]), "youtube" ([items]) or "moods" ([moods]).
 */
@Serializable
data class Shelf(
    val id: String = "",
    val title: String = "",
    val subtitle: String? = null,
    /** "library" or "youtube" */
    val source: String = "library",
    /** where the shelf goes on the page; library and YouTube shelves interleave by it */
    val order: Int = 0,
    /** a radio shelf: the YouTube playlist "Show all" lists in full (with [seedVideoId]) */
    val playlistId: String? = null,
    val seedVideoId: String? = null,
    val layout: String = "tracks",
    val tracks: List<Track> = emptyList(),
    val artists: List<ArtistCard> = emptyList(),
    val playlists: List<PlaylistCard> = emptyList(),
    val items: List<YtItem> = emptyList(),
    val moods: List<MoodChip> = emptyList(),
)

@Serializable
data class DiscoverResponse(val shelves: List<Shelf> = emptyList())

@Serializable
data class DiscoverYoutubeResponse(val shelves: List<Shelf> = emptyList(), val error: String? = null)

@Serializable
data class DiscoverListResponse(val playlistId: String = "", val items: List<YtItem> = emptyList())

@Serializable
data class DiscoverMoodResponse(val title: String? = null, val shelves: List<Shelf> = emptyList())
