@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package dev.mousa.automotive.feature.imports

import android.content.Intent
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.graphics.Color
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import dev.mousa.automotive.data.ImportJob
import dev.mousa.automotive.data.ImportJobTrack
import dev.mousa.automotive.data.ImportTrackFilter
import dev.mousa.automotive.data.SearchResult
import dev.mousa.automotive.data.SpotifyPlaylistSummary
import dev.mousa.automotive.ui.Artwork
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaDanger
import dev.mousa.automotive.ui.MousaLine
import dev.mousa.automotive.ui.MousaOnAccent
import dev.mousa.automotive.ui.MousaSurface
import dev.mousa.automotive.ui.MousaSurfaceHigh
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.ScreenHeader
import dev.mousa.automotive.ui.formatDuration
import dev.mousa.automotive.ui.nav.LocalContainer
import dev.mousa.automotive.ui.nav.LocalNavigator
import dev.mousa.automotive.ui.nav.Route
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

private val WarnColor = Color(0xFFE0A030)
private val OkColor = Color(0xFF3DBE6A)
private val TIGHT = PaddingValues(horizontal = 12.dp, vertical = 4.dp)

@Composable
fun ImportScreen() {
    val container = LocalContainer.current
    val navigator = LocalNavigator.current
    val scope = rememberCoroutineScope()
    val c = remember { ImportController(container, scope) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle

    // jobs poll every few seconds while the view is on screen (and not while the app is in the background)
    LaunchedEffect(c) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { c.run() }
    }

    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(1000)
            now = System.currentTimeMillis()
        }
    }

    c.confirmCancel?.let { job ->
        AlertDialog(
            onDismissRequest = { c.confirmCancel = null },
            title = { Text("Cancel import") },
            text = { Text("Stop importing “${job.name.ifEmpty { "this playlist" }}”? Tracks already queued still arrive; the rest are not matched.") },
            confirmButton = { TextButton(onClick = { c.confirmedCancel(job) }) { Text("Stop importing", color = MousaDanger) } },
            dismissButton = { TextButton(onClick = { c.confirmCancel = null }) { Text("Keep going") } },
        )
    }

    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = Dims.gutter, vertical = 8.dp)) {
        item {
            ScreenHeader(
                "Copy a Spotify playlist",
                "Paste a link, pick one of your Spotify playlists, or upload an Exportify CSV. mousa finds each track on YouTube a batch at a time and fills a playlist in the same order — a long one keeps going in the background.",
            )
        }
        item { StartForm(c) }
        item { JobsHead(c) }
        items(c.jobs, key = { it.id }) { job ->
            JobCard(c, job, now, onOpenPlaylist = { navigator.open(Route.Playlist(job.playlistId)) })
        }
        item { ConnectSection(c, onSignIn = { navigator.open(Route.SignIn) }) }
        item { Box(Modifier.height(24.dp)) }
    }
}

// ---------------------------------------------------------------- small pieces

@Composable
private fun H2(text: String, modifier: Modifier = Modifier) {
    Text(text, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, color = MousaText, modifier = modifier.padding(top = 20.dp, bottom = 6.dp))
}

@Composable
private fun Muted(text: String, modifier: Modifier = Modifier) {
    Text(text, fontSize = 13.sp, color = MousaTextDim, modifier = modifier.padding(vertical = 2.dp))
}

@Composable
private fun ErrorText(text: String, modifier: Modifier = Modifier) {
    Text(text, fontSize = 13.sp, color = MousaDanger, modifier = modifier.padding(vertical = 2.dp))
}

@Composable
private fun Btn(label: String, onClick: () -> Unit, primary: Boolean = false, enabled: Boolean = true, on: Boolean = false) {
    if (primary) {
        Button(onClick, enabled = enabled, contentPadding = TIGHT, colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent)) {
            Text(label, fontSize = 13.sp)
        }
    } else {
        OutlinedButton(
            onClick, enabled = enabled, contentPadding = TIGHT,
            colors = ButtonDefaults.outlinedButtonColors(containerColor = if (on) MousaSurfaceHigh else Color.Transparent, contentColor = MousaText),
        ) { Text(label, fontSize = 13.sp) }
    }
}

