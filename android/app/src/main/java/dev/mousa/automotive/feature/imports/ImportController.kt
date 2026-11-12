package dev.mousa.automotive.feature.imports

import android.content.ContentResolver
import android.net.Uri
import android.provider.OpenableColumns
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.ApiException
import dev.mousa.automotive.data.HealthResponse
import dev.mousa.automotive.data.ImportAction
import dev.mousa.automotive.data.ImportJob
import dev.mousa.automotive.data.ImportJobTrack
import dev.mousa.automotive.data.ImportTrackFilter
import dev.mousa.automotive.data.SpotifyLikedSongs
import dev.mousa.automotive.data.SpotifyPlaylistSummary
import dev.mousa.automotive.data.SpotifyStatus
import dev.mousa.automotive.state.AppData
import dev.mousa.automotive.ui.Toasts
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException

/** While the Import view is open or a job is working. */
const val POLL_FAST_MS = 3_000L

/** Review items per page: a 1,500-track job can have hundreds. */
const val REVIEW_PAGE = 25

/** Exportify CSVs of long playlists run to a few MB; anything this big is not one. */
private const val MAX_FILE_BYTES = 25L * 1024 * 1024

class ImportFile(val name: String, val size: Long, val text: String)

class ReviewState(
    val jobId: Long,
    val tab: ImportTrackFilter,
    val offset: Int = 0,
    val tracks: List<ImportJobTrack> = emptyList(),
    val total: Int = 0,
    val loading: Boolean = true,
    val error: String? = null,
)

class ExtendState(val jobId: Long, val file: ImportFile? = null, val busy: Boolean = false)

class SpotifyPlaylists(
    val items: List<SpotifyPlaylistSummary> = emptyList(),
    val total: Int = 0,
    val likedSongs: SpotifyLikedSongs? = null,
    val loading: Boolean = false,
    val error: String? = null,
)

fun jobWorking(job: ImportJob): Boolean = job.status == "running" || job.status == "waiting" || job.pendingDownloads > 0

/** The server lets a job go (DELETE) only once it is finished. */
fun jobRemovable(job: ImportJob): Boolean = job.status == "done" || job.status == "canceled" || job.status == "error"

/** The Spotify id in an open.spotify.com link (or spotify: URI), to tell whether a playlist is already importing. */
fun spotifyIdOf(url: String?): String? {
    if (url == null) return null
    return Regex("(?:playlist|album|track)[/:]([A-Za-z0-9]{10,})").find(url)?.groupValues?.get(1)
}

/**
 * The 11-character video id in anything a person would paste: a bare id, youtu.be/…,
 * youtube.com/watch?v=…, music.youtube.com, /shorts/, /embed/, /live/.
 */
fun youtubeIdOf(input: String): String? {
    val text = input.trim()
    val idRe = Regex("^[A-Za-z0-9_-]{11}$")
    if (idRe.matches(text)) return text
    val uri = try {
        Uri.parse(if (Regex("^[a-z]+://", RegexOption.IGNORE_CASE).containsMatchIn(text)) text else "https://$text")
    } catch (_: Exception) {
        return null
    }
    val host = (uri.host ?: return null).lowercase().replace(Regex("^(www\\.|m\\.|music\\.)"), "")
    val segments = uri.pathSegments
    var id: String? = null
    if (host == "youtu.be") id = segments.firstOrNull()
    else if (host == "youtube.com" || host == "youtube-nocookie.com") {
        id = uri.getQueryParameter("v")
            ?: if (segments.size >= 2 && segments[0] in setOf("shorts", "embed", "live", "v")) segments[1] else null
    }
    return id?.takeIf { idRe.matches(it) }
}

/** "in 12 s", "in 4:05", "any moment now" — until the next batch may start. */
fun countdownText(until: Long, now: Long = System.currentTimeMillis()): String {
    val ms = until - now
    if (ms <= 500) return "any moment now"
    val seconds = Math.ceil(ms / 1000.0).toLong()
    if (seconds < 60) return "in $seconds s"
    val minutes = seconds / 60
    if (minutes < 60) return "in $minutes:${(seconds % 60).toString().padStart(2, '0')}"
    return "in ${minutes / 60} h ${minutes % 60} min"
}

fun fmtBytes(bytes: Long): String {
    if (bytes <= 0) return "0 B"
    val units = listOf("B", "KB", "MB", "GB", "TB")
    val i = minOf(units.size - 1, (Math.log(bytes.toDouble()) / Math.log(1024.0)).toInt())
    val v = bytes / Math.pow(1024.0, i.toDouble())
    return (if (i == 0) "%.0f" else "%.1f").format(v) + " " + units[i]
}

