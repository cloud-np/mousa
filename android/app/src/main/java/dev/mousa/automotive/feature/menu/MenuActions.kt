package dev.mousa.automotive.feature.menu

import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.ApiException
import dev.mousa.automotive.data.DownloadItem
import dev.mousa.automotive.data.Playlist
import dev.mousa.automotive.data.SearchResult
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.feature.queue.jumpInQueue
import dev.mousa.automotive.offline.Offline
import dev.mousa.automotive.offline.formatBytes
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.state.AppData
import dev.mousa.automotive.state.LibraryEvents
import dev.mousa.automotive.state.listStartIndex
import dev.mousa.automotive.ui.nav.Route
import dev.mousa.automotive.ui.ToastKind
import dev.mousa.automotive.ui.Toasts
import dev.mousa.automotive.ui.menu.MenuRequest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private const val READ_ONLY_MESSAGE = "That track belongs to the external library — it can be played here, not deleted"
private const val MISSING_MESSAGE = "That file is missing right now — it stays listed and plays again once it is back"

private fun songCount(n: Int) = "$n song${if (n == 1) "" else "s"}"

/** What the menu entries do: the web's main.ts actions, against the server. Fire-and-forget on the app scope. */
internal class MenuActions(private val container: AppContainer) {
    private val api get() = container.api

    private fun run(label: String, block: suspend () -> Unit) {
        container.appScope.launch {
            runCatching { block() }.onFailure { Toasts.show("$label failed: ${it.message}", ToastKind.Error) }
        }
    }

    private suspend fun refreshPlaylists() = AppData.refreshPlaylists(container)

    /**
     * A list for a play command: from the server, or — when it can't be reached — what the phone
     * knows ([local]), played from its downloads (PlayerHolder.playLocal). Null: nothing to do
     * (offline and nothing on the phone; said so).
     */
    private suspend fun fetchOrLocal(fetch: suspend () -> List<Track>, local: () -> List<Track>): List<Track>? {
        try {
            return fetch()
        } catch (error: java.io.IOException) {
            if (error is ApiException || Offline.checkServer()) throw error
        }
        val held = local()
        withContext(Dispatchers.Main) { PlayerHolder.goLocal() }
        return held.ifEmpty {
            Toasts.show(PlayerHolder.NOT_DOWNLOADED)
            null
        }
    }

    suspend fun playlistTracks(id: Long): List<Track>? = runCatching { api.playlist(id).tracks }.getOrNull()

    fun queueNext(id: Long) = run("Play next") {
        container.playerSync.publish(api.queueAdd(id, true))
        Toasts.show("Plays next")
    }

    fun queueAdd(id: Long) = run("Add to queue") {
        container.playerSync.publish(api.queueAdd(id, false))
        Toasts.show("Added to queue")
    }

    /** "Play" on a queue entry: jump to it (the queue screen's logic). */
    fun jump(index: Int) = jumpInQueue(container, index)

    fun playTrack(id: Long) =
        container.playerSync.command("Play", offline = { PlayerHolder.playLocalIds(listOf(id), id) }) { playTrack(id) }

    fun removeFromQueue(index: Int) = container.playerSync.command("Remove from queue") { queueRemove(index) }

    fun removeFromPlaylist(playlistId: Long, trackId: Long) = run("Remove from playlist") {
        api.removeFromPlaylist(playlistId, trackId)
        refreshPlaylists()
    }

    fun playArtist(artist: String) = run("Play artist") {
        // the list comes from the server; offline, the artist's songs on this phone play instead
        val tracks = fetchOrLocal({ api.tracks(query = artist, limit = 1000).tracks }) {
            Offline.storedTracks()
        }?.filter { it.artist == artist && !it.missing } ?: return@run
        if (tracks.isEmpty()) {
            Toasts.show("Nothing to play")
            return@run
        }
        val start = listStartIndex(tracks.size, container.playerSync.state.value?.shuffle ?: false)
        container.playerSync.command("Play artist", offline = { PlayerHolder.playLocal(tracks, null) }) {
            playQueue(tracks.map { it.id }, "artist:$artist", startIndex = start)
        }
    }

    fun downloadTrack(track: Track) {
        if (track.missing) {
            Toasts.show(MISSING_MESSAGE)
            return
        }
        Offline.download(listOf(track.id))
        Toasts.show("Downloading “${track.title}” to this device")
    }

    fun cancelDownload(id: Long) {
        Offline.cancel(listOf(id))
        Toasts.show("Download cancelled")
    }

    fun removeDownload(id: Long) {
        Offline.remove(listOf(id))
        Toasts.show("Removed from this device")
    }

    fun removeDownloads(ids: List<Long>) {
        if (ids.isEmpty()) return
        // main.ts:1226: say how much room it gave back (measured before the files go)
        val freed = ids.distinct().sumOf { Offline.localFile(it)?.length() ?: 0L }
        Offline.remove(ids)
        Toasts.show("Removed ${songCount(ids.size)} from this device, freeing ${formatBytes(freed)}", ToastKind.Ok)
    }

    fun deleteTrack(track: Track) = run("Delete") {
        if (track.readOnly) {
            Toasts.show(READ_ONLY_MESSAGE)
            return@run
        }
        try {
            api.deleteTrack(track.id, true)
        } catch (e: ApiException) {
            if (e.status == 409 || e.code == "read_only") {
                Toasts.show(READ_ONLY_MESSAGE)
                return@run
            }
            throw e
        }
        LibraryEvents.emit()
        refreshPlaylists()
        Toasts.show("Track deleted")
    }