@Composable
private fun Pill(label: String, color: Color, busy: Boolean = false) {
    Row(
        Modifier.clip(RoundedCornerShape(50)).background(color.copy(alpha = 0.18f)).padding(horizontal = 10.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (busy) {
            CircularProgressIndicator(Modifier.size(10.dp), strokeWidth = 1.5.dp, color = color)
            Box(Modifier.width(5.dp))
        }
        Text(label, fontSize = 12.sp, color = color, fontWeight = FontWeight.SemiBold)
    }
}

@Composable
private fun Callout(color: Color = MousaLine, content: @Composable () -> Unit) {
    Column(
        Modifier.fillMaxWidth().padding(vertical = 8.dp).clip(RoundedCornerShape(10.dp)).background(MousaSurface).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) { content() }
}

@Composable
private fun FileChip(file: ImportFile, onClear: () -> Unit) {
    Row(
        Modifier.clip(RoundedCornerShape(50)).background(MousaSurfaceHigh).padding(start = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(file.name, fontSize = 13.sp, color = MousaText, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.width(150.dp))
        Text(fmtBytes(file.size), fontSize = 12.sp, color = MousaTextDim, modifier = Modifier.padding(horizontal = 6.dp))
        TextButton(onClick = onClear, contentPadding = PaddingValues(horizontal = 8.dp)) { Text("✕", color = MousaTextDim) }
    }
}

private fun openLink(context: android.content.Context, url: String) {
    try {
        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    } catch (_: Exception) {
    }
}

private val textFieldKeyboard = KeyboardOptions(keyboardType = KeyboardType.Uri)

// ---------------------------------------------------------------- start form

@Composable
private fun StartForm(c: ImportController) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) scope.launch { c.readFile(context.contentResolver, uri)?.let { c.file = it } }
    }
    val busy = c.busy
    val file = c.file
    val health = c.health
    val pickerTypes = arrayOf("text/csv", "application/json", "text/plain", "application/vnd.ms-excel", "text/comma-separated-values")

    Column {
        H2("Start an import")
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                c.url, { c.url = it },
                Modifier.weight(1f),
                placeholder = { Text("https://open.spotify.com/playlist/…") },
                singleLine = true,
                keyboardOptions = textFieldKeyboard,
            )
            Btn(if (busy == "url") "Reading…" else "Import", { c.startImport("url") }, primary = true, enabled = busy == null)
        }
        Muted("A playlist, album or track link. A playlist you own or collaborate on comes through whole once you connect Spotify (below); any other playlist gives its first 100 tracks, and the rest can be added from a CSV.")
        if (health != null && !health.ytdlpAvailable) {
            Text(
                "Downloading is unavailable: ${health.ytdlpError ?: "yt-dlp is not installed on the server"}. An import still matches its tracks, but nothing arrives until that is fixed.",
                fontSize = 13.sp, color = WarnColor, modifier = Modifier.padding(vertical = 4.dp),
            )
        }

        H2("Or paste an Exportify CSV")
        Row {
            Text("Private playlists can't be scraped. Export them at ", fontSize = 13.sp, color = MousaTextDim)
            Text(
                "exportify.net", fontSize = 13.sp, color = MousaAccent,
                modifier = Modifier.clickable { openLink(context, "https://exportify.net") },
            )
        }
        Muted("and paste the CSV here — or choose the exported file.")
        if (file == null) {
            OutlinedTextField(
                c.text, { c.text = it },
                Modifier.fillMaxWidth().padding(top = 4.dp),
                placeholder = { Text("Track Name,Artist Name(s),Album Name,Duration (ms)…") },
                minLines = 4, maxLines = 6,
                textStyle = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
            )
        }
        FlowRow(Modifier.padding(vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Btn(if (file != null) "Choose another file…" else "Choose file…", { picker.launch(pickerTypes) })
            if (file != null) FileChip(file) { c.file = null }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(c.name, { c.name = it }, Modifier.weight(1f), placeholder = { Text("Playlist name (optional)") }, singleLine = true)
            Btn(
                if (busy == "text") "Reading…" else if (file != null) "Import file" else "Import list",
                { c.startImport("text") }, enabled = busy == null,
            )
        }
    }
}

// ---------------------------------------------------------------- jobs

@Composable
private fun JobsHead(c: ImportController) {
    val count = c.jobs.size
    Column {
        H2(if (count > 0) "Imports  $count" else "Imports")
        if (!c.jobsLoaded) Muted("Loading your imports…")
        else if (count == 0) Muted("No imports yet. Start one above: it keeps going in the background, a batch at a time, and you can leave this page.")
    }
}