/** "Road_Trip.csv" → "Road Trip": Exportify names its files after the playlist. */
private fun nameFromFile(file: ImportFile?): String {
    if (file == null) return ""
    return file.name.replace(Regex("\\.(csv|json|txt)$", RegexOption.IGNORE_CASE), "").replace(Regex("_+"), " ").trim()
}

/** The Import view's state and actions, a port of web/src/imports.ts. */
class ImportController(val container: AppContainer, private val scope: CoroutineScope) {
    private val api get() = container.api

    var jobs by mutableStateOf<List<ImportJob>>(emptyList())
    var jobsLoaded by mutableStateOf(false)
    var focus by mutableStateOf<Long?>(null)
    var review by mutableStateOf<ReviewState?>(null)
    var extend by mutableStateOf<ExtendState?>(null)
    var extendText by mutableStateOf("")
    var notes by mutableStateOf<Map<Long, String>>(emptyMap())
    var health by mutableStateOf<HealthResponse?>(null)
    var isGuest by mutableStateOf(false)

    var url by mutableStateOf("")
    var text by mutableStateOf("")
    var name by mutableStateOf("")
    var file by mutableStateOf<ImportFile?>(null)
    var busy by mutableStateOf<String?>(null)

    var spotify by mutableStateOf<SpotifyStatus?>(null)
    var spotifyError by mutableStateOf<String?>(null)
    var spotifyPlaylists by mutableStateOf<SpotifyPlaylists?>(null)

    /** What the reviewer typed into each "YouTube link or id" box, and which items have extra candidates expanded. */
    val manualIds = mutableStateMapOf<String, String>()
    val openCandidates = mutableStateMapOf<String, Boolean>()

    /** The job awaiting the "Stop importing?" confirmation. */
    var confirmCancel by mutableStateOf<ImportJob?>(null)

    private val picking = HashSet<String>()
    private var spotifyLoading = false
    private var lastPlaced: Map<Long, Int>? = null

    fun itemKey(jobId: Long, position: Int) = "$jobId:$position"

    fun activeJobFor(url: String): ImportJob? {
        val id = spotifyIdOf(url) ?: return null
        return jobs.firstOrNull {
            (it.status == "running" || it.status == "waiting" || it.status == "paused") && spotifyIdOf(it.sourceUrl) == id
        }
    }

    // ---------------------------------------------------------------- errors

    private fun explain(err: Throwable): String {
        if (err !is ApiException) return err.message ?: err.toString()
        return when (err.code) {
            "spotify_not_connected" -> {
                scope.launch { refreshSpotify() }
                err.message
            }
            "not_allowlisted" ->
                if (Regex("user management", RegexOption.IGNORE_CASE).containsMatchIn(err.message)) err.message
                else "${err.message} — ask the Spotify app's owner to add your Spotify email under User Management (max 5 users)"
            "spotify_error" -> "Spotify: ${err.message}"
            else -> err.message
        }
    }

    private fun isNetworkError(err: Throwable) = err is IOException && err !is ApiException

    /** Run a job action; a job that is gone (404) leaves the list instead of erroring forever. */
    private suspend fun <T> attempt(label: String, jobId: Long?, fn: suspend () -> T): T? {
        return try {
            fn()
        } catch (err: kotlinx.coroutines.CancellationException) {
            throw err
        } catch (err: Throwable) {
            if (err is ApiException && err.status == 404 && jobId != null) {
                dropJob(jobId)
                Toasts.show("$label: that import no longer exists")
                scope.launch { pollJobs() }
            } else if (!isNetworkError(err)) {
                Toasts.show("$label: ${explain(err)}")
            } else {
                Toasts.show("$label: ${err.message ?: "no connection"}")
            }
            null
        }
    }

    // ---------------------------------------------------------------- jobs list

    private fun upsertJob(job: ImportJob) {
        val at = jobs.indexOfFirst { it.id == job.id }
        jobs = if (at == -1) {
            (listOf(job) + jobs).sortedWith(compareByDescending<ImportJob> { it.createdAt }.thenByDescending { it.id })
        } else jobs.map { if (it.id == job.id) job else it }
    }

    private fun dropJob(id: Long) {
        jobs = jobs.filter { it.id != id }
        if (review?.jobId == id) review = null
        if (extend?.jobId == id) extend = null
        if (focus == id) focus = null
    }

    /** Poll while the screen is shown: fresh jobs at once, whether Spotify is linked, then every few seconds. */
    suspend fun run() {
        scope.launch { loadHealth() }
        scope.launch { loadGuest() }
        scope.launch { refreshSpotify() }
        while (true) {
            pollJobs()
            delay(POLL_FAST_MS)
        }
    }

