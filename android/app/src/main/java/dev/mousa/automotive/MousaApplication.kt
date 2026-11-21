package dev.mousa.automotive

import android.app.Application
import android.content.Context
import dev.mousa.automotive.data.MousaApi
import dev.mousa.automotive.playback.PlayerRepository
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob

/** Long-lived collaborators, created once per process. */
class AppContainer(context: Context) {
    val settings = SettingsStore(context)
    val api = MousaApi(settings)

    /** Outlives any Activity: downloads, retries and playback callbacks use it. */
    val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** The server's player, kept in sync for the whole process (not just while a screen is open). */
    val repository = PlayerRepository(api, appScope)
}

class MousaApplication : Application() {
    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        container = AppContainer(this)
    }
}
