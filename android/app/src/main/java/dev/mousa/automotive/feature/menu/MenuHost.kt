package dev.mousa.automotive.feature.menu

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.CloudOff
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.PlaylistAdd
import androidx.compose.material.icons.filled.PlaylistPlay
import androidx.compose.material.icons.filled.QueueMusic
import androidx.compose.material.icons.filled.Shuffle
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.material.icons.filled.AddPhotoAlternate
import androidx.compose.material.icons.filled.Refresh
import dev.mousa.automotive.feature.playlists.rememberCoverPicker
import dev.mousa.automotive.feature.playlists.resetPlaylistCover
import dev.mousa.automotive.ui.CoverArt
import dev.mousa.automotive.ui.isUploadedCover
import dev.mousa.automotive.data.Playlist
import dev.mousa.automotive.feature.friends.FriendsActions
import dev.mousa.automotive.feature.gifts.GiftUi
import androidx.compose.material.icons.filled.FavoriteBorder
import dev.mousa.automotive.feature.friends.ShareDialog
import dev.mousa.automotive.feature.friends.editable
import dev.mousa.automotive.feature.friends.editablePlaylists
import dev.mousa.automotive.feature.friends.visibilityHint
import dev.mousa.automotive.data.SearchResult
import dev.mousa.automotive.feature.search.Preview
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.state.AppData
import dev.mousa.automotive.offline.Offline
import dev.mousa.automotive.ui.Artwork
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaDanger
import dev.mousa.automotive.ui.MousaSurface
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.menu.MenuRequest
import dev.mousa.automotive.ui.menu.Menus
import dev.mousa.automotive.ui.menu.TrackMenuContext
import dev.mousa.automotive.ui.nav.LocalContainer

/** One row of a menu sheet. */
private class Entry(
    val label: String,
    val icon: ImageVector,
    val danger: Boolean = false,
    val separatorBefore: Boolean = false,
    val onClick: () -> Unit,
)