    private suspend fun loadHealth() {
        try {
            health = api.health()
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Exception) {
        }
    }

    private suspend fun loadGuest() {
        try {
            isGuest = api.me().user?.isAnonymous == true
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Exception) {
        }
    }

    suspend fun pollJobs() {
        try {
            applyJobs(api.importJobs().jobs)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Exception) {
            // a failed poll is retried at the next one; a lost session is handled by the api client
        }
    }

    private fun reviewCount(job: ImportJob, tab: ImportTrackFilter) =
        if (tab == ImportTrackFilter.Review) job.counts.review + job.counts.unmatched else job.downloadsFailed

    private suspend fun applyJobs(next: List<ImportJob>) {
        val before = jobs
        if (!jobsLoaded || next != before) {
            jobs = next
            jobsLoaded = true
        }
        // a job's playlist grows as its downloads land: the shared playlists list follows
        val placed = next.associate { it.id to it.counts.placed }
        val prev = lastPlaced
        val grew = prev != null && next.any { prev[it.id] != it.counts.placed }
        lastPlaced = placed
        if (grew) {
            try {
                AppData.refreshPlaylists(container)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (_: Exception) {
            }
        }
        // the open review page follows the counts it lists
        val open = review
        if (open != null && !open.loading) {
            val was = before.firstOrNull { it.id == open.jobId }
            val now = next.firstOrNull { it.id == open.jobId }
            if (now == null) review = null
            else if (was != null && reviewCount(was, open.tab) != reviewCount(now, open.tab)) loadReview(null, true)
        }
    }

    // ---------------------------------------------------------------- starting a job

    fun startImport(kind: String, playlistUrl: String? = null, key: String = "") {
        if (busy != null) return
        var payloadUrl: String? = null
        var payloadText: String? = null
        var payloadName: String? = null
        var liked = false
        val busyKey: String
        when (kind) {
            "url" -> {
                val u = url.trim()
                if (u.isEmpty()) {
                    Toasts.show("Paste a Spotify playlist, album or track link first")
                    return
                }
                payloadUrl = u
                busyKey = "url"
            }
            "text" -> {
                val t = file?.text ?: text
                if (t.isBlank()) {
                    Toasts.show("Paste the CSV, or choose the exported file, first")
                    return
                }
                val n = name.trim().ifEmpty { nameFromFile(file) }
                payloadText = t
                payloadName = n.ifEmpty { null }
                busyKey = "text"
            }
            "liked" -> {
                liked = true
                busyKey = "liked"
            }
            else -> {
                payloadUrl = playlistUrl
                busyKey = key
            }
        }
        busy = busyKey
        scope.launch {
            val result = try {
                attempt("Import", null) { api.createImportJob(payloadUrl, payloadText, payloadName, liked) }
            } finally {
                busy = null
            }
            if (result == null) return@launch
            val job = result.job
            upsertJob(job)
            focus = job.id
            val plural = { n: Int -> if (n == 1) "" else "s" }
            if (result.upgraded) {
                Toasts.show("“${job.name}” now imports the whole playlist: ${result.added} more track${plural(result.added)}")
                if (kind == "url") url = ""
            } else if (result.existing) {
                Toasts.show("“${job.name}” is already being imported — here it is")
            } else {
                Toasts.show("Importing “${job.name}”: ${job.total} track${plural(job.total)}, matched ${job.batchSize} at a time")
                if (kind == "url") url = ""
                if (kind == "text") {
                    text = ""
                    file = null
                    name = ""
                }
            }
            try {
                AppData.refreshPlaylists(container)
            } catch (_: Exception) {
            }
            pollJobs()
        }
    }

    /** Read a chosen document as text (an Exportify CSV of a long playlist is a few MB). */
    suspend fun readFile(resolver: ContentResolver, uri: Uri): ImportFile? = withContext(Dispatchers.IO) {
        var fileName = "file"
        var size = -1L
        try {
            resolver.query(uri, null, null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val n = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val s = c.getColumnIndex(OpenableColumns.SIZE)
                    if (n >= 0) fileName = c.getString(n) ?: fileName
                    if (s >= 0 && !c.isNull(s)) size = c.getLong(s)
                }
            }
        } catch (_: Exception) {
        }
        if (size > MAX_FILE_BYTES) {
            Toasts.show("$fileName is ${Math.round(size / 1024.0 / 1024.0)} MB — that is not an Exportify export")
            return@withContext null
        }
        try {
            val bytes = resolver.openInputStream(uri)?.use { it.readBytes() } ?: throw IOException("could not open it")
            if (bytes.size > MAX_FILE_BYTES) {
                Toasts.show("$fileName is ${Math.round(bytes.size / 1024.0 / 1024.0)} MB — that is not an Exportify export")
                return@withContext null
            }
            ImportFile(fileName, bytes.size.toLong(), bytes.toString(Charsets.UTF_8))
        } catch (err: Exception) {
            Toasts.show("Could not read $fileName: ${err.message}")
            null
        }
    }