private fun sourceLabel(job: ImportJob) = when {
    job.source == "liked" -> "Liked Songs"
    job.source == "pasted" -> "Pasted list"
    job.via == "api" -> "Spotify"
    else -> "Spotify, public embed"
}

private fun queued(n: Int) = if (n == 1) "the queued download" else "the $n queued downloads"

@Composable
private fun JobCard(c: ImportController, job: ImportJob, now: Long, onOpenPlaylist: () -> Unit) {
    val context = LocalContext.current
    val toReview = job.counts.review + job.counts.unmatched
    val review = c.review?.takeIf { it.jobId == job.id }
    val plural = { n: Int -> if (n == 1) "" else "s" }
    val focused = c.focus == job.id

    Column(
        Modifier.fillMaxWidth().padding(vertical = 6.dp).clip(RoundedCornerShape(12.dp)).background(MousaSurface)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Column(Modifier.weight(1f)) {
                Text(
                    job.name, fontWeight = FontWeight.Bold, fontSize = 16.sp, color = if (focused) MousaAccent else MousaText,
                    maxLines = 2, overflow = TextOverflow.Ellipsis,
                )
                Text(
                    "${sourceLabel(job)} · ${job.total} track${plural(job.total)} · ${job.batchSize} per batch",
                    fontSize = 12.sp, color = MousaTextDim,
                )
                job.sourceUrl?.let { link ->
                    Text("source", fontSize = 12.sp, color = MousaAccent, modifier = Modifier.clickable { openLink(context, link) })
                }
            }
            StatusChip(job)
        }

        // progress: matched (processed) and placed
        Box(Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)).background(MousaLine)) {
            Box(Modifier.fillMaxWidth(fraction(job.processed, job.total)).height(6.dp).background(MousaAccent.copy(alpha = 0.45f)))
            Box(Modifier.fillMaxWidth(fraction(job.counts.placed, job.total)).height(6.dp).background(MousaAccent))
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text("${job.processed} / ${job.total} matched", fontSize = 13.sp, color = MousaText)
            Text("${job.counts.placed} in the playlist", fontSize = 13.sp, color = MousaText)
        }
        Text(statusLine(job, now), fontSize = 13.sp, color = if (job.status == "error") MousaDanger else MousaTextDim)

        val counts = listOf(
            job.counts.matched to "matched",
            job.counts.alreadyInLibrary to "already in library",
            job.counts.review to "to review",
            job.counts.unmatched to "unmatched",
            job.counts.skipped to "skipped",
            job.downloadsFailed to if (job.downloadsFailed == 1) "failed download" else "failed downloads",
            job.pendingDownloads to if (job.pendingDownloads == 1) "pending download" else "pending downloads",
        )
        Text(
            counts.joinToString("   ") { (n, label) -> "$n $label" },
            fontSize = 12.sp, color = MousaTextDim,
        )
        c.notes[job.id]?.let { Text("✓ $it", fontSize = 13.sp, color = OkColor) }

        @OptIn(ExperimentalLayoutApi::class)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (job.status == "running" || job.status == "waiting") Btn("Pause", { c.jobAction(job.id, "pause") })
            if (job.status == "paused" || job.status == "error") Btn("Resume", { c.jobAction(job.id, "resume") }, primary = true)
            if (job.status == "waiting") Btn("Skip the wait", { c.jobAction(job.id, "resume") })
            if (job.status in setOf("running", "waiting", "paused", "error")) Btn("Cancel", { c.jobAction(job.id, "cancel") })
            if (jobRemovable(job)) TextButton({ c.jobAction(job.id, "remove") }, contentPadding = TIGHT) { Text("Remove", fontSize = 13.sp, color = MousaTextDim) }
            if (toReview > 0 || review?.tab == ImportTrackFilter.Review) {
                Btn("Review $toReview", { c.openReview(job.id, ImportTrackFilter.Review) }, on = review?.tab == ImportTrackFilter.Review)
            }
            if (job.downloadsFailed > 0 || review?.tab == ImportTrackFilter.Failed) {
                Btn("Failed downloads ${job.downloadsFailed}", { c.openReview(job.id, ImportTrackFilter.Failed) }, on = review?.tab == ImportTrackFilter.Failed)
            }
            TextButton(onOpenPlaylist, contentPadding = TIGHT) { Text("Open playlist", fontSize = 13.sp, color = MousaAccent) }
        }

        if (job.truncated) Truncated(c, job)
        if (review != null) ReviewSection(c, job, review)
    }
}

