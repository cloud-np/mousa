package dev.mousa.automotive.playback

import android.content.Context
import android.os.Bundle
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaConstants
import dev.mousa.automotive.data.MousaApi
import dev.mousa.automotive.data.Playlist
import dev.mousa.automotive.data.PlaylistDetail
import dev.mousa.automotive.data.QueueItem
import dev.mousa.automotive.data.Track
import java.util.concurrent.ConcurrentHashMap

/**
 * What the car's media centre can browse, and what picking an item there plays.
 *
 * The car's own media app is always allowed while driving — it is the one screen the car
 * never blocks — so everything a passenger needs is here: the queue, playlists, recently
 * played songs, all songs, and search.
 *
 * Media ids carry what to play: `pl:3:12:845` is "playlist 3 from its 13th song (track 845)",
 * `q:7` is "queue entry 7", `voice:<query>` is a spoken request.
 */
@OptIn(UnstableApi::class)
class LibraryCatalog(
    context: Context,
    private val api: MousaApi,
    private val repository: PlayerRepository,
) {
    private val appContext = context.applicationContext

    private val playlistCache = ConcurrentHashMap<Long, Cached<PlaylistDetail>>()
    @Volatile private var playlistsCache: Cached<List<Playlist>>? = null
    @Volatile private var recentCache: Cached<List<Track>>? = null
    @Volatile private var songsCache: Cached<List<Track>>? = null
    private val searchResults = ConcurrentHashMap<String, List<Track>>()

    // ------------------------------------------------------------ tree

    fun root(): MediaItem = folder(ROOT, "mousa", extras = rootExtras())

    /** Search is supported; songs are shown as lists. */
    fun rootExtras(): Bundle = Bundle().apply {
        putBoolean(SEARCH_SUPPORTED, true)
        putInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_PLAYABLE, MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_LIST_ITEM)
        putInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_BROWSABLE, MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_LIST_ITEM)
    }

    /** The root's children become the media centre's tabs: four at most. */
    private fun categories(): List<MediaItem> = listOf(
        folder(QUEUE, "Up next", mediaType = MediaMetadata.MEDIA_TYPE_PLAYLIST),
        folder(
            PLAYLISTS,
            "Playlists",
            mediaType = MediaMetadata.MEDIA_TYPE_FOLDER_PLAYLISTS,
            extras = Bundle().apply {
                putInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_BROWSABLE, MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_GRID_ITEM)
            },
        ),
        folder(RECENT, "Recent", mediaType = MediaMetadata.MEDIA_TYPE_PLAYLIST),
        folder(SONGS, "Songs", mediaType = MediaMetadata.MEDIA_TYPE_FOLDER_MIXED),
    )

    suspend fun children(parentId: String): List<MediaItem> = when {
        parentId == ROOT -> categories()
        parentId == QUEUE -> queueChildren()
        parentId == PLAYLISTS -> playlists().map { playlist ->
            folder(
                "pl:${playlist.id}",
                playlist.name,
                subtitle = "${playlist.trackCount} songs",
                artwork = Artwork.uriFor(appContext, playlist.coverUrl?.let { cover(it) }),
                mediaType = MediaMetadata.MEDIA_TYPE_PLAYLIST,
            )
        }
        parentId == RECENT -> recent().mapIndexed { i, track -> playable("recent:$i:${track.id}", track) }
        parentId == SONGS -> songs().mapIndexed { i, track -> playable("songs:$i:${track.id}", track) }
        parentId.startsWith("pl:") -> {
            val id = parentId.removePrefix("pl:").toLongOrNull()
            if (id == null) {
                emptyList()
            } else {
                val detail = playlist(id, fresh = true)
                val tracks = detail.tracks.filter { !it.missing }
                val actions = if (tracks.size > 1) {
                    listOf(action("pl:$id:shuffle", "Shuffle play", "${tracks.size} songs"))
                } else {
                    emptyList()
                }
                actions + detail.tracks.mapIndexedNotNull { i, track ->
                    if (track.missing) null else playable("pl:$id:$i:${track.id}", track)
                }
            }
        }
        else -> emptyList()
    }

    /** The queue from the current song on, in play order. */
    private suspend fun queueChildren(): List<MediaItem> {
        val state = repository.current() ?: return emptyList()
        val ordered = state.inPlayOrder()
        val from = ordered.indexOfFirst { it.index == state.queueIndex }.coerceAtLeast(0)
        return ordered.drop(from).take(QUEUE_LIMIT).map { queueItem(it) }
    }

    suspend fun item(mediaId: String): MediaItem? {
        if (mediaId == ROOT) return root()
        categories().firstOrNull { it.mediaId == mediaId }?.let { return it }
        val trackId = trackIdOf(mediaId)
        if (trackId != null) {
            val state = repository.state.value
            val track = state?.queue?.firstOrNull { it.track.id == trackId }?.track
                ?: songsCache?.value?.firstOrNull { it.id == trackId }
                ?: recentCache?.value?.firstOrNull { it.id == trackId }
            if (track != null) return playable(mediaId, track)
        }
        return null
    }

    // ------------------------------------------------------------ search

    suspend fun search(query: String): List<MediaItem> {
        val tracks = runCatching { api.tracks(limit = SEARCH_LIMIT, query = query).tracks }.getOrDefault(emptyList())
            .filter { !it.missing }
        searchResults[query] = tracks
        if (searchResults.size > 20) searchResults.keys.firstOrNull { it != query }?.let { searchResults.remove(it) }
        return searchItems(query, tracks)
    }

    fun searchResult(query: String): List<MediaItem>? = searchResults[query]?.let { searchItems(query, it) }

    private fun searchItems(query: String, tracks: List<Track>): List<MediaItem> =
        tracks.mapIndexed { i, track -> playable("search:${query.hashCode()}:$i:${track.id}", track) }

    // ------------------------------------------------------------ playing

    /** The session's playlist entry for a queue item. */
    fun queueItem(item: QueueItem): MediaItem = playable("q:${item.index}", item.track)

    /**
     * Play what [item] stands for. Requests that carry no id (a voice request such as "play
     * road trip on mousa") arrive with a search query instead.
     */
    suspend fun play(item: MediaItem) {
        val id = item.mediaId
        val query = item.requestMetadata.searchQuery
        when {
            id.isEmpty() || id.startsWith("voice:") -> playSpoken(query ?: id.removePrefix("voice:"))
            id.startsWith("q:") -> {
                val index = id.removePrefix("q:").toIntOrNull() ?: return
                val state = repository.current()
                if (state != null && state.track != null && state.queueIndex == index) {
                    if (!state.isPlaying || !repository.isActiveHere(state)) repository.resume()
                } else {
                    repository.jumpTo(index)
                }
            }
            id.startsWith("pl:") -> {
                val parts = id.split(":")
                val playlistId = parts.getOrNull(1)?.toLongOrNull() ?: return
                val detail = playlist(playlistId)
                val context = "playlist:$playlistId"
                when {
                    parts.getOrNull(2) == "shuffle" -> repository.playList(detail.tracks, context, shuffle = true)
                    parts.size >= 4 -> {
                        val start = positionOf(detail.tracks, parts[2].toIntOrNull(), parts[3].toLongOrNull())
                        repository.playList(detail.tracks, context, start)
                    }
                    else -> repository.playList(detail.tracks, context, 0)
                }
            }
            id.startsWith("recent:") -> {
                val parts = id.split(":")
                val tracks = recent()
                repository.playList(tracks, null, positionOf(tracks, parts.getOrNull(1)?.toIntOrNull(), parts.getOrNull(2)?.toLongOrNull()))
            }
            id.startsWith("songs:") -> {
                val parts = id.split(":")
                val tracks = songs()
                repository.playList(tracks, "library", positionOf(tracks, parts.getOrNull(1)?.toIntOrNull(), parts.getOrNull(2)?.toLongOrNull()))
            }
            id.startsWith("search:") -> {
                val parts = id.split(":")
                val trackId = parts.getOrNull(3)?.toLongOrNull() ?: return
                val tracks = searchResults.entries.firstOrNull { it.key.hashCode().toString() == parts.getOrNull(1) }?.value
                if (tracks == null) {
                    repository.playTrack(trackId)
                } else {
                    repository.playList(tracks, "search", positionOf(tracks, parts.getOrNull(2)?.toIntOrNull(), trackId))
                }
            }
            else -> trackIdOf(id)?.let { repository.playTrack(it) }
        }
    }

    suspend fun addToQueue(item: MediaItem) {
        val trackId = trackIdOf(item.mediaId) ?: return
        repository.queueAdd(trackId, next = false)
    }

    /** "Play <something> on mousa": a playlist by that name, else matching songs, else anything. */
    private suspend fun playSpoken(query: String) {
        val q = query.trim()
        if (q.isEmpty()) {
            val state = repository.current()
            if (state?.track != null) repository.resume() else repository.playList(songs(), "library", shuffle = true)
            return
        }
        val playlist = playlists().firstOrNull { it.name.equals(q, ignoreCase = true) }
            ?: playlists().firstOrNull { it.name.contains(q, ignoreCase = true) }
        if (playlist != null) {
            repository.playList(playlist(playlist.id).tracks, "playlist:${playlist.id}", 0)
            return
        }
        val tracks = runCatching { api.tracks(limit = SEARCH_LIMIT, query = q).tracks }.getOrDefault(emptyList())
        if (tracks.isNotEmpty()) {
            repository.playList(tracks, "search", 0)
        } else {
            repository.playList(songs(), "library", shuffle = true)
        }
    }

    // ------------------------------------------------------------ data

    private suspend fun playlists(): List<Playlist> =
        cached(playlistsCache) { api.playlists().playlists }.also { playlistsCache = it }.value

    private suspend fun playlist(id: Long, fresh: Boolean = false): PlaylistDetail {
        val held = playlistCache[id]
        if (!fresh && held != null && !held.stale()) return held.value
        return runCatching { api.playlist(id) }
            .onSuccess { playlistCache[id] = Cached(it) }
            .getOrElse { error -> held?.value ?: throw error }
    }

    private suspend fun recent(): List<Track> =
        cached(recentCache) { api.recent(RECENT_LIMIT).tracks.filter { !it.missing } }.also { recentCache = it }.value

    private suspend fun songs(): List<Track> =
        cached(songsCache) { api.tracks(limit = SONGS_LIMIT, sort = "added").tracks.filter { !it.missing } }
            .also { songsCache = it }.value

    private suspend fun <T> cached(held: Cached<T>?, load: suspend () -> T): Cached<T> {
        if (held != null && !held.stale()) return held
        return runCatching { Cached(load()) }.getOrElse { error -> held ?: throw error }
    }

    /** Forget what was read, so the next browse reads the server again. */
    fun invalidate() {
        playlistsCache = null
        recentCache = null
        songsCache = null
        playlistCache.clear()
    }

    private class Cached<T>(val value: T, private val at: Long = System.currentTimeMillis()) {
        fun stale(): Boolean = System.currentTimeMillis() - at > TTL_MS
    }

    // ------------------------------------------------------------ items

    private fun folder(
        id: String,
        title: String,
        subtitle: String? = null,
        artwork: android.net.Uri? = null,
        mediaType: Int = MediaMetadata.MEDIA_TYPE_FOLDER_MIXED,
        extras: Bundle? = null,
    ): MediaItem = MediaItem.Builder()
        .setMediaId(id)
        .setMediaMetadata(
            MediaMetadata.Builder()
                .setTitle(title)
                .setDisplayTitle(title)
                .setSubtitle(subtitle)
                .setArtworkUri(artwork)
                .setIsBrowsable(true)
                .setIsPlayable(false)
                .setMediaType(mediaType)
                .setExtras(extras)
                .build(),
        )
        .build()

    private fun action(id: String, title: String, subtitle: String?): MediaItem = MediaItem.Builder()
        .setMediaId(id)
        .setMediaMetadata(
            MediaMetadata.Builder()
                .setTitle(title)
                .setDisplayTitle(title)
                .setSubtitle(subtitle)
                .setIsBrowsable(false)
                .setIsPlayable(true)
                .setMediaType(MediaMetadata.MEDIA_TYPE_PLAYLIST)
                .build(),
        )
        .build()

    private fun playable(id: String, track: Track): MediaItem {
        val artist = track.artist.ifBlank { null }
        return MediaItem.Builder()
            .setMediaId(id)
            .setMediaMetadata(
                MediaMetadata.Builder()
                    .setTitle(track.title)
                    .setDisplayTitle(track.title)
                    .setArtist(artist)
                    .setSubtitle(artist)
                    .setAlbumTitle(track.album)
                    .setArtworkUri(Artwork.forTrack(appContext, track))
                    .setIsBrowsable(false)
                    .setIsPlayable(true)
                    .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC)
                    .build(),
            )
            .build()
    }

    private fun cover(path: String): String {
        if (path.startsWith("http://") || path.startsWith("https://")) return path
        // a server path (/api/playlists/3/cover): absolute, with the token
        val fake = Track(id = 0, title = "", artUrl = path)
        return api.coverUrl(fake) ?: api.url(path)
    }

    private fun positionOf(tracks: List<Track>, position: Int?, trackId: Long?): Int {
        if (position != null && tracks.getOrNull(position)?.id == trackId) return position
        if (trackId != null) tracks.indexOfFirst { it.id == trackId }.takeIf { it >= 0 }?.let { return it }
        return (position ?: 0).coerceIn(0, (tracks.size - 1).coerceAtLeast(0))
    }

    /** The track a playable media id names (its last part), if any. */
    private fun trackIdOf(mediaId: String): Long? {
        if (mediaId.startsWith("q:")) {
            val index = mediaId.removePrefix("q:").toIntOrNull() ?: return null
            return repository.state.value?.queue?.firstOrNull { it.index == index }?.track?.id
        }
        val last = mediaId.substringAfterLast(':', "")
        return if (mediaId.count { it == ':' } >= 2) last.toLongOrNull() else null
    }

    companion object {
        const val ROOT = "root"
        const val QUEUE = "queue"
        const val PLAYLISTS = "playlists"
        const val RECENT = "recent"
        const val SONGS = "songs"

        /** The legacy browser root's "search supported" flag. */
        private const val SEARCH_SUPPORTED = "android.media.browse.SEARCH_SUPPORTED"
        private const val TTL_MS = 30_000L
        private const val QUEUE_LIMIT = 100
        private const val RECENT_LIMIT = 50
        private const val SONGS_LIMIT = 500
        private const val SEARCH_LIMIT = 50
    }
}