    // ---------------------------------------------------------------- job actions

    fun jobAction(id: Long, action: String) {
        val job = jobs.firstOrNull { it.id == id }
        if (action == "cancel") {
            confirmCancel = job
            return
        }
        scope.launch {
            if (action == "remove") {
                attempt("Remove", id) { api.deleteImportJob(id) } ?: return@launch
                dropJob(id)
                Toasts.show("Removed “${job?.name ?: "the import"}” from the list — its playlist stays")
                return@launch
            }
            runAction(id, action)
        }
    }

    fun confirmedCancel(job: ImportJob) {
        confirmCancel = null
        scope.launch { runAction(job.id, "cancel") }
    }

    private suspend fun runAction(id: Long, action: String) {
        val which = when (action) {
            "pause" -> ImportAction.Pause
            "resume" -> ImportAction.Resume
            else -> ImportAction.Cancel
        }
        val label = when (action) {
            "pause" -> "Pause"
            "resume" -> "Resume"
            else -> "Cancel"
        }
        val result = attempt(label, id) { api.importJobAction(id, which) } ?: return
        upsertJob(result.job)
        pollJobs()
    }

    fun focusJob(id: Long) {
        focus = id
    }

    // ---------------------------------------------------------------- review

    /** Open a job's review list on a tab; the same button again closes it. */
    fun openReview(jobId: Long, tab: ImportTrackFilter, toggle: Boolean = true) {
        val current = review
        if (current != null && current.jobId == jobId && current.tab == tab) {
            if (toggle) review = null
            return
        }
        review = ReviewState(jobId, tab)
        scope.launch { loadReview(0) }
    }

    fun closeReview() {
        review = null
    }

    fun reviewPage(offset: Int) {
        scope.launch { loadReview(offset) }
    }

