package dev.mousa.automotive.playback

import android.app.PendingIntent
import android.content.Intent
import android.os.Bundle
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.CommandButton
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionError
import androidx.media3.session.SessionResult
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.SettableFuture
import dev.mousa.automotive.MainActivity
import dev.mousa.automotive.MousaApplication
import dev.mousa.automotive.R
import dev.mousa.automotive.data.PlayerState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * The car's way into mousa, and the reason it shows up in the car at all.
 *
 * A `MediaLibraryService` is a `MediaBrowserService`: Android Automotive lists mousa as a
 * media source, and its built-in media app — which the car never blocks while driving —
 * browses the library and drives playback through it. The steering-wheel buttons, the
 * home-screen media card and voice requests go through the same session.
 *
 * The session's player is [MousaPlayer], which mirrors the server and turns every button into
 * a server command, so the car and every other device always agree.
 */
@OptIn(UnstableApi::class)
class PlaybackService : MediaLibraryService() {

    private var session: MediaLibrarySession? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    override fun onCreate() {
        super.onCreate()
        val container = (application as MousaApplication).container
        container.repository.start()
        val player = PlayerHolder.player(this)
        val catalog = PlayerHolder.catalog(this)

        val sessionActivity = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

        val built = MediaLibrarySession.Builder(this, player, Callback(catalog))
            .setSessionActivity(sessionActivity)
            .setCustomLayout(buttons(container.repository.state.value))
            .build()
        session = built

        // the shuffle / repeat / "play here" buttons show the state they toggle
        player.onServerState = { state -> built.setCustomLayout(buttons(state)) }
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? = session

    override fun onTaskRemoved(rootIntent: Intent?) {
        val player = session?.player
        // closing the app's screen does not stop the music; with nothing playing, stop
        if (player == null || !player.playWhenReady || player.mediaItemCount == 0) {
            stopSelf()
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        PlayerHolder.current?.onServerState = null
        // the player outlives the service (the app's screens use it too): release only the session
        session?.release()
        session = null
        scope.cancel()
        super.onDestroy()
    }

    // ------------------------------------------------------------ buttons

    private fun buttons(state: PlayerState?): List<CommandButton> {
        val repository = (application as MousaApplication).container.repository
        val list = mutableListOf<CommandButton>()
        val shuffle = state?.shuffle == true
        list += CommandButton.Builder()
            .setDisplayName(if (shuffle) "Shuffle on" else "Shuffle off")
            .setIconResId(if (shuffle) R.drawable.ic_shuffle_on else R.drawable.ic_shuffle)
            .setSessionCommand(SessionCommand(ACTION_SHUFFLE, Bundle.EMPTY))
            .build()
        val repeat = state?.repeat ?: "off"
        list += CommandButton.Builder()
            .setDisplayName(
                when (repeat) {
                    "all" -> "Repeat all"
                    "one" -> "Repeat one"
                    else -> "Repeat off"
                },
            )
            .setIconResId(
                when (repeat) {
                    "all" -> R.drawable.ic_repeat_on
                    "one" -> R.drawable.ic_repeat_one
                    else -> R.drawable.ic_repeat
                },
            )
            .setSessionCommand(SessionCommand(ACTION_REPEAT, Bundle.EMPTY))
            .build()
        val elsewhere = state?.activeDevice?.takeIf { it.id != repository.deviceId }
        if (elsewhere != null && state.track != null) {
            list += CommandButton.Builder()
                .setDisplayName("Play in the car (now on ${elsewhere.name})")
                .setIconResId(R.drawable.ic_car)
                .setSessionCommand(SessionCommand(ACTION_PLAY_HERE, Bundle.EMPTY))
                .build()
        }
        return list
    }

    // ------------------------------------------------------------ session callback

    private inner class Callback(private val catalog: LibraryCatalog) : MediaLibrarySession.Callback {

        private val repository get() = (application as MousaApplication).container.repository

        override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult {
            // whoever connects (the media centre, the media card, the app) gets the server's state
            repository.start()
            val commands = MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS.buildUpon()
                .add(SessionCommand(ACTION_SHUFFLE, Bundle.EMPTY))
                .add(SessionCommand(ACTION_REPEAT, Bundle.EMPTY))
                .add(SessionCommand(ACTION_PLAY_HERE, Bundle.EMPTY))
                .build()
            return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                .setAvailableSessionCommands(commands)
                .setCustomLayout(buttons(repository.state.value))
                .build()
        }

        override fun onCustomCommand(
            session: MediaSession,
            controller: MediaSession.ControllerInfo,
            customCommand: SessionCommand,
            args: Bundle,
        ): ListenableFuture<SessionResult> = future {
            when (customCommand.customAction) {
                ACTION_SHUFFLE -> repository.setShuffle(repository.state.value?.shuffle != true)
                ACTION_REPEAT -> repository.cycleRepeat()
                ACTION_PLAY_HERE -> repository.transferHere()
                else -> return@future SessionResult(SessionError.ERROR_NOT_SUPPORTED)
            }
            SessionResult(SessionResult.RESULT_SUCCESS)
        }

        override fun onGetLibraryRoot(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<MediaItem>> {
            repository.start()
            // legacy browsers (the car's media centre) read these from the root's params
            val rootParams = LibraryParams.Builder()
                .setExtras(catalog.rootExtras())
                .setOffline(params?.isOffline == true)
                .setRecent(params?.isRecent == true)
                .setSuggested(params?.isSuggested == true)
                .build()
            return Futures.immediateFuture(LibraryResult.ofItem(catalog.root(), rootParams))
        }

        override fun onGetItem(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            mediaId: String,
        ): ListenableFuture<LibraryResult<MediaItem>> = future {
            catalog.item(mediaId)?.let { LibraryResult.ofItem(it, null) }
                ?: LibraryResult.ofError(SessionError.ERROR_BAD_VALUE)
        }

        override fun onGetChildren(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            parentId: String,
            page: Int,
            pageSize: Int,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> = future {
            val all = try {
                catalog.children(parentId)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                return@future LibraryResult.ofError(SessionError.ERROR_IO)
            }
            LibraryResult.ofItemList(paged(all, page, pageSize), params)
        }

        override fun onSearch(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            query: String,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<Void>> {
            scope.launch {
                val results = catalog.search(query)
                session.notifySearchResultChanged(browser, query, results.size, params)
            }
            return Futures.immediateFuture(LibraryResult.ofVoid())
        }

        override fun onGetSearchResult(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            query: String,
            page: Int,
            pageSize: Int,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> = future {
            val all = catalog.searchResult(query) ?: catalog.search(query)
            LibraryResult.ofItemList(paged(all, page, pageSize), params)
        }

        /**
         * Something was picked to play. The items are handed to [MousaPlayer] as they are —
         * their ids say what to play — so they need no stream URL here. A voice request comes
         * with no id, only a search query.
         */
        override fun onSetMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: MutableList<MediaItem>,
            startIndex: Int,
            startPositionMs: Long,
        ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            val items = mediaItems.map { item ->
                if (item.mediaId.isEmpty()) {
                    item.buildUpon().setMediaId("voice:" + (item.requestMetadata.searchQuery ?: "")).build()
                } else {
                    item
                }
            }
            return Futures.immediateFuture(
                MediaSession.MediaItemsWithStartPosition(items, if (startIndex < 0) 0 else startIndex, startPositionMs),
            )
        }

        override fun onAddMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: MutableList<MediaItem>,
        ): ListenableFuture<MutableList<MediaItem>> = Futures.immediateFuture(mediaItems)

        /** Play pressed (or a media button) with mousa not running: carry on where the server is. */
        override fun onPlaybackResumption(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
        ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> = future {
            val state = repository.current()
            val current = state?.queue?.firstOrNull { it.index == state.queueIndex }
                ?: throw UnsupportedOperationException("nothing to resume")
            MediaSession.MediaItemsWithStartPosition(listOf(catalog.queueItem(current)), 0, state.livePosition())
        }
    }

    private fun <T> paged(all: List<T>, page: Int, pageSize: Int): List<T> {
        if (pageSize <= 0 || pageSize == Int.MAX_VALUE) return all
        val from = (page.toLong() * pageSize).coerceAtMost(all.size.toLong()).toInt()
        val to = (from + pageSize).coerceAtMost(all.size)
        return all.subList(from, to)
    }

    /** A coroutine as a ListenableFuture, for the session callbacks. */
    private fun <T> future(block: suspend () -> T): ListenableFuture<T> {
        val future = SettableFuture.create<T>()
        scope.launch {
            try {
                future.set(block())
            } catch (cancelled: CancellationException) {
                future.cancel(false)
            } catch (error: Throwable) {
                future.setException(error)
            }
        }
        return future
    }

    private companion object {
        const val ACTION_SHUFFLE = "dev.mousa.SHUFFLE"
        const val ACTION_REPEAT = "dev.mousa.REPEAT"
        const val ACTION_PLAY_HERE = "dev.mousa.PLAY_HERE"
    }
}