private fun fraction(part: Int, whole: Int): Float = if (whole <= 0) 0.001f else (part.toFloat() / whole).coerceIn(0.001f, 1f)

@Composable
private fun StatusChip(job: ImportJob) {
    when (job.status) {
        "running" -> Pill(if (job.processed < job.total) "Matching" else "Downloading", OkColor, busy = true)
        "waiting" -> Pill("Waiting", WarnColor)
        "paused" -> Pill("Paused", MousaTextDim)
        "done" -> Pill("✓ Done", OkColor)
        "canceled" -> Pill("Canceled", MousaTextDim)
        "error" -> Pill("Error", MousaDanger)
    }
}

/** One line on what the job is doing now, in the server's own words where it has them. */
private fun statusLine(job: ImportJob, now: Long): String {
    val downloading = if (job.pendingDownloads > 0) " · ${job.pendingDownloads} still downloading" else ""
    return when (job.status) {
        "running" ->
            if (job.processed < job.total) "Matching tracks ${job.processed + 1}–${minOf(job.total, job.processed + job.batchSize)} of ${job.total}$downloading"
            else "Everything is matched; ${job.pendingDownloads} download${if (job.pendingDownloads == 1) "" else "s"} to go"
        "waiting" -> {
            val reason = job.waitingReason ?: "waiting for its next batch"
            // past its time the batch waits on something else (downloads, another import): the reason says what
            val next = job.nextBatchAt?.takeIf { it > now }?.let { " · next batch ${countdownText(it, now)}" } ?: ""
            reason + next
        }
        "paused" -> "Paused — no new batches" + if (job.pendingDownloads > 0) "; ${queued(job.pendingDownloads)} still arrive" else ""
        "done" -> "Finished" + (job.finishedAt?.let { " ${DateFormat.getDateTimeInstance().format(Date(it))}" } ?: "")
        "canceled" -> "Canceled — nothing more is matched" + if (job.pendingDownloads > 0) "; ${queued(job.pendingDownloads)} still arrive" else ""
        "error" -> "${job.error ?: "the import stopped"} — Resume tries again"
        else -> ""
    }
}

// ---------------------------------------------------------------- truncated job: add the rest

@Composable
private fun Truncated(c: ImportController, job: ImportJob) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val spotify = c.spotify
    val canConnect = spotify?.configured == true && !spotify.connected && !c.isGuest
    val extend = c.extend?.takeIf { it.jobId == job.id }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) scope.launch { c.readFile(context.contentResolver, uri)?.let { c.setExtendFile(it) } }
    }
    val pickerTypes = arrayOf("text/csv", "application/json", "text/plain", "application/vnd.ms-excel", "text/comma-separated-values")

    Callout {
        Text("Only part of this playlist could be read. ${job.truncatedReason ?: "The source gave only part of the list."}", fontSize = 13.sp, color = MousaText)
        if (spotify?.connected == true && job.source == "spotify" && job.via == "embed") {
            Muted("Spotify is connected now. If this playlist is yours (or you collaborate on it), cancel this import and start it again: it is then read whole.")
        }
        @OptIn(ExperimentalLayoutApi::class)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (canConnect) Btn("Connect Spotify", { openLink(context, c.spotifyConnectUrl()) })
            if (extend == null) Btn("Add the rest", { c.openExtend(job.id) }, primary = true)
        }
        if (extend != null) {
            Row {
                Text("Export this same playlist at ", fontSize = 13.sp, color = MousaTextDim)
                Text("exportify.net", fontSize = 13.sp, color = MousaAccent, modifier = Modifier.clickable { openLink(context, "https://exportify.net") })
            }
            Muted("and paste the CSV (or choose the file): the tracks after the first ${job.total} are added and matched.")
            if (extend.file == null) {
                OutlinedTextField(
                    c.extendText, { c.extendText = it }, Modifier.fillMaxWidth(),
                    placeholder = { Text("Track Name,Artist Name(s),Album Name,Duration (ms)…") },
                    minLines = 3, maxLines = 5,
                    textStyle = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                )
            }
            @OptIn(ExperimentalLayoutApi::class)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Btn("Choose file…", { picker.launch(pickerTypes) })
                extend.file?.let { FileChip(it) { c.setExtendFile(null) } }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Btn(if (extend.busy) "Adding…" else "Add tracks", { c.extendJob(job.id) }, primary = true, enabled = !extend.busy)
                TextButton({ c.closeExtend() }, contentPadding = TIGHT) { Text("Cancel", fontSize = 13.sp, color = MousaTextDim) }
            }
        }
    }
}

