package dev.mousa.automotive.offline

import android.content.Context
import android.util.Log
import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.ApiException
import dev.mousa.automotive.data.SyncManifest
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.state.AppData
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.TimeUnit

/** One download in progress. */
data class Downloading(val trackId: Long, val title: String, val receivedBytes: Long, val totalBytes: Long)

/** What the account screen's "Downloads on this device" shows (web `OfflineStats`). */
data class OfflineStats(
    /** songs downloaded to this phone, and their bytes */
    val cachedCount: Int = 0,
    val cachedBytes: Long = 0,
    /** songs waiting to download, the one downloading now included */
    val queuedCount: Int = 0,
    val downloading: Downloading? = null,
    /** space left on the phone's storage */
    val freeBytes: Long = 0,
    /** why downloading stopped: "storage_full", "offline", "signed_out", or null */
    val blockedReason: String? = null,
)

/** A list's songs as they stand on this phone: what a playlist's Download button says. */
data class ListDownloadState(val total: Int, val stored: Int, val queued: Int)

/** A playlist as the offline manifest last saw it. */
data class ManifestPlaylist(val id: Long, val name: String, val updatedAt: Long, val trackCount: Int)

/**
 * Downloads on this phone (web/src/offline.ts): the songs someone chose to keep here.
 *
 * Nothing is downloaded on its own: a song comes to the phone only when asked for ("Download all"
 * on a playlist, "Download" in a song's menu) and stays until someone removes it. No expiry and
 * no eviction: a full phone stops downloading and says so.
 *
 * One file per song, `filesDir/offline/<trackId>`, shared by every playlist that holds it. The
 * queue of songs still to fetch is device-wide and persisted (`offline-queue.txt`), so a restart
 * carries on where it stopped. One download at a time, in queue order, only while the server is
 * reachable. The sync manifest (`GET /api/sync/manifest`) is kept per account so playlists open
 * with the server out of reach; it decides nothing about what is downloaded.
 */
object Offline {
    private const val TAG = "mousa"
    private const val SYNC_DEBOUNCE_MS = 2_000L
    private const val MANIFEST_MIN_INTERVAL_MS = 60_000L
    private const val FORCED_MIN_INTERVAL_MS = 15_000L
    private const val BOOT_DELAY_MS = 5_000L
    private const val MAX_ATTEMPTS = 3
    private val RETRY_DELAYS_MS = longArrayOf(5_000, 30_000)
    private const val GIVE_UP_MS = 30 * 60_000L
    private const val AUTH_HOLD_MS = 60_000L
    private const val PROGRESS_INTERVAL_MS = 250L
    private const val FALLBACK_SIZE = 10L * 1024 * 1024