/** Renders whichever menu / sheet `Menus` has requested. Drawn once at the root. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MenuHost() {
    val request = Menus.request ?: return
    val container = LocalContainer.current
    val actions = remember(container) { MenuActions(container) }
    when (request) {
        is MenuRequest.Track -> TrackMenuSheet(request.track, request.context, actions)
        is MenuRequest.Video -> VideoMenuSheet(request.result, actions)
        is MenuRequest.Playlist -> PlaylistMenuSheet(request.playlist, actions)
        is MenuRequest.PickPlaylist -> PickPlaylistSheet(request, actions)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SheetFrame(
    title: String,
    sub: String,
    art: String?,
    /** a playlist's sheet: draws the generated cover for this title when [art] is null */
    artTitle: String? = null,
    content: @Composable () -> Unit,
) {
    ModalBottomSheet(
        onDismissRequest = { Menus.dismiss() },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = MousaSurface,
        contentColor = MousaText,
    ) {
        Column(Modifier.navigationBarsPadding()) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (artTitle != null) CoverArt(art, artTitle, Dims.artSmall) else Artwork(art, Dims.artSmall)
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(title, color = MousaText, fontSize = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (sub.isNotBlank()) {
                        Text(sub, color = MousaTextDim, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
            HorizontalDivider(color = dev.mousa.automotive.ui.MousaLine)
            content()
            Spacer(Modifier.height(8.dp))
        }
    }
}

@Composable
private fun EntryList(entries: List<Entry>) {
    Column {
        entries.forEach { e ->
            if (e.separatorBefore) HorizontalDivider(color = dev.mousa.automotive.ui.MousaLine)
            val color = if (e.danger) MousaDanger else MousaText
            Row(
                Modifier.fillMaxWidth().clickable { e.onClick() }.padding(horizontal = 16.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(e.icon, null, tint = if (e.danger) MousaDanger else MousaTextDim)
                Spacer(Modifier.width(16.dp))
                Text(e.label, color = color, fontSize = 16.sp)
            }
        }
    }
}

// ---------------------------------------------------------------- track menu

@Composable
private fun TrackMenuSheet(track: Track, context: TrackMenuContext, actions: MenuActions) {
    val downloaded by Offline.downloaded.collectAsState()
    val pending by Offline.pending.collectAsState()
    val stored = track.id in downloaded
    val queued = track.id in pending
    val container = LocalContainer.current
    var confirmDelete by remember { mutableStateOf(false) }
    // the player bar's song has no place in the queue's menu (web: trackMenu(track) with no place)
    val queueIndex = context.queueIndex.takeIf { context.source != "player" }
    val entries = buildList {
        if (queueIndex != null && !context.current) {
            add(Entry("Play", Icons.Filled.PlayArrow) { Menus.dismiss(); actions.jump(queueIndex) })
        }
        add(Entry("Play next", Icons.Filled.QueueMusic) { Menus.dismiss(); actions.queueNext(track.id) })
        add(Entry("Add to queue", Icons.Filled.PlaylistAdd) { Menus.dismiss(); actions.queueAdd(track.id) })
        add(Entry("Add to playlist", Icons.Filled.Add, separatorBefore = true) { Menus.pickPlaylist(listOf(track.id)) })
        // ---- song gifts ----
        if (!track.missing) {
            add(Entry("Send to a friend…", Icons.Filled.FavoriteBorder) { Menus.dismiss(); GiftUi.compose(track = track) })
        }
        context.playlistId?.let { pid ->
            add(Entry("Remove from this playlist", Icons.Filled.Close) { Menus.dismiss(); actions.removeFromPlaylist(pid, track.id) })
        }
        queueIndex?.let { index ->
            add(Entry("Remove from queue", Icons.Filled.Close) { Menus.dismiss(); actions.removeFromQueue(index) })
        }
        if (track.artist.isNotBlank()) {
            add(Entry("Play ${track.artist}", Icons.Filled.Person, separatorBefore = true) { Menus.dismiss(); actions.playArtist(track.artist) })
        }
        when {
            stored -> add(Entry("Remove download", Icons.Filled.CloudOff, separatorBefore = true) {
                Menus.dismiss(); actions.removeDownload(track.id)
            })
            queued -> add(Entry("Cancel download", Icons.Filled.Close, separatorBefore = true) {
                Menus.dismiss(); actions.cancelDownload(track.id)
            })
            !track.missing -> add(Entry("Download", Icons.Filled.Download, separatorBefore = true) {
                Menus.dismiss(); actions.downloadTrack(track)
            })
        }
        if (!track.readOnly) {
            add(Entry("Delete from library", Icons.Filled.Delete, danger = true, separatorBefore = true) { confirmDelete = true })
        }
    }
    SheetFrame(
        title = track.title,
        sub = listOf(track.artist.ifBlank { "Unknown artist" }, track.album).filterNot { it.isNullOrBlank() }.joinToString(" · "),
        art = container.api.coverUrl(track),
    ) { EntryList(entries) }
    if (confirmDelete) {
        ConfirmDialog(
            text = "Delete this song from your library? Its audio file goes too, unless another account has the song.",
            confirm = "Delete",
            onDismiss = { confirmDelete = false },
        ) {
            confirmDelete = false
            Menus.dismiss()
            actions.deleteTrack(track)
        }
    }
}

// ---------------------------------------------------------------- search result menu

/** A search result's menu (web menu.ts resultMenu): listen / download / add to a playlist, or play it when it is in the library. */
@Composable
private fun VideoMenuSheet(result: SearchResult, actions: MenuActions) {
    val container = LocalContainer.current
    val context = LocalContext.current
    val trackId = result.trackId
    val entries = buildList {
        if (!result.downloaded || trackId == null) {
            val playing = Preview.isPreviewing(result.videoId)
            add(Entry(if (playing) "Pause" else "Play", if (playing) Icons.Filled.Pause else Icons.Filled.PlayArrow) {
                Menus.dismiss(); Preview.toggle(context, container, result.videoId)
            })
            add(Entry("Download", Icons.Filled.Download) { Menus.dismiss(); actions.downloadVideo(result) })
            add(Entry("Add to playlist", Icons.Filled.Add, separatorBefore = true) {
                Menus.pickPlaylist(emptyList(), video = result)
            })
        } else {
            add(Entry("Play", Icons.Filled.PlayArrow) { Menus.dismiss(); actions.playTrack(trackId) })
            add(Entry("Play next", Icons.Filled.QueueMusic) { Menus.dismiss(); actions.queueNext(trackId) })
            add(Entry("Add to queue", Icons.Filled.PlaylistAdd) { Menus.dismiss(); actions.queueAdd(trackId) })
            add(Entry("Add to playlist", Icons.Filled.Add, separatorBefore = true) { Menus.pickPlaylist(listOf(trackId)) })
        }
    }
    SheetFrame(
        title = result.title,
        sub = result.artist.ifBlank { result.channel ?: "" },
        art = result.thumbnailUrl,
    ) { EntryList(entries) }
}

@Composable
private fun ConfirmDialog(text: String, confirm: String, onDismiss: () -> Unit, onConfirm: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = MousaSurface,
        text = { Text(text, color = MousaText) },
        confirmButton = { TextButton(onClick = onConfirm) { Text(confirm, color = MousaDanger) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel", color = MousaTextDim) } },
    )
}

// ---------------------------------------------------------------- playlist menu

@Composable
private fun PlaylistMenuSheet(playlist: Playlist, actions: MenuActions) {
    val downloaded by Offline.downloaded.collectAsState()
    val pending by Offline.pending.collectAsState()
    var tracks by remember(playlist.id) { mutableStateOf<List<Track>?>(null) }
    LaunchedEffect(playlist.id) { tracks = actions.playlistTracks(playlist.id) }
    var rename by remember { mutableStateOf(false) }
    var share by remember { mutableStateOf(false) } // ---- friends & sharing ----
    val appContainer = LocalContainer.current
    val friendActions = remember(appContainer) { FriendsActions(appContainer) }
    var confirmDelete by remember { mutableStateOf(false) }
    var confirmRemoveDownloads by remember { mutableStateOf(false) }
    // ---- discover playlists / covers ----
    val container = LocalContainer.current
    val pickCover = rememberCoverPicker(container, playlist.id) { Menus.dismiss() }
    // ---- end discover playlists / covers ----

    // as the playlist page's Download button: stop while downloading, remove when all are here
    val listed = tracks
    val queued = listed?.count { it.id in pending } ?: 0
    val stored = listed?.count { !it.missing && it.id in downloaded } ?: 0
    val total = listed?.count { !it.missing } ?: 0
    val entries = buildList {
        if (playlist.trackCount > 0) {
            add(Entry("Play", Icons.Filled.PlayArrow) { Menus.dismiss(); actions.playPlaylist(playlist.id, shuffle = false) })
            add(Entry("Shuffle play", Icons.Filled.Shuffle) { Menus.dismiss(); actions.playPlaylist(playlist.id, shuffle = true) })
            add(Entry("Play next", Icons.Filled.QueueMusic, separatorBefore = true) { Menus.dismiss(); actions.queuePlaylist(playlist.id, next = true) })
            add(Entry("Add to queue", Icons.Filled.PlaylistAdd) { Menus.dismiss(); actions.queuePlaylist(playlist.id, next = false) })
            when {
                listed != null && queued > 0 -> add(Entry("Stop downloading", Icons.Filled.Close, separatorBefore = true) {
                    Menus.dismiss(); actions.cancelPlaylistDownloads(playlist.id)
                })
                listed != null && total > 0 && stored == total -> add(Entry("Remove downloads", Icons.Filled.CloudOff, separatorBefore = true) {
                    confirmRemoveDownloads = true
                })
                else -> add(Entry("Download all", Icons.Filled.Download, separatorBefore = true) {
                    Menus.dismiss(); actions.downloadPlaylist(playlist.id)
                })
            }
        }
        // ---- friends & sharing ---- someone else's playlist: follow or leave it, keep a copy; nothing edits it
        if (!playlist.editable) {
            add(
                if (playlist.following) Entry("Unfollow", Icons.Filled.Close, separatorBefore = playlist.trackCount > 0) {
                    Menus.dismiss(); friendActions.follow(playlist.id, false)
                } else Entry("Follow", Icons.Filled.Add, separatorBefore = playlist.trackCount > 0) {
                    Menus.dismiss(); friendActions.follow(playlist.id, true)
                },
            )
            add(Entry("Save a copy", Icons.Filled.Download) { Menus.dismiss(); friendActions.copy(playlist.id) })
        } else {
            add(Entry("Share…" + (visibilityHint(playlist.visibility)?.let { " ($it)" } ?: ""), Icons.Filled.Person, separatorBefore = playlist.trackCount > 0) { share = true })
            add(Entry("Rename", Icons.Filled.Edit) { rename = true })
            // ---- discover playlists / covers ----
            add(Entry("Change cover", Icons.Filled.AddPhotoAlternate) { pickCover() })
            if (isUploadedCover(playlist.coverUrl)) {
                add(Entry("Reset cover", Icons.Filled.Refresh) { Menus.dismiss(); resetPlaylistCover(container, playlist.id) })
            }
            add(Entry("Delete playlist", Icons.Filled.Delete, danger = true) { confirmDelete = true })
        }
    }
    val songs = "${playlist.trackCount} song${if (playlist.trackCount == 1) "" else "s"}"
    SheetFrame(title = playlist.name, sub = "${playlist.owner?.let { "By ${it.name}" } ?: "Playlist"} · $songs", art = playlist.coverUrl, artTitle = playlist.name) {
        EntryList(entries)
    }
    if (share) ShareDialog(playlist, onDismiss = { share = false; Menus.dismiss() }) // ---- friends & sharing ----
    if (rename) {
        var name by remember { mutableStateOf(playlist.name) }
        AlertDialog(
            onDismissRequest = { rename = false },
            containerColor = MousaSurface,
            title = { Text("Playlist name", color = MousaText) },
            text = { OutlinedTextField(name, { name = it }, singleLine = true, modifier = Modifier.fillMaxWidth()) },
            confirmButton = {
                TextButton(onClick = {
                    rename = false
                    Menus.dismiss()
                    if (name.isNotBlank()) actions.renamePlaylist(playlist.id, name)
                }) { Text("Save", color = MousaAccent) }
            },
            dismissButton = { TextButton(onClick = { rename = false }) { Text("Cancel", color = MousaTextDim) } },
        )
    }
    if (confirmDelete) {
        ConfirmDialog(
            text = "Delete this playlist? The downloaded files stay in your library.",
            confirm = "Delete",
            onDismiss = { confirmDelete = false },
        ) {
            confirmDelete = false
            Menus.dismiss()
            actions.deletePlaylist(playlist.id)
        }
    }
    if (confirmRemoveDownloads) {
        val here = listed.orEmpty().filter { it.id in downloaded }
        val n = here.size
        ConfirmDialog(
            text = "Remove the $n song${if (n == 1) "" else "s"} of this playlist from this device? " +
                "Any of them in your other playlists stop being downloaded there too. Your music on the server stays.",
            confirm = "Remove",
            onDismiss = { confirmRemoveDownloads = false },
        ) {
            confirmRemoveDownloads = false
            Menus.dismiss()
            actions.removeDownloads(here.map { it.id })
        }
    }
}

// ---------------------------------------------------------------- playlist picker

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PickPlaylistSheet(request: MenuRequest.PickPlaylist, actions: MenuActions) {
    val playlists by AppData.playlists.collectAsState()
    var filter by remember { mutableStateOf("") }
    var creating by remember { mutableStateOf(false) }
    val video = request.video
    val count = request.trackIds.size
    val heading = "Add ${if (count > 1) "$count tracks" else if (video != null) "song" else "track"} to…"
    // ---- friends & sharing ---- never offer a followed / shared (read-only) playlist
    val shown = playlists.editablePlaylists().filter { it.name.contains(filter.trim(), ignoreCase = true) }

    ModalBottomSheet(
        onDismissRequest = { Menus.dismiss() },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = MousaSurface,
        contentColor = MousaText,
    ) {
        Column(Modifier.navigationBarsPadding().padding(horizontal = 16.dp)) {
            Text(heading, color = MousaText, fontSize = 18.sp, modifier = Modifier.padding(bottom = 4.dp))
            if (video != null) {
                Text(
                    "It is downloaded, and goes into the playlist once it is in your library.",
                    color = MousaTextDim,
                    fontSize = 13.sp,
                    modifier = Modifier.padding(bottom = 8.dp),
                )
            }
            OutlinedTextField(
                value = filter,
                onValueChange = { filter = it },
                placeholder = { Text("Find a playlist") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            Row(
                Modifier.fillMaxWidth().clickable { creating = true }.padding(vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Filled.Add, null, tint = MousaAccent)
                Spacer(Modifier.width(16.dp))
                Text("New playlist", color = MousaText, fontSize = 16.sp)
            }
            HorizontalDivider(color = dev.mousa.automotive.ui.MousaLine)
            LazyColumn(Modifier.weight(1f, fill = false), verticalArrangement = Arrangement.Top) {
                items(shown, key = { it.id }) { p ->
                    Row(
                        Modifier.fillMaxWidth().clickable { Menus.dismiss(); actions.pick(p, request) }.padding(vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.Filled.PlaylistPlay, null, tint = MousaTextDim)
                        Spacer(Modifier.width(16.dp))
                        Text(p.name, color = MousaText, fontSize = 16.sp, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text("${p.trackCount}", color = MousaTextDim, fontSize = 13.sp)
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
        }
    }
    if (creating) {
        var name by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { creating = false },
            containerColor = MousaSurface,
            title = { Text("New playlist", color = MousaText) },
            text = {
                OutlinedTextField(name, { name = it }, placeholder = { Text("Playlist name") }, singleLine = true, modifier = Modifier.fillMaxWidth())
            },
            confirmButton = {
                TextButton(onClick = {
                    if (name.isBlank()) {
                        dev.mousa.automotive.ui.Toasts.show("Give the playlist a name")
                    } else {
                        creating = false
                        Menus.dismiss()
                        actions.createFor(name.trim(), request)
                    }
                }) { Text("Create", color = MousaAccent) }
            },
            dismissButton = { TextButton(onClick = { creating = false }) { Text("Cancel", color = MousaTextDim) } },
        )
    }
}