private fun ImportController.spotifyConnectUrl(): String = container.api.spotifyConnectUrl()

// ---------------------------------------------------------------- review

@Composable
private fun ReviewSection(c: ImportController, job: ImportJob, review: ReviewState) {
    HorizontalDivider(color = MousaLine)
    Row(verticalAlignment = Alignment.CenterVertically) {
        Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Btn("Needs a decision ${job.counts.review + job.counts.unmatched}", { c.openReviewTab(job.id, ImportTrackFilter.Review) }, on = review.tab == ImportTrackFilter.Review)
            Btn("Failed downloads ${job.downloadsFailed}", { c.openReviewTab(job.id, ImportTrackFilter.Failed) }, on = review.tab == ImportTrackFilter.Failed)
        }
        TextButton({ c.closeReview() }, contentPadding = PaddingValues(horizontal = 8.dp)) { Text("✕", color = MousaTextDim) }
    }
    if (review.error != null) {
        ErrorText(review.error)
        Btn("Try again", { c.reviewPage(review.offset) })
        return
    }
    if (review.loading && review.tracks.isEmpty()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            CircularProgressIndicator(Modifier.size(12.dp), strokeWidth = 1.5.dp, color = MousaAccent)
            Muted("  Loading…")
        }
        return
    }
    if (review.tracks.isEmpty()) {
        Muted(
            if (review.tab == ImportTrackFilter.Review) "Nothing needs a decision right now. Tracks the matcher is unsure about collect here as the batches run."
            else "No failed downloads.",
        )
        return
    }
    review.tracks.forEach { track -> ReviewItem(c, job, track, review.tab) }
    val first = review.offset + 1
    val last = review.offset + review.tracks.size
    if (review.total > REVIEW_PAGE) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
            Btn("Previous", { c.reviewPage(maxOf(0, review.offset - REVIEW_PAGE)) }, enabled = review.offset > 0)
            Muted("$first–$last of ${review.total}")
            Btn("Next", { c.reviewPage(review.offset + REVIEW_PAGE) }, enabled = last < review.total)
        }
    } else {
        Muted("${review.total} track${if (review.total == 1) "" else "s"}")
    }
}

private fun ImportController.openReviewTab(jobId: Long, tab: ImportTrackFilter) = openReview(jobId, tab, toggle = false)

private fun uniqueCandidates(track: ImportJobTrack): List<SearchResult> {
    val seen = HashSet<String>()
    val out = ArrayList<SearchResult>()
    for (candidate in listOf(track.match) + track.alternatives) {
        if (candidate == null || !seen.add(candidate.videoId)) continue
        out.add(candidate)
    }
    return out
}