    /** Never fill the phone below this much free space. */
    private const val MIN_FREE_BYTES = 128L * 1024 * 1024

    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = true }

    private val _downloaded = MutableStateFlow<Set<Long>>(emptySet())
    private val _pending = MutableStateFlow<Set<Long>>(emptySet())
    private val _stats = MutableStateFlow(OfflineStats())
    private val _manifest = MutableStateFlow<SyncManifest?>(null)

    /** Track ids whose audio file is on this phone. */
    val downloaded: StateFlow<Set<Long>> = _downloaded.asStateFlow()

    /** Track ids waiting to download, or downloading right now. */
    val pending: StateFlow<Set<Long>> = _pending.asStateFlow()

    /** False while the server can't be reached (the app then plays what is downloaded). */
    val serverReachable: StateFlow<Boolean> get() = Connectivity.reachable

    /** Stored, queued, in progress, space: for the "Downloads on this device" section. */
    val stats: StateFlow<OfflineStats> = _stats.asStateFlow()

    /** The account's playlists (ids only) and the tracks they hold, as last read from the server. */
    val manifest: StateFlow<SyncManifest?> = _manifest.asStateFlow()

    // ------------------------------------------------------------ state

    private val lock = Any()
    private var container: AppContainer? = null
    private var appContext: Context? = null
    private var scope: CoroutineScope? = null
    private var initialised = false
    private var storedLoaded = false

    /** id -> bytes of what is on the phone (insertion order: oldest download first). */
    private val stored = LinkedHashMap<Long, Long>()
    private val meta = HashMap<Long, Track>()

    /** The songs still to download, in order. */
    private var queue = LinkedHashSet<Long>()

    /** What the asker passed for a queued song (its size, name, missing flag). */
    private val asked = HashMap<Long, Track>()

    private class Failure(val count: Int, val retryAt: Long)

    private val failures = HashMap<Long, Failure>()
    private val brokenCounts = HashMap<Long, Int>()
    private var storageFull = false
    private var authHoldUntil = 0L
    private var bootHoldUntil = 0L

    private class Inflight(val track: Track) {
        @Volatile var received = 0L
        @Volatile var total = track.fileSize
        @Volatile var abortReason: String? = null
        @Volatile var call: Call? = null
    }

    @Volatile
    private var inflight: Inflight? = null
    private var pumpJob: Job? = null
    private var pumpAgain = false
    private var wakeJob: Job? = null
    private var wakeAt = 0L
    private var syncJob: Job? = null
    private var syncAt = 0L
    private var forceFetch: String? = null
    private var manifestFetchedAt = 0L
    private var accountKey: String? = null
    private var accountChecked = false
    private var lastProgressAt = 0L

    private val http = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        // no bytes for this long = a stalled download: dropped and retried
        .readTimeout(30, TimeUnit.SECONDS)
        .build()

    // ------------------------------------------------------------ files

    private fun root(): File = File(appContext!!.filesDir, "offline").also { it.mkdirs() }
    private fun audioFile(id: Long) = File(root(), id.toString())
    private fun partFile(id: Long) = File(root(), "$id.part")
    private fun etagFile(id: Long) = File(root(), "$id.part.etag")
    private fun metaDir(): File = File(appContext!!.filesDir, "offline-meta").also { it.mkdirs() }
    private fun metaFile(id: Long) = File(metaDir(), "$id.json")
    private fun queueFile() = File(appContext!!.filesDir, "offline-queue.txt")
    private fun manifestFile(key: String) = File(File(appContext!!.filesDir, "offline-manifest").also { it.mkdirs() }, "$key.json")

    // ------------------------------------------------------------ start

    /** The playback holder hands the application context over before [init]. */
    internal fun attach(context: Context) {
        if (appContext == null) appContext = context.applicationContext
    }

    fun init(container: AppContainer) {
        synchronized(lock) {
            if (initialised) return
            initialised = true
        }
        this.container = container
        val scope = container.appScope
        this.scope = scope
        val context = appContext ?: return
        bootHoldUntil = System.currentTimeMillis() + BOOT_DELAY_MS
        Connectivity.start(context, container, scope)
        scope.launch {
            loadStored()
            loadQueue()
            storedLoaded = true
            publish(force = true)
            pump()
        }
        // reachability: a reconnect re-reads the manifest and retries what failed; losing the server stops the download
        scope.launch {
            Connectivity.reachable.drop(1).collect { reachable ->
                if (reachable) {
                    requestSync("reconnect")
                    pump()
                } else {
                    abortDownload("offline")
                    publish(force = true)
                }
            }
        }
        // signing in or out, or another account's token: the manifest is the account's
        scope.launch {
            container.signedIn.collect {
                checkAccount()
                if (it) requestSync("boot")
                publish(force = true)
                pump()
            }
        }
        // the account's playlists changed: the manifest is out of date
        scope.launch {
            AppData.playlists.map { list -> list.map { it.id to it.updatedAt } }.distinctUntilChanged().drop(1).collect {
                requestSync("playlists")
            }
        }
    }

    private fun accountKeyNow(): String? {
        val token = container?.settings?.token?.trim().orEmpty()
        return if (token.isEmpty()) null else Integer.toHexString(token.hashCode()) + "-" + Integer.toHexString(container!!.settings.serverUrl.trim().hashCode())
    }

    /** The token changed (sign out, another account): the old account's manifest goes, the new one's snapshot loads. */
    private fun checkAccount() {
        val key = accountKeyNow()
        val first = !accountChecked
        accountChecked = true
        if (key == accountKey && !first) return
        val changed = !first && key != accountKey
        accountKey = key
        manifestFetchedAt = 0
        _manifest.value = null
        if (changed) {
            // another account (or none): the old one's playlists and last player state are not this one's
            runCatching { File(appContext!!.filesDir, "offline-manifest").deleteRecursively() }
            runCatching { File(appContext!!.filesDir, PlayerHolder.SNAPSHOT_FILE).delete() }
        }
        if (key == null) return
        runCatching {
            val file = manifestFile(key)
            if (file.exists()) _manifest.value = json.decodeFromString(SyncManifest.serializer(), file.readText())
        }
    }

    private fun loadStored() {
        stored.clear()
        meta.clear()
        val files = root().listFiles().orEmpty()
        for (file in files) {
            val id = file.name.toLongOrNull() ?: continue
            if (!file.isFile || file.length() == 0L) {
                file.delete()
                continue
            }
            stored[id] = file.length()
        }
        for (id in stored.keys.toList()) {
            runCatching {
                val file = metaFile(id)
                if (file.exists()) meta[id] = json.decodeFromString(Track.serializer(), file.readText())
            }
        }
        _downloaded.value = stored.keys.toSet()
    }

    private fun loadQueue() {
        val ids = runCatching {
            queueFile().takeIf { it.exists() }?.readText()?.split(',')?.mapNotNull { it.trim().toLongOrNull() }
        }.getOrNull().orEmpty()
        synchronized(lock) { queue = LinkedHashSet(ids.filter { it !in stored }) }
        // a partial left for a song that is not queued any more (cancelled, or removed): gone
        for (file in root().listFiles().orEmpty()) {
            val id = file.name.substringBefore('.').toLongOrNull() ?: continue
            if (file.name != id.toString() && id !in queue) file.delete()
        }
    }

    private fun saveQueue() {
        runCatching { queueFile().writeText(synchronized(lock) { queue.joinToString(",") }) }
    }

    // ------------------------------------------------------------ what the rest of the app reads

    /** The downloaded file of a track, or null when it is not on this phone. */
    fun localFile(trackId: Long): File? {
        val context = appContext ?: return null
        if (!synchronized(lock) { stored.containsKey(trackId) }) return null
        return File(File(context.filesDir, "offline"), trackId.toString()).takeIf { it.isFile }
    }

    fun isDownloaded(trackId: Long): Boolean = synchronized(lock) { stored.containsKey(trackId) }

    fun isPending(trackId: Long): Boolean = synchronized(lock) { queue.contains(trackId) && !stored.containsKey(trackId) }

    /** The downloaded songs this phone knows the details of, newest download first (offline views). */
    fun storedTracks(): List<Track> = synchronized(lock) {
        stored.keys.reversed().mapNotNull { meta[it] }
    }

    /** Tracks the offline manifest knows (every track in the account's playlists). */
    fun manifestTracks(): Map<Long, Track> = _manifest.value?.tracks?.associateBy { it.id }.orEmpty()

    /** The account's playlists as the offline manifest last saw them, most recently changed first. */
    fun manifestPlaylists(): List<ManifestPlaylist> =
        _manifest.value?.playlists.orEmpty()
            .sortedByDescending { it.updatedAt }
            .map { ManifestPlaylist(it.id, it.name, it.updatedAt, it.trackIds.size) }

    /** One playlist as the manifest last saw it (name and its tracks in order), for opening it without the server. */
    fun manifestPlaylist(id: Long): Pair<ManifestPlaylist, List<Track>>? {
        val manifest = _manifest.value ?: return null
        val playlist = manifest.playlists.firstOrNull { it.id == id } ?: return null
        val known = manifestTracks()
        return ManifestPlaylist(playlist.id, playlist.name, playlist.updatedAt, playlist.trackIds.size) to
            playlist.trackIds.mapNotNull { known[it] }
    }

    /** Count a list's songs on this phone, each once; a song whose file is missing counts only when downloaded. */
    fun listState(tracks: List<Track>): ListDownloadState {
        var total = 0
        var storedCount = 0
        var queued = 0
        val seen = HashSet<Long>()
        synchronized(lock) {
            for (track in tracks) {
                if (!seen.add(track.id)) continue
                if (stored.containsKey(track.id)) {
                    total++
                    storedCount++
                } else if (!track.missing) {
                    total++
                    if (queue.contains(track.id)) queued++
                }
            }
        }
        return ListDownloadState(total, storedCount, queued)
    }

    // ------------------------------------------------------------ what people ask for

    /**
     * Download these songs ("Download", a playlist's "Download all"): each one not downloaded or
     * queued yet joins the queue, once. A song asked for on its own goes ahead of what is queued.
     */
    fun download(trackIds: List<Long>) {
        enqueue(trackIds.map { id -> manifestTracks()[id] ?: meta[id] }, trackIds, first = trackIds.size == 1)
    }

    /** As [download], with the tracks themselves (a track whose file is missing on the server never joins the queue). */
    fun downloadTracks(tracks: List<Track>, first: Boolean = tracks.size == 1): Int =
        enqueue(tracks, tracks.map { it.id }, first)

    private fun enqueue(known: List<Track?>, ids: List<Long>, first: Boolean): Int {
        var added = 0
        synchronized(lock) {
            val askedIds = ArrayList<Long>()
            val seen = HashSet<Long>()
            ids.forEachIndexed { i, id ->
                val track = known.getOrNull(i)
                if (!seen.add(id) || track?.missing == true || stored.containsKey(id)) return@forEachIndexed
                askedIds.add(id)
                if (track != null) asked[id] = track
                if (!queue.contains(id)) added++
                failures.remove(id)
            }
            queue = if (first) {
                LinkedHashSet<Long>().also { next ->
                    next.addAll(askedIds)
                    next.addAll(queue.filter { it !in askedIds.toSet() })
                }
            } else {
                LinkedHashSet(queue).also { it.addAll(askedIds) }
            }
            // asked for now: no waiting on the start-up grace, and a full phone looks again
            bootHoldUntil = 0
            storageFull = false
        }
        queueChanged()
        return added
    }

    /** Stop downloading these songs (the ones not downloaded yet). */
    fun cancel(trackIds: List<Long>) {
        synchronized(lock) {
            for (id in trackIds) {
                if (!queue.remove(id)) continue
                asked.remove(id)
                failures.remove(id)
            }
        }
        inflight?.let { if (!synchronized(lock) { queue.contains(it.track.id) }) abort(it, "cancelled") }
        queueChanged()
    }

    /** Stop every download that has not finished. */
    fun cancelAll() = cancel(synchronized(lock) { queue.toList() })

    /** Try the queue again now: space was freed outside the app, or a song failed for a while. */
    fun retry() {
        synchronized(lock) {
            storageFull = false
            failures.clear()
        }
        pump()
        publish(force = true)
    }

    /**
     * Delete these songs from this phone ("Remove download", a playlist's "Remove downloads"), and
     * stop any of them still waiting. A song is stored once, so it goes from every playlist that holds it.
     */
    fun remove(trackIds: List<Long>) {
        cancel(trackIds)
        val gone = synchronized(lock) { trackIds.filter { stored.remove(it) != null } }
        if (gone.isNotEmpty()) {
            synchronized(lock) {
                gone.forEach { meta.remove(it) }
                // a phone out of room may download again
                storageFull = false
            }
            _downloaded.value = synchronized(lock) { stored.keys.toSet() }
            scope?.launch { gone.forEach { deleteFiles(it) } }
        }
        publish(force = true)
        pump()
    }

    /** Delete every download and stop the queue. */
    fun removeAll() {
        val ids = synchronized(lock) { stored.keys.toList() }
        val waiting = synchronized(lock) { queue.toList() }
        synchronized(lock) {
            queue = LinkedHashSet()
            asked.clear()
            stored.clear()
            meta.clear()
            failures.clear()
            brokenCounts.clear()
            storageFull = false
        }
        saveQueue()
        inflight?.let { abort(it, "removed") }
        _downloaded.value = emptySet()
        _pending.value = emptySet()
        scope?.launch { (ids + waiting).forEach { deleteFiles(it) } }
        publish(force = true)
    }

    private fun deleteFiles(id: Long) {
        runCatching { audioFile(id).delete() }
        runCatching { partFile(id).delete() }
        runCatching { etagFile(id).delete() }
        runCatching { metaFile(id).delete() }
    }

    /**
     * A downloaded copy failed to play: delete it, and download the song again, once. A file that
     * keeps breaking is not fetched in a loop: the second time it is only deleted.
     */
    fun evictBroken(trackId: Long) {
        val times: Int
        val track: Track?
        synchronized(lock) {
            if (!stored.containsKey(trackId)) return
            times = (brokenCounts[trackId] ?: 0) + 1
            brokenCounts[trackId] = times
            track = meta[trackId]
            stored.remove(trackId)
            meta.remove(trackId)
            storageFull = false
            if (times < 2) {
                if (track != null) asked[trackId] = track
                queue = LinkedHashSet<Long>().also { it.add(trackId); it.addAll(queue) }
            }
        }
        Log.w(TAG, "the downloaded copy of track $trackId does not play: ${if (times < 2) "downloading it again" else "removed from this device"}")
        _downloaded.value = synchronized(lock) { stored.keys.toSet() }
        scope?.launch { deleteFiles(trackId) }
        queueChanged()
    }

    /** Called when the player could not play something (the server answered or not). */
    fun reportNetworkFailure() = Connectivity.reportFailure()

    /** Why the server is taken for (un)reachable: what last changed the flag (for the playback log). */
    fun reachabilityReason(): String = Connectivity.reason

    /** Ask now whether the server answers. */
    fun probeNow() = Connectivity.probeSoon()

    /** Ask now and wait: true when the server answers. */
    suspend fun checkServer(): Boolean = Connectivity.check()

    private fun queueChanged() {
        saveQueue()
        publish(force = true)
        pump()
    }

    // ------------------------------------------------------------ the manifest

    /**
     * The account's playlists may have changed: re-read the manifest (debounced). "boot" re-reads it
     * at once; "playlists" and "reconnect" soon; anything else only once it is a minute old.
     */
    fun requestSync(reason: String) {
        val scope = scope ?: return
        synchronized(lock) {
            if (reason == "boot") forceFetch = "now"
            else if ((reason == "reconnect" || reason == "playlists") && forceFetch != "now") forceFetch = "soon"
            if (reason == "reconnect") failures.clear()
            scheduleSync(scope, SYNC_DEBOUNCE_MS)
        }
    }

    private fun scheduleSync(scope: CoroutineScope, delayMs: Long) {
        val at = System.currentTimeMillis() + delayMs
        // joined, not restarted: a steady stream of calls must not postpone the sync forever
        if (syncJob?.isActive == true && syncAt <= at) return
        syncJob?.cancel()
        syncAt = at
        syncJob = scope.launch {
            delay(delayMs)
            sync()
        }
    }

    private suspend fun sync() {
        val container = container ?: return
        checkAccount()
        if (accountKey == null) return
        val key = accountKey
        val force: String?
        synchronized(lock) {
            force = forceFetch
            forceFetch = null
        }
        val age = System.currentTimeMillis() - manifestFetchedAt
        val due = force == "now" || age >= MANIFEST_MIN_INTERVAL_MS || (force == "soon" && age >= FORCED_MIN_INTERVAL_MS)
        val reachable = serverReachable.value
        if (!due && force == "soon" && reachable) {
            // fetched moments ago: once more when the interval is up
            synchronized(lock) { forceFetch = "soon" }
            scheduleSync(container.appScope, FORCED_MIN_INTERVAL_MS - age)
        }
        if (due && reachable) {
            manifestFetchedAt = System.currentTimeMillis()
            try {
                val fresh = container.api.syncManifest()
                if (key != accountKey) return
                _manifest.value = fresh
                runCatching { manifestFile(key!!).writeText(json.encodeToString(SyncManifest.serializer(), fresh)) }
            } catch (error: IOException) {
                if (error !is ApiException) Connectivity.reportFailure()
                else Log.w(TAG, "could not read the offline manifest: ${error.message}")
            } catch (error: Exception) {
                Log.w(TAG, "could not read the offline manifest: ${error.message}")
            }
        }
        publish(force = true)
        pump()
    }

    // ------------------------------------------------------------ the download loop

    private fun canDownload(): Boolean =
        storedLoaded && serverReachable.value && !storageFull &&
            container?.settings?.token?.isNotBlank() == true

    private fun wake(at: Long) {
        val scope = scope ?: return
        synchronized(lock) {
            if (wakeJob?.isActive == true && wakeAt <= at) return
            wakeJob?.cancel()
            wakeAt = at
            wakeJob = scope.launch {
                delay((at - System.currentTimeMillis()).coerceAtLeast(0) + 50)
                pump()
            }
        }
    }

    /** The first queued song that is not downloaded and may be tried now. */
    private fun nextJob(): Long? {
        if (!canDownload()) return null
        val now = System.currentTimeMillis()
        val hold = maxOf(bootHoldUntil, authHoldUntil)
        if (now < hold) {
            wake(hold)
            return null
        }
        var soonest = Long.MAX_VALUE
        synchronized(lock) {
            for (id in queue) {
                if (stored.containsKey(id)) continue
                val retryAt = failures[id]?.retryAt ?: 0
                if (retryAt > now) {
                    soonest = minOf(soonest, retryAt)
                    continue
                }
                return id
            }
        }
        if (soonest < Long.MAX_VALUE) wake(soonest)
        return null
    }

    /** What is known of a queued song: the asker's copy, the manifest's, the server's. "gone": no longer in the library. */
    private suspend fun trackFor(id: Long): Any? {
        val known = synchronized(lock) { asked[id] ?: meta[id] } ?: manifestTracks()[id]
        if (known != null) return known
        return try {
            val track = container!!.api.track(id)
            synchronized(lock) { asked[id] = track }
            track
        } catch (error: ApiException) {
            if (error.status == 404) "gone" else null
        } catch (error: IOException) {
            Connectivity.reportFailure()
            null
        } catch (error: Exception) {
            null
        }
    }

    private fun dropFromQueue(id: Long, why: String) {
        Log.w(TAG, "not downloading track $id: $why")
        synchronized(lock) {
            queue.remove(id)
            asked.remove(id)
            failures.remove(id)
        }
        queueChanged()
    }

    private fun pump() {
        val scope = scope ?: return
        synchronized(lock) {
            if (pumpJob?.isActive == true) {
                pumpAgain = true
                return
            }
            pumpJob = scope.launch { runPump() }
        }
    }

    private suspend fun runPump() {
        try {
            do {
                synchronized(lock) { pumpAgain = false }
                while (true) {
                    val id = nextJob() ?: break
                    val track = trackFor(id)
                    if (!synchronized(lock) { queue.contains(id) && !stored.containsKey(id) }) continue
                    if (track == "gone") {
                        dropFromQueue(id, "it is no longer in the library")
                        continue
                    }
                    if (track !is Track) {
                        recordFailure(id, "could not look it up")
                        continue
                    }
                    if (track.missing) {
                        dropFromQueue(id, "its file is missing on the server")
                        continue
                    }
                    if (!hasRoom(track.fileSize.takeIf { it > 0 } ?: FALLBACK_SIZE)) {
                        synchronized(lock) { storageFull = true }
                        Log.w(TAG, "storage is full: downloads stop here until space frees up")
                        publish(force = true)
                        break
                    }
                    if (!synchronized(lock) { queue.contains(id) && !stored.containsKey(id) }) continue
                    val outcome = fetch(track)
                    if (outcome == Outcome.Blocked) break
                }
            } while (synchronized(lock) {
                    if (pumpAgain) true else {
                        pumpJob = null
                        false
                    }
                })
        } catch (error: Exception) {
            Log.e(TAG, "downloads stopped: ${error.message}", error)
            synchronized(lock) { pumpJob = null }
        }
    }

    private fun hasRoom(bytes: Long): Boolean {
        val usable = runCatching { appContext!!.filesDir.usableSpace }.getOrDefault(Long.MAX_VALUE)
        return usable - bytes >= MIN_FREE_BYTES
    }

    private fun recordFailure(id: Long, why: String, giveUp: Boolean = false): Outcome {
        val count = if (giveUp) MAX_ATTEMPTS else synchronized(lock) { (failures[id]?.count ?: 0) + 1 }
        val delayMs = if (count >= MAX_ATTEMPTS) GIVE_UP_MS else RETRY_DELAYS_MS.getOrElse(count - 1) { GIVE_UP_MS }
        synchronized(lock) { failures[id] = Failure(count, System.currentTimeMillis() + delayMs) }
        Log.w(TAG, "download of track $id failed ($why); ${if (count >= MAX_ATTEMPTS) "trying again later" else "will retry"}")
        return Outcome.Failed
    }

    private enum class Outcome { Stored, Failed, Aborted, Blocked }

    private fun abort(job: Inflight, reason: String) {
        if (job.abortReason != null) return
        job.abortReason = reason
        job.call?.cancel()
    }

    private fun abortDownload(reason: String) {
        inflight?.let { abort(it, reason) }
    }

    /** The size of the whole file as an answer gives it: a 206's Content-Range total, else Content-Length. */
    private fun answeredSize(res: Response): Long? {
        val encoding = res.header("Content-Encoding")
        if (encoding != null && encoding != "identity") return null
        val header = if (res.code == 206) Regex("/(\\d+)\\s*$").find(res.header("Content-Range").orEmpty())?.groupValues?.get(1)
        else res.header("Content-Length")
        return header?.toLongOrNull()?.takeIf { it > 0 }
    }

    private fun rangeStart(res: Response): Long? =
        Regex("^bytes\\s+(\\d+)-").find(res.header("Content-Range").orEmpty())?.groupValues?.get(1)?.toLongOrNull()

    /** Fetch one track into `<id>.part` and, once whole, rename it to `<id>`. A cut-off download resumes (Range + If-Range). */
    private fun fetch(track: Track): Outcome {
        val container = container ?: return Outcome.Failed
        val job = Inflight(track)
        inflight = job
        val part = partFile(track.id)
        val etagStore = etagFile(track.id)
        publish(force = true)
        var keepPart = false
        try {
            var resumeFrom = 0L
            var resumeEtag: String? = null
            if (part.exists() && etagStore.exists()) {
                resumeFrom = part.length()
                resumeEtag = runCatching { etagStore.readText() }.getOrNull()
            }
            if (resumeFrom == 0L || resumeEtag.isNullOrBlank()) {
                part.delete()
                etagStore.delete()
                resumeFrom = 0
            }
            val builder = Request.Builder()
                .url(container.api.url("/api/tracks/${track.id}/stream"))
                .header("X-Mousa-Device", container.settings.deviceId)
            container.settings.token.trim().takeIf { it.isNotEmpty() }?.let { builder.header("Authorization", "Bearer $it") }
            if (resumeFrom > 0) {
                builder.header("Range", "bytes=$resumeFrom-")
                builder.header("If-Range", resumeEtag!!)
            }
            val call = http.newCall(builder.get().build())
            job.call = call
            if (job.abortReason != null) return Outcome.Aborted
            call.execute().use { res ->
                val resumed = res.code == 206 && resumeFrom > 0 && rangeStart(res) == resumeFrom
                if (res.code != 200 && !resumed) {
                    if (res.code == 401 || res.code == 403) {
                        // every other track would be refused too: wait for sign-in to be sorted out
                        authHoldUntil = System.currentTimeMillis() + AUTH_HOLD_MS
                        wake(authHoldUntil)
                        Log.w(TAG, "downloads held: the server refused them (HTTP ${res.code})")
                        return Outcome.Blocked
                    }
                    if (res.code == 404) {
                        dropFromQueue(track.id, "it is no longer in the library")
                        return Outcome.Failed
                    }
                    // its file is gone from the server's disk (a drive unmounted?): no point retrying soon
                    if (res.code in 502..504) Connectivity.reportFailure()
                    return recordFailure(track.id, "HTTP ${res.code}", giveUp = res.code == 410)
                }
                val etag = res.header("ETag")
                // a weak validator cannot vouch for byte ranges: without a strong one the next attempt starts over
                if (etag != null && !etag.startsWith("W/")) etagStore.writeText(etag) else etagStore.delete()
                val expected = answeredSize(res)
                if (expected != null) job.total = expected
                if (resumed) job.received = resumeFrom
                if (!resumed) part.delete()
                val body = res.body ?: return recordFailure(track.id, "no body")
                keepPart = etag != null && !etag.startsWith("W/")
                FileOutputStream(part, resumed).use { out ->
                    val buffer = ByteArray(64 * 1024)
                    val input = body.byteStream()
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        out.write(buffer, 0, n)
                        job.received += n
                        publishProgress()
                        if (job.abortReason != null) break
                    }
                }
                if (job.abortReason != null) return Outcome.Aborted
                // checked against the answer's own length, not the database's
                if (expected != null && job.received != expected) {
                    return recordFailure(track.id, "received ${job.received} of $expected bytes")
                }
            }
            keepPart = false
            val target = audioFile(track.id)
            target.delete()
            if (!part.renameTo(target)) {
                part.delete()
                return recordFailure(track.id, "could not store it")
            }
            etagStore.delete()
            val stillWanted = synchronized(lock) { queue.contains(track.id) }
            if (!stillWanted) {
                // removed or cancelled while this was on its way in
                target.delete()
                return Outcome.Aborted
            }
            runCatching { metaFile(track.id).writeText(json.encodeToString(Track.serializer(), track)) }
            synchronized(lock) {
                stored[track.id] = target.length()
                meta[track.id] = track
                queue.remove(track.id)
                asked.remove(track.id)
                failures.remove(track.id)
            }
            _downloaded.value = synchronized(lock) { stored.keys.toSet() }
            saveQueue()
            return Outcome.Stored
        } catch (error: IOException) {
            val reason = job.abortReason
            if (reason != null) {
                // cancelled by us: not its fault; offline keeps the partial to resume from
                if (reason != "offline") keepPart = false
                return Outcome.Aborted
            }
            if (isNoSpace(error)) {
                synchronized(lock) { storageFull = true }
                Log.w(TAG, "storage is full: downloads stop here until space frees up")
                return Outcome.Blocked
            }
            // the request never reached the server, or the connection dropped mid-file
            Connectivity.reportFailure()
            return recordFailure(track.id, error.message ?: error.javaClass.simpleName)
        } finally {
            if (!keepPart && job.abortReason != "offline") {
                // nothing worth resuming from
                if (!synchronized(lock) { queue.contains(track.id) } || !etagStore.exists()) {
                    runCatching { part.delete() }
                    runCatching { etagStore.delete() }
                }
            }
            if (inflight === job) inflight = null
            publish(force = true)
            pump()
        }
    }

    private fun isNoSpace(error: IOException): Boolean {
        val text = "${error.message} ${error.cause?.message}"
        return text.contains("ENOSPC") || text.contains("No space left", ignoreCase = true)
    }

    // ------------------------------------------------------------ stats

    private fun publishProgress() {
        val now = System.currentTimeMillis()
        if (now - lastProgressAt < PROGRESS_INTERVAL_MS) return
        lastProgressAt = now
        publish(force = false)
    }

    private fun publish(force: Boolean) {
        val context = appContext ?: return
        var cachedBytes = 0L
        var cachedCount = 0
        var queuedCount = 0
        val pendingIds: Set<Long>
        synchronized(lock) {
            cachedCount = stored.size
            stored.values.forEach { cachedBytes += it }
            pendingIds = queue.filter { !stored.containsKey(it) }.toSet()
            queuedCount = pendingIds.size
        }
        val job = inflight
        val blocked = when {
            container?.settings?.token.isNullOrBlank() -> "signed_out"
            queuedCount > 0 && !serverReachable.value -> "offline"
            queuedCount > 0 && storageFull -> "storage_full"
            else -> null
        }
        val free = if (force || _stats.value.freeBytes == 0L) runCatching { context.filesDir.usableSpace }.getOrDefault(0L) else _stats.value.freeBytes
        _pending.value = pendingIds
        _stats.value = OfflineStats(
            cachedCount = cachedCount,
            cachedBytes = cachedBytes,
            queuedCount = queuedCount,
            downloading = job?.let { Downloading(it.track.id, it.track.title, it.received, it.total) },
            freeBytes = free,
            blockedReason = blocked,
        )
    }
}
