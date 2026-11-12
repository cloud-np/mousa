package dev.mousa.automotive.playback

import android.app.PendingIntent
import android.content.Intent
import android.os.Bundle
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSession.MediaItemsWithStartPosition
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.ListenableFuture
import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.MainActivity
import dev.mousa.automotive.MousaApplication
import dev.mousa.automotive.data.ApiException
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.data.Track
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.guava.future

/**
 * The media session, and the library Android Auto browses.
 *
 * - On the phone it puts mousa in the notification and on the lock screen; in the car it is
 *   what Android Auto (and Android Automotive OS) lists as a media app: tabs for Recently
 *   played, Playlists and Songs, voice search ("play … on mousa"), and the now-playing
 *   screen with play/pause and next/previous.
 * - Choosing a song starts that list on the server (as the web app does) and moves playback
 *   to this phone. The queue stays the server's: see [PlayerHolder].
 * - It keeps the server's event stream open while it runs, so the car follows changes made
 *   anywhere with no screen of the app open.
 */
@OptIn(UnstableApi::class)
class PlaybackService : MediaLibraryService() {

    private var session: MediaLibrarySession? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var container: AppContainer

    override fun onCreate() {
        super.onCreate()
        container = (application as MousaApplication).container
        PlayerHolder.attach(this, container)
        container.playerSync.start()

        val sessionActivity = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

        session = MediaLibrarySession.Builder(this, PlayerHolder.sessionPlayer(this), LibraryCallback())
            .setSessionActivity(sessionActivity)
            .build()
            // Media3 shows the media notification (and starts the foreground service) for
            // the sessions it knows, and it learns of one when a controller connects. In
            // the car Android Auto connects; on the phone nothing does, so without this
            // the music played with no notification and nothing on the lock screen.
            .also { addSession(it) }
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? = session

    override fun onTaskRemoved(rootIntent: Intent?) {
        val player = PlayerHolder.current
        // swiping the app away stops the service only when nothing plays here
        if (player == null || !player.playWhenReady || player.mediaItemCount == 0) stopSelf()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        container.playerSync.stop()
        scope.cancel()
        session?.release()
        session = null
        super.onDestroy()
    }

    // ------------------------------------------------------------ the library

    private inner class LibraryCallback : MediaLibrarySession.Callback {

        override fun onGetLibraryRoot(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<MediaItem>> =
            immediate(LibraryResult.ofItem(folder(ROOT, "mousa"), params))

        override fun onGetChildren(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            parentId: String,
            page: Int,
            pageSize: Int,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> = scope.future {
            try {
                val children = children(parentId)
                    ?: return@future LibraryResult.ofError(LibraryResult.RESULT_ERROR_BAD_VALUE)
                LibraryResult.ofItemList(page(children, page, pageSize), params)
            } catch (error: Exception) {
                failure(error)
            }
        }

        override fun onGetItem(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            mediaId: String,
        ): ListenableFuture<LibraryResult<MediaItem>> {
            val item = when (mediaId) {
                ROOT -> folder(ROOT, "mousa")
                RECENT, PLAYLISTS, SONGS -> folder(mediaId, title(mediaId))
                else -> null
            }
            return immediate(
                if (item != null) LibraryResult.ofItem(item, null)
                else LibraryResult.ofError(LibraryResult.RESULT_ERROR_NOT_SUPPORTED),
            )
        }

        override fun onSearch(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            query: String,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<Void>> = scope.future {
            val count = runCatching { searchLibrary(query).size }.getOrDefault(0)
            session.notifySearchResultChanged(browser, query, count, params)
            LibraryResult.ofVoid()
        }

        override fun onGetSearchResult(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            query: String,
            page: Int,
            pageSize: Int,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> = scope.future {
            try {
                val tracks = searchLibrary(query)
                val items = tracks.map { playable("$SEARCH_PREFIX${it.id}", it) }
                LibraryResult.ofItemList(page(items, page, pageSize), params)
            } catch (error: Exception) {
                failure(error)
            }
        }

        /**
         * A song chosen in the car (or "play … on mousa"): start its list on the server, move
         * playback here, and hand Media3 the server's queue to play.
         */
        override fun onSetMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: MutableList<MediaItem>,
            startIndex: Int,
            startPositionMs: Long,
        ): ListenableFuture<MediaItemsWithStartPosition> = scope.future {
            val chosen = mediaItems.getOrNull(startIndex.coerceAtLeast(0)) ?: mediaItems.first()
            val state = startOnServer(chosen)
            container.playerSync.publish(state)
            // The player now holds the server's queue (publish applied it); hand Media3
            // the same items so its setMediaItems changes nothing.
            val player = PlayerHolder.current
            val items = kotlinx.coroutines.withContext(Dispatchers.Main) {
                player?.let { p -> (0 until p.mediaItemCount).map { p.getMediaItemAt(it) } }.orEmpty()
            }
            val index = kotlinx.coroutines.withContext(Dispatchers.Main) { player?.currentMediaItemIndex ?: 0 }
            MediaItemsWithStartPosition(items, index, state.livePosition())
        }

        override fun onAddMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: MutableList<MediaItem>,
        ): ListenableFuture<MutableList<MediaItem>> = scope.future {
            // "add to queue" from a controller: queue each song on the server
            val ids = mediaItems.mapNotNull { trackIdOf(it.mediaId) }
            if (ids.isNotEmpty()) {
                ids.forEach { container.api.queueAdd(it, next = false) }
                container.playerSync.publish(container.api.player())
            }
            // nothing for Media3 to add itself: the server's queue reaches the player via applyState
            mutableListOf()
        }
    }

    // ------------------------------------------------------------ server calls

    private suspend fun children(parentId: String): List<MediaItem>? {
        val api = container.api
        return when {
            parentId == ROOT -> listOf(
                folder(RECENT, title(RECENT)),
                folder(PLAYLISTS, title(PLAYLISTS)),
                folder(SONGS, title(SONGS)),
            )

            parentId == RECENT -> api.recent(RECENT_LIMIT).tracks.map { playable("$RECENT_PREFIX${it.id}", it) }

            parentId == PLAYLISTS -> api.playlists().playlists.map { playlist ->
                MediaItem.Builder()
                    .setMediaId("$PLAYLIST_PREFIX${playlist.id}")
                    .setMediaMetadata(
                        MediaMetadata.Builder()
                            .setTitle(playlist.name)
                            .setSubtitle("${playlist.trackCount} songs")
                            .setIsBrowsable(true)
                            .setIsPlayable(false)
                            .setMediaType(MediaMetadata.MEDIA_TYPE_PLAYLIST)
                            .build(),
                    )
                    .build()
            }

            parentId.startsWith(PLAYLIST_PREFIX) -> {
                val id = parentId.removePrefix(PLAYLIST_PREFIX).toLongOrNull() ?: return null
                api.playlist(id).tracks.mapIndexed { position, track ->
                    playable("$PLAYLIST_TRACK_PREFIX$id:$position:${track.id}", track)
                }
            }

            parentId == SONGS -> api.tracks(limit = SONGS_LIMIT).tracks.mapIndexed { position, track ->
                playable("$SONG_PREFIX$position:${track.id}", track)
            }

            else -> null
        }
    }

    private suspend fun searchLibrary(query: String): List<Track> =
        if (query.isBlank()) emptyList() else container.api.tracks(limit = SEARCH_LIMIT, query = query).tracks

    /**
     * Start what [item] names on the server and make this phone the one that plays. Ids are
     * the ones [children] hands out; a voice search carries its words in the request
     * metadata instead.
     */
    private suspend fun startOnServer(item: MediaItem): PlayerState {
        val api = container.api
        val id = item.mediaId
        val state: PlayerState = when {
            id.startsWith(PLAYLIST_TRACK_PREFIX) -> {
                val (playlistId, position, trackId) = id.removePrefix(PLAYLIST_TRACK_PREFIX).split(':')
                val tracks = api.playlist(playlistId.toLong()).tracks
                playList(tracks, "playlist:$playlistId", position.toInt(), trackId.toLong())
            }

            id.startsWith(SONG_PREFIX) -> {
                val (position, trackId) = id.removePrefix(SONG_PREFIX).split(':')
                playList(api.tracks(limit = SONGS_LIMIT).tracks, "library", position.toInt(), trackId.toLong())
            }

            id.startsWith(RECENT_PREFIX) -> {
                val trackId = id.removePrefix(RECENT_PREFIX).toLong()
                val tracks = api.recent(RECENT_LIMIT).tracks
                playList(tracks, "library", tracks.indexOfFirst { it.id == trackId }, trackId)
            }

            id.startsWith(SEARCH_PREFIX) -> api.playTrack(id.removePrefix(SEARCH_PREFIX).toLong())

            else -> {
                // "Hey Google, play … on mousa": the words arrive as the search query
                val query = item.requestMetadata.searchQuery.orEmpty()
                val tracks = searchLibrary(query)
                if (tracks.isEmpty()) {
                    // an empty query ("play mousa") resumes what was playing
                    if (query.isBlank()) api.play() else throw ApiException(404, "not_found", "Nothing matches \"$query\"")
                } else {
                    api.playQueue(tracks.map { it.id }, "search", 0)
                }
            }
        }
        val deviceId = container.settings.deviceId
        return if (state.activeDevice?.id == deviceId && state.isPlaying) state else api.playHere()
    }

    /** Play [tracks] from [position], falling back to where [trackId] sits if the list moved. */
    private suspend fun playList(tracks: List<Track>, context: String, position: Int, trackId: Long): PlayerState {
        val api = container.api
        val start = if (tracks.getOrNull(position)?.id == trackId) position else tracks.indexOfFirst { it.id == trackId }
        return if (start < 0) api.playTrack(trackId) else api.playQueue(tracks.map { it.id }, context, start)
    }

    private fun trackIdOf(mediaId: String): Long? = when {
        mediaId.startsWith(PLAYLIST_TRACK_PREFIX) || mediaId.startsWith(SONG_PREFIX) ->
            mediaId.substringAfterLast(':').toLongOrNull()
        mediaId.startsWith(RECENT_PREFIX) -> mediaId.removePrefix(RECENT_PREFIX).toLongOrNull()
        mediaId.startsWith(SEARCH_PREFIX) -> mediaId.removePrefix(SEARCH_PREFIX).toLongOrNull()
        else -> null
    }

    // ------------------------------------------------------------ helpers

    private fun folder(id: String, title: String): MediaItem = MediaItem.Builder()
        .setMediaId(id)
        .setMediaMetadata(
            MediaMetadata.Builder()
                .setTitle(title)
                .setIsBrowsable(true)
                .setIsPlayable(false)
                .setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_MIXED)
                .setExtras(Bundle().apply { putInt(CONTENT_STYLE_PLAYABLE, CONTENT_STYLE_LIST) })
                .build(),
        )
        .build()

    private fun playable(id: String, track: Track): MediaItem = MediaItem.Builder()
        .setMediaId(id)
        .setMediaMetadata(PlayerHolder.metadata(container.api, track, playable = true))
        .build()

    private fun title(id: String) = when (id) {
        RECENT -> "Recently played"
        PLAYLISTS -> "Playlists"
        SONGS -> "Songs"
        else -> "mousa"
    }

    private fun <T> page(items: List<T>, page: Int, pageSize: Int): ImmutableList<T> {
        if (pageSize <= 0 || pageSize == Int.MAX_VALUE) return ImmutableList.copyOf(items)
        val from = (page.toLong() * pageSize).coerceAtMost(items.size.toLong()).toInt()
        val to = (from + pageSize).coerceAtMost(items.size)
        return ImmutableList.copyOf(items.subList(from, to))
    }

    private fun <T : Any> failure(error: Exception): LibraryResult<T> {
        PlayerHolder.log("browse failed: ${error.message}")
        // a missing or revoked device token: the car says "sign in", the phone's Settings fixes it
        val code = if (error is ApiException && error.status == 401) {
            LibraryResult.RESULT_ERROR_SESSION_AUTHENTICATION_EXPIRED
        } else {
            LibraryResult.RESULT_ERROR_IO
        }
        return LibraryResult.ofError<T>(code)
    }

    private fun <T> immediate(value: T): ListenableFuture<T> =
        com.google.common.util.concurrent.Futures.immediateFuture<T>(value)

    private companion object {
        const val ROOT = "root"
        const val RECENT = "recent"
        const val PLAYLISTS = "playlists"
        const val SONGS = "songs"

        const val PLAYLIST_PREFIX = "playlist:"
        const val PLAYLIST_TRACK_PREFIX = "pt:"
        const val SONG_PREFIX = "song:"
        const val RECENT_PREFIX = "recent:"
        const val SEARCH_PREFIX = "track:"

        const val RECENT_LIMIT = 50
        const val SONGS_LIMIT = 500
        const val SEARCH_LIMIT = 50

        // Android Auto's content-style hint: show songs as a list, not a grid
        const val CONTENT_STYLE_PLAYABLE = "android.media.browse.CONTENT_STYLE_PLAYABLE_HINT"
        const val CONTENT_STYLE_LIST = 1
    }
}