@Composable
private fun ReviewItem(c: ImportController, job: ImportJob, track: ImportJobTrack, tab: ImportTrackFilter) {
    val key = c.itemKey(job.id, track.position)
    val candidates = uniqueCandidates(track)
    val currentId = if (tab == ImportTrackFilter.Failed) track.match?.videoId else null
    val shown = candidates.take(2)
    val more = candidates.drop(2)
    val expanded = c.openCandidates[key] == true

    Column(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("${track.position + 1}", fontSize = 13.sp, color = MousaTextDim, modifier = Modifier.width(30.dp))
            Column(Modifier.weight(1f)) {
                Text(track.title, fontWeight = FontWeight.SemiBold, color = MousaText, maxLines = 2, overflow = TextOverflow.Ellipsis)
                val meta = buildString {
                    append(track.artist.ifEmpty { "Unknown artist" })
                    if (!track.album.isNullOrEmpty()) append(" · ${track.album}")
                    if ((track.durationMs ?: 0) > 0) append(" · ${formatDuration(track.durationMs!!)}")
                }
                Text(meta, fontSize = 12.sp, color = MousaTextDim, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            when {
                tab == ImportTrackFilter.Failed -> Pill("Download failed", MousaDanger)
                track.status == "ambiguous" -> Pill("Needs review", WarnColor)
                else -> Pill("No match", MousaDanger)
            }
        }
        if (tab == ImportTrackFilter.Failed && !track.downloadError.isNullOrEmpty()) ErrorText(track.downloadError)
        if (candidates.isEmpty()) {
            Muted("Nothing usable came up on YouTube — paste a link to the right video, or skip it.")
        } else {
            shown.forEach { CandidateRow(c, job, track, it, it.videoId == currentId) }
        }
        if (more.isNotEmpty()) {
            TextButton({ if (expanded) c.openCandidates.remove(key) else c.openCandidates[key] = true }, contentPadding = TIGHT) {
                Text(
                    (if (expanded) "▾ " else "▸ ") + "${more.size} more candidate${if (more.size == 1) "" else "s"}",
                    fontSize = 13.sp, color = MousaTextDim,
                )
            }
            if (expanded) more.forEach { CandidateRow(c, job, track, it, it.videoId == currentId) }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            OutlinedTextField(
                c.manualIds[key] ?: "", { c.manualIds[key] = it }, Modifier.weight(1f),
                placeholder = { Text("YouTube link or video id") }, singleLine = true, keyboardOptions = textFieldKeyboard,
            )
            Btn("Use", { c.pickManual(job.id, track.position) })
            TextButton({ c.pick(job.id, track.position, null) }, contentPadding = TIGHT) { Text("Skip", fontSize = 13.sp, color = MousaTextDim) }
        }
        HorizontalDivider(color = MousaLine, modifier = Modifier.padding(top = 6.dp))
    }
}

@Composable
private fun CandidateRow(c: ImportController, job: ImportJob, track: ImportJobTrack, candidate: SearchResult, current: Boolean) {
    val context = LocalContext.current
    val who = candidate.channel?.takeIf { it.isNotEmpty() } ?: candidate.artist
    val meta = listOfNotNull(
        who.ifEmpty { null },
        if (candidate.durationMs > 0) formatDuration(candidate.durationMs) else null,
        if (current) "current choice" else null,
    ).joinToString(" · ")
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(if (current) MousaSurfaceHigh else Color.Transparent).padding(start = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(candidate.title, fontSize = 14.sp, color = MousaText, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (meta.isNotEmpty()) Text(meta, fontSize = 12.sp, color = MousaTextDim, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        TextButton(
            { openLink(context, "https://www.youtube.com/watch?v=${Uri.encode(candidate.videoId)}") },
            contentPadding = PaddingValues(horizontal = 8.dp),
        ) { Text("Preview", fontSize = 13.sp, color = MousaTextDim) }
        Btn(if (current) "Retry" else "Use this", { c.pick(job.id, track.position, candidate.videoId) }, primary = !current)
    }
}

// ---------------------------------------------------------------- Connect Spotify

@Composable
private fun ConnectSection(c: ImportController, onSignIn: () -> Unit) {
    val context = LocalContext.current
    val status = c.spotify
    Column {
        H2("Your Spotify")
        if (status == null) {
            val err = c.spotifyError
            if (err != null) {
                ErrorText("Could not ask the server about Spotify: $err")
                Btn("Try again", { c.refreshSpotifyNow() })
            } else Muted("Checking Spotify…")
            return@Column
        }
        if (!status.configured) {
            Callout {
                Text(
                    "Connect Spotify is not set up on this server. It needs a Spotify app: put its Client ID in SPOTIFY_CLIENT_ID (in deploy/.env) — the README's Connect Spotify section walks through it — and register this exact redirect URI in the Spotify dashboard:",
                    fontSize = 13.sp, color = MousaText,
                )
                Text(status.redirectUri, fontSize = 12.sp, fontFamily = FontFamily.Monospace, color = MousaText)
                Muted("Until then links still work: albums and tracks in full, any playlist up to its first 100 tracks.")
            }
            return@Column
        }
        if (c.isGuest) {
            Muted("Sign in to connect Spotify: the link belongs to your mousa account, and it reads your own playlists and Liked Songs.")
            Btn("Sign in to connect Spotify", onSignIn)
            return@Column
        }
        if (!status.connected) {
            Muted("Sign in with your Spotify account to import the whole of any playlist you own or collaborate on, and your Liked Songs. The Spotify app's owner has to add your Spotify email under User Management first (at most 5 people).")
            Btn("Connect Spotify", { openLink(context, c.spotifyConnectUrl()) }, primary = true)
            return@Column
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                "Connected as ${status.displayName?.ifEmpty { null } ?: status.spotifyUserId ?: "your Spotify account"}",
                fontSize = 13.sp, color = MousaText, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f),
            )
            TextButton({ c.disconnectSpotify() }, contentPadding = TIGHT) { Text("Disconnect", fontSize = 13.sp, color = MousaAccent) }
            Btn("Refresh", { c.refreshSpotifyNow() })
        }
        SpotifyPlaylistsList(c)
    }
}

@Composable
private fun ImportAction(c: ImportController, key: String, url: String?, label: String) {
    val busy = c.busy
    val job = url?.let { c.activeJobFor(it) }
    if (job != null) {
        Btn("Importing…", { c.focusJob(job.id) })
        return
    }
    Btn(
        if (busy == key) "Reading…" else label,
        { if (url == null) c.startImport("liked") else c.startImport("playlist", url, key) },
        primary = true, enabled = busy == null,
    )
}

@Composable
private fun SpotifyPlaylistsList(c: ImportController) {
    val list = c.spotifyPlaylists
    if (list == null) {
        Muted("Loading your playlists…")
        return
    }
    list.error?.let {
        ErrorText(it)
        Btn("Try again", { c.refreshSpotifyNow() })
    }
    if (list.loading && list.items.isEmpty() && list.likedSongs == null) Muted("Loading your playlists…")
    val likedJob = c.jobs.firstOrNull { it.source == "liked" && (it.status == "running" || it.status == "waiting" || it.status == "paused") }
    val liked = list.likedSongs
    if (liked != null) {
        Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Box(Modifier.size(Dims.artSmall).clip(RoundedCornerShape(6.dp)).background(MousaSurfaceHigh), contentAlignment = Alignment.Center) {
                Text("♥", color = MousaAccent, fontSize = 20.sp)
            }
            Column(Modifier.weight(1f)) {
                Text("Liked Songs (${liked.trackCount})", fontWeight = FontWeight.SemiBold, color = MousaText)
                Text("Every song you liked on Spotify", fontSize = 12.sp, color = MousaTextDim)
            }
            if (likedJob != null) Btn("Importing…", { c.focusJob(likedJob.id) }) else ImportAction(c, "liked", null, "Import")
        }
    }
    list.items.forEach { p -> SpotifyRow(c, p) }
    if (liked == null && list.items.isEmpty() && !list.loading && list.error == null) Muted("No playlists on this Spotify account.")
    if (list.items.size < list.total) {
        Btn(
            if (list.loading) "Loading…" else "Show more (${list.items.size} of ${list.total})",
            { c.spotifyMore() }, enabled = !list.loading,
        )
    }
}