    // ------------------------------------------------------------ playlists

    fun playPlaylist(id: Long, shuffle: Boolean) = run("Play") {
        // offline: the playlist as the offline manifest last saw it (its downloaded songs play)
        val tracks = fetchOrLocal({ api.playlist(id).tracks }) {
            Offline.manifestPlaylist(id)?.second.orEmpty()
        }?.filter { !it.missing } ?: return@run
        if (tracks.isEmpty()) {
            Toasts.show("Nothing to play")
            return@run
        }
        val start = listStartIndex(tracks.size, shuffle || container.playerSync.state.value?.shuffle == true)
        container.playerSync.command("Play", offline = { PlayerHolder.playLocal(tracks, null) }) {
            playQueue(tracks.map { it.id }, "playlist:$id", startIndex = start, shuffle = if (shuffle) true else null)
        }
    }

    fun queuePlaylist(id: Long, next: Boolean) = run("Add to queue") {
        val ids = api.playlist(id).tracks.filter { !it.missing }.map { it.id }
        if (ids.isEmpty()) {
            Toasts.show("Nothing in that playlist can play right now")
            return@run
        }
        container.playerSync.publish(api.queueAddMany(ids, next))
        Toasts.show(if (next) "${songCount(ids.size)} play next" else "Added ${songCount(ids.size)} to the queue")
    }

    fun downloadPlaylist(id: Long) = run("Download") {
        val tracks = api.playlist(id).tracks.filter { !it.missing }
        val stored = Offline.downloaded.value
        val pending = Offline.pending.value
        val fresh = tracks.map { it.id }.filter { it !in stored && it !in pending }
        if (fresh.isNotEmpty()) Offline.download(fresh)
        when {
            fresh.isNotEmpty() -> Toasts.show("Downloading ${songCount(fresh.size)} to this device")
            tracks.isEmpty() -> Toasts.show("Nothing in this playlist can be downloaded right now")
            tracks.all { it.id in stored } -> Toasts.show("Every song here is already on this device")
            else -> Toasts.show("Already downloading")
        }
    }

    fun cancelPlaylistDownloads(id: Long) = run("Stop downloading") {
        val pending = Offline.pending.value
        val ids = api.playlist(id).tracks.map { it.id }.filter { it in pending }
        Offline.cancel(ids)
        Toasts.show("Stopped — ${songCount(ids.size)} not downloaded")
    }

    fun renamePlaylist(id: Long, name: String) = run("Rename") {
        api.renamePlaylist(id, name)
        refreshPlaylists()
    }

    fun deletePlaylist(id: Long) = run("Delete playlist") {
        api.deletePlaylist(id)
        // deleting the page that is open leaves it (main.ts:1264)
        if (container.navigator.current == Route.Playlist(id)) container.navigator.back()
        refreshPlaylists()
    }

    // ------------------------------------------------------------ picker

    /** Downloads a search result (into [playlistId], if given); true when it is in the library already. */
    private suspend fun downloadResult(request: MenuRequest.PickPlaylist, playlistId: Long): Boolean {
        val video = request.video ?: return false
        val response = api.downloadItems(
            listOf(DownloadItem(video.videoId, video.title, video.artist, video.thumbnailUrl)),
            playlistId,
        )
        val ready = response.jobs.isEmpty() && response.inLibrary.any { it.videoId == video.videoId }
        if (ready) LibraryEvents.emit()
        return ready
    }

    private fun addedMessage(ready: Boolean, name: String) =
        if (ready) "Added to $name" else "Downloading — it goes into $name once it's in your library"

    fun pick(playlist: Playlist, request: MenuRequest.PickPlaylist) = run("Add to playlist") {
        if (request.video != null) {
            val ready = downloadResult(request, playlist.id)
            refreshPlaylists()
            Toasts.show(addedMessage(ready, playlist.name))
            return@run
        }
        val result = api.addTracksToPlaylist(playlist.id, request.trackIds)
        refreshPlaylists()
        val skipped = if (result.skipped > 0) ", skipped ${result.skipped}" else ""
        Toasts.show("Added ${result.added}$skipped to playlist")
    }

    fun createFor(name: String, request: MenuRequest.PickPlaylist) = run("Create playlist") {
        if (request.video != null) {
            val playlist = api.createPlaylist(name)
            val ready = downloadResult(request, playlist.id)
            refreshPlaylists()
            Toasts.show(addedMessage(ready, playlist.name))
            return@run
        }
        val playlist = api.createPlaylist(name, request.trackIds)
        refreshPlaylists()
        Toasts.show("Added ${request.trackIds.size} to ${playlist.name}")
        container.navigator.open(Route.Playlist(playlist.id))
    }

    /** A search result's Download: into the library, or queued (then the Downloads page shows it). */
    fun downloadVideo(video: SearchResult) = run("Download") {
        val response = api.downloadItems(listOf(DownloadItem(video.videoId, video.title, video.artist, video.thumbnailUrl)), null)
        if (response.jobs.isEmpty() && response.inLibrary.any { it.videoId == video.videoId }) {
            LibraryEvents.emit()
            Toasts.show("Added to your library")
        } else {
            Toasts.show("Queued for download")
            container.navigator.open(Route.Downloads)
        }
    }
}
