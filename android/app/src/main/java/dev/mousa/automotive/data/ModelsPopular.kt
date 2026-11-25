package dev.mousa.automotive.data

import kotlinx.serialization.Serializable

// Discover's popular playlists (docs/API.md "Popular playlists"; web/src/discover-playlists.ts).

/** A card of a popular shelf: Spotify's or YouTube Music's own playlist, with no library behind it yet. */
@Serializable
data class PopularCard(
    /** "spotify" | "youtube" */
    val source: String,
    val id: String,
    val title: String = "",
    val description: String = "",
    /** null: draw a generated cover */
    val coverUrl: String? = null,
    /** null when unknown (Spotify's embed stops at 100) */
    val trackCount: Int? = null,
    val url: String = "",
)

@Serializable
data class PopularShelf(
    val id: String,
    val title: String = "",
    val subtitle: String? = null,
    val cards: List<PopularCard> = emptyList(),
)

@Serializable
data class PopularShelvesResponse(val shelves: List<PopularShelf> = emptyList())

/** A track of a previewed playlist (a [YtItem] plus Spotify's 30-second clip). */
@Serializable
data class PopularTrack(
    val title: String = "",
    val subtitle: String = "",
    val artist: String = "",
    val thumbnailUrl: String? = null,
    /** YouTube tracks: preview by video id */
    val videoId: String? = null,
    /** Spotify tracks: a 30-second MP3, played straight from Spotify */
    val previewUrl: String? = null,
    val durationMs: Long = 0,
    val downloaded: Boolean = false,
    val trackId: Long? = null,
)

@Serializable
data class PopularDetailResponse(
    val playlist: PopularCard,
    val tracks: List<PopularTrack> = emptyList(),
    val truncated: Boolean = false,
)
