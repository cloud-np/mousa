package dev.mousa.automotive.offline

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.util.Log
import dev.mousa.automotive.AppContainer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Dispatchers
import okhttp3.OkHttpClient
import okhttp3.Request
import java.util.concurrent.TimeUnit

/**
 * Is the mousa server reachable right now? (web/src/connectivity.ts)
 *
 * One flag for the whole app. The phone being "online" is not enough: with Tailscale off the
 * network is up and the server's address still can't be reached, and with the container
 * restarting the proxy answers 502-504. So the flag follows `GET /api/health`, asked every
 * [PERIODIC_MS] while reachable, with backoff while not, at once when the network changes, and
 * when something reports a failed request ([reportFailure]).
 *
 * One failed probe is not proof, though (a locked phone waking its radio and the tailnet is
 * slow): a failed probe is asked again once before the server is taken for out of reach.
 */
internal object Connectivity {
    private const val PROBE_TIMEOUT_MS = 6_000L
    private const val CONFIRM_DELAY_MS = 1_500L
    private const val PROBE_MIN_MS = 5_000L
    private const val PROBE_MAX_MS = 60_000L
    private const val PERIODIC_MS = 45_000L

    private val _reachable = MutableStateFlow(true)
    val reachable: StateFlow<Boolean> = _reachable.asStateFlow()

    /** What last changed the flag (for the playback log). */
    @Volatile
    var reason = "start"
        private set

    private var container: AppContainer? = null
    private var scope: CoroutineScope? = null
    private var started = false
    private var loop: Job? = null
    private var probeDelay = PROBE_MIN_MS

    @Volatile
    private var probing: Job? = null

    private val client = OkHttpClient.Builder()
        .connectTimeout(PROBE_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .readTimeout(PROBE_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .callTimeout(PROBE_TIMEOUT_MS + 1_000, TimeUnit.MILLISECONDS)
        .build()

    fun start(context: Context, container: AppContainer, scope: CoroutineScope) {
        if (started) return
        started = true
        this.container = container
        this.scope = scope
        runCatching {
            val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            manager.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    probeSoon()
                }

                override fun onLost(network: Network) {
                    set(false, "the phone has no network")
                }
            })
        }
        loop = scope.launch {
            while (isActive) {
                delay(if (_reachable.value) PERIODIC_MS else probeDelay)
                if (!_reachable.value) probeDelay = (probeDelay * 2).coerceAtMost(PROBE_MAX_MS)
                probe()
            }
        }
    }

    /** A request could not reach the server: check whether it is still there. */
    fun reportFailure() {
        probeSoon()
    }

    /** The server answered a request: it is there. */
    fun reportOk() {
        set(true, "a request was answered")
    }

    fun probeSoon() {
        val scope = scope ?: return
        if (probing?.isActive == true) return
        probing = scope.launch { probe() }
    }

    private suspend fun probe() {
        if (askOnce()) return
        // one failure is not proof: ask again before taking the server for gone
        if (_reachable.value) delay(CONFIRM_DELAY_MS)
        if (!askOnce()) set(false, "the health probe failed")
    }

    private suspend fun askOnce(): Boolean {
        val api = container?.api ?: return true
        val ok = withContext(Dispatchers.IO) {
            runCatching {
                client.newCall(Request.Builder().url(api.url("/api/health")).get().build()).execute().use { response ->
                    // a proxy's 502-504 (HTML) means the container is down; mousa itself answers JSON
                    !(response.code in 502..504 && response.header("Content-Type")?.contains("application/json") != true)
                }
            }.getOrDefault(false)
        }
        if (ok) set(true, "the health probe was answered")
        return ok
    }

    private fun set(next: Boolean, why: String) {
        if (_reachable.value == next) {
            if (next) probeDelay = PROBE_MIN_MS
            return
        }
        reason = why
        _reachable.value = next
        probeDelay = PROBE_MIN_MS
        Log.i("mousa", "server ${if (next) "reachable again" else "unreachable, offline mode"} ($why)")
    }
}