    /** Load a page of the open review list. [quiet]: a background refresh that keeps the page on screen. */
    suspend fun loadReview(offset: Int?, quiet: Boolean = false) {
        val open = review ?: return
        val at = maxOf(0, offset ?: open.offset)
        if (!quiet) review = ReviewState(open.jobId, open.tab, at, open.tracks, open.total, loading = true)
        try {
            val res = api.importJob(open.jobId, open.tab, at, REVIEW_PAGE)
            val now = review
            if (now == null || now.jobId != open.jobId || now.tab != open.tab) return // the reviewer moved on
            // the last item of the last page was just settled: show the page before it
            if (res.tracks.isEmpty() && at > 0 && res.tracksTotal > 0) {
                loadReview((res.tracksTotal - 1) / REVIEW_PAGE * REVIEW_PAGE, quiet)
                return
            }
            val same = now.offset == at && !now.loading && now.total == res.tracksTotal && now.tracks == res.tracks
            if (!same) review = ReviewState(now.jobId, now.tab, at, res.tracks, res.tracksTotal, loading = false)
            upsertJob(res.job)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (err: Exception) {
            if (err is ApiException && err.status == 404) {
                dropJob(open.jobId)
                pollJobs()
                return
            }
            val now = review
            if (now != null && now.jobId == open.jobId && now.tab == open.tab) {
                review = ReviewState(now.jobId, now.tab, now.offset, now.tracks, now.total, loading = false, error = explain(err))
            }
        }
    }

    fun pick(jobId: Long, position: Int, videoId: String?) {
        scope.launch { pickTrack(jobId, position, videoId) }
    }

    /** [videoId] null: skip the track. */
    private suspend fun pickTrack(jobId: Long, position: Int, videoId: String?) {
        val key = itemKey(jobId, position)
        if (!picking.add(key)) return
        try {
            val label = if (videoId == null) "Skip" else "Pick"
            val result = attempt(label, jobId) {
                if (videoId == null) api.skipImportTrack(jobId, position) else api.pickImportTrack(jobId, position, videoId)
            } ?: return
            manualIds.remove(key)
            openCandidates.remove(key)
            upsertJob(result.job)
            val track = result.track
            if (track != null) {
                if (videoId == null) Toasts.show("Skipped “${track.title}”")
                else {
                    val what = track.match?.title ?: videoId
                    Toasts.show(
                        if (track.status == "already-in-library") "“${track.title}”: already in your library — it goes straight into the playlist"
                        else "“${track.title}”: downloading “$what”",
                    )
                }
            }
            loadReview(null, true)
        } finally {
            picking.remove(key)
        }
    }

    fun pickManual(jobId: Long, position: Int) {
        val value = manualIds[itemKey(jobId, position)] ?: ""
        if (value.isBlank()) {
            Toasts.show("Paste a YouTube link or video id first")
            return
        }
        val videoId = youtubeIdOf(value)
        if (videoId == null) {
            Toasts.show("That does not look like a YouTube link or an 11-character video id")
            return
        }
        pick(jobId, position, videoId)
    }

    // ---------------------------------------------------------------- add the rest

    fun openExtend(jobId: Long) {
        if (extend?.jobId == jobId) return
        extend = ExtendState(jobId)
        extendText = ""
    }

    fun closeExtend() {
        extend = null
        extendText = ""
    }

    fun setExtendFile(f: ImportFile?) {
        val form = extend ?: return
        extend = ExtendState(form.jobId, f, form.busy)
    }

    fun extendJob(jobId: Long) {
        val form = extend
        if (form == null || form.jobId != jobId || form.busy) return
        val t = form.file?.text ?: extendText
        if (t.isBlank()) {
            Toasts.show("Paste the Exportify CSV of this playlist, or choose the file, first")
            return
        }
        extend = ExtendState(jobId, form.file, busy = true)
        scope.launch {
            val result = attempt("Add the rest", jobId) { api.extendImportJob(jobId, t) }
            val after = extend
            if (result == null) {
                if (after?.jobId == jobId) extend = ExtendState(jobId, after.file, busy = false)
                return@launch
            }
            upsertJob(result.job)
            val added = result.added
            val note = if (added > 0) "Added $added more track${if (added == 1) "" else "s"} from the CSV"
            else "That list had nothing past the tracks already here"
            extend = null
            extendText = ""
            notes = notes + (jobId to note)
            Toasts.show(if (added > 0) "$note — matching carries on" else note)
            pollJobs()
        }
    }

    // ---------------------------------------------------------------- Connect Spotify

    /** Re-read whether Spotify is (still) linked; a linked account's playlists are read the first time, for a different account, or on [reload]. */
    suspend fun refreshSpotify(reload: Boolean = false) {
        if (spotifyLoading) return
        spotifyLoading = true
        try {
            val before = spotify
            val status = api.spotifyStatus()
            if (status != before || spotifyError != null) {
                spotify = status
                spotifyError = null
            }
            if (!status.connected || isGuest) {
                if (spotifyPlaylists != null) spotifyPlaylists = null
            } else if (reload || spotifyPlaylists == null || before?.spotifyUserId != status.spotifyUserId) {
                loadSpotifyPlaylists(0)
            }
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (err: Exception) {
            spotifyError = explain(err)
        } finally {
            spotifyLoading = false
        }
    }

    fun refreshSpotifyNow() {
        scope.launch { refreshSpotify(reload = true) }
    }

    fun spotifyMore() {
        scope.launch { loadSpotifyPlaylists(spotifyPlaylists?.items?.size ?: 0) }
    }

    private suspend fun loadSpotifyPlaylists(offset: Int) {
        val previous = spotifyPlaylists
        val keep = if (offset > 0) previous else null
        spotifyPlaylists = SpotifyPlaylists(keep?.items ?: emptyList(), keep?.total ?: 0, keep?.likedSongs, loading = true)
        try {
            val page = api.spotifyPlaylists(offset, 50)
            val items = if (keep != null) keep.items + page.playlists.filter { p -> keep.items.none { it.id == p.id } } else page.playlists
            spotifyPlaylists = SpotifyPlaylists(items, page.total, page.likedSongs)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (err: Exception) {
            val message = explain(err)
            val now = spotifyPlaylists
            spotifyPlaylists = SpotifyPlaylists(now?.items ?: emptyList(), now?.total ?: 0, now?.likedSongs, error = message)
        }
    }

    fun disconnectSpotify() {
        scope.launch {
            try {
                api.spotifyDisconnect()
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (err: Exception) {
                Toasts.show("Disconnect: ${explain(err)}")
                return@launch
            }
            spotify = spotify?.copy(connected = false, displayName = null, spotifyUserId = null)
            spotifyPlaylists = null
            Toasts.show("Spotify disconnected — its tokens are gone from this server")
        }
    }
}