@Composable
private fun SpotifyRow(c: ImportController, p: SpotifyPlaylistSummary) {
    val who = if (p.ownedByMe) "yours" else if (!p.owner.isNullOrEmpty()) "by ${p.owner}" else ""
    Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        if (p.imageUrl != null) Artwork(p.imageUrl, Dims.artSmall)
        else Box(Modifier.size(Dims.artSmall).clip(RoundedCornerShape(6.dp)).background(MousaSurfaceHigh), contentAlignment = Alignment.Center) {
            Text(p.name.take(1).uppercase(), color = MousaTextDim, fontSize = 18.sp)
        }
        Column(Modifier.weight(1f)) {
            Text(p.name, fontWeight = FontWeight.SemiBold, color = MousaText, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(
                listOf(who, "${p.trackCount} track${if (p.trackCount == 1) "" else "s"}", if (p.collaborative) "collaborative" else "")
                    .filter { it.isNotEmpty() }.joinToString(" · "),
                fontSize = 12.sp, color = MousaTextDim,
            )
            if (!p.fullImport) {
                if (p.trackCount > 100) Text("Only the first 100 can be read — copy it into your own playlist in Spotify, or add the rest from an Exportify CSV.", fontSize = 12.sp, color = WarnColor)
                else Text("Not yours: read from its public page, which is fine up to 100 tracks.", fontSize = 12.sp, color = MousaTextDim)
            }
        }
        ImportAction(c, "pl:${p.id}", p.url, "Import")
    }
}
