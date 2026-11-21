package dev.mousa.automotive.state

import android.app.Activity
import android.app.Application
import android.os.Bundle
import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.offline.Offline
import dev.mousa.automotive.ui.Toasts
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * App-level watchers that run whatever screen is open (web main.ts pollDownloads and
 * offline-ui.ts): a finished server download refreshes the lists, and the phone running out
 * of space is announced once.
 */
object DownloadsWatcher {
    private const val BACKGROUND_MS = 60_000L
    private const val STORAGE_FULL = "This device is out of space — downloads stopped. Free some space or remove downloads."

    /** Activities on screen: the process also lives on behind the music, where polling every few seconds only drains the battery. */
    @Volatile
    private var started = 0

    fun start(app: Application, container: AppContainer) {
        app.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityStarted(activity: Activity) { started++ }
            override fun onActivityStopped(activity: Activity) { started = (started - 1).coerceAtLeast(0) }
            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
            override fun onActivityResumed(activity: Activity) = Unit
            override fun onActivityPaused(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
            override fun onActivityDestroyed(activity: Activity) = Unit
        })
        container.appScope.launch { pollDownloads(container) }
        container.appScope.launch {
            var wasFull = false
            Offline.stats.collect { stats ->
                val full = stats.blockedReason == "storage_full"
                if (full && !wasFull) Toasts.show(STORAGE_FULL)
                wasFull = full
            }
        }
    }

    /** Every 1.2 s while something downloads, every 5 s otherwise (a minute in the background), only with the server in reach. */
    private suspend fun pollDownloads(container: AppContainer) {
        var done: Set<Long>? = null
        var wasActive = 0
        while (true) {
            var active = 0
            if (container.signedIn.value && Offline.serverReachable.value) {
                runCatching { container.api.downloads() }.onSuccess { response ->
                    active = response.active
                    val nowDone = response.jobs.filter { it.status == "done" }.map { it.id }.toSet()
                    val before = done
                    done = nowDone
                    // skip the first poll: jobs finished before the app looked are not news
                    if (before != null && nowDone.any { it !in before }) LibraryEvents.emit()
                    if (before != null && wasActive > 0 && active == 0) Toasts.show("Downloads finished")
                    wasActive = active
                }
            }
            delay(
                when {
                    started == 0 -> BACKGROUND_MS
                    active > 0 -> 1200L
                    else -> 5000L
                },
            )
        }
    }
}
