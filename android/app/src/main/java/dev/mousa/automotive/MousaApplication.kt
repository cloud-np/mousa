package dev.mousa.automotive

import android.app.Application
import android.content.Context
import dev.mousa.automotive.data.MousaApi
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.feature.theme.startThemeSync
import dev.mousa.automotive.offline.Offline
import dev.mousa.automotive.playback.PlayerSync
import dev.mousa.automotive.state.AppData
import dev.mousa.automotive.state.DownloadsWatcher
import dev.mousa.automotive.state.FriendsData
import dev.mousa.automotive.state.GiftNotifications
import dev.mousa.automotive.state.GiftsData
import dev.mousa.automotive.feature.gifts.GiftAudio
import dev.mousa.automotive.state.LibraryEvents
import dev.mousa.automotive.ui.nav.Navigator
import dev.mousa.automotive.ui.nav.Route
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** Long-lived collaborators, created once per process. */
class AppContainer(context: Context) {
    val settings = SettingsStore(context)
    val api = MousaApi(settings)

    /** Outlives any Activity: downloads, retries and playback callbacks use it. */
    val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** The server's player state; its event stream runs while the playback service does. */
    val playerSync = PlayerSync(api, appScope)

    /** The screen stack; here so it survives the Activity being recreated. */
    val navigator = Navigator()

    private val _signedIn = MutableStateFlow(settings.token.isNotBlank())

    /** False until the device has a token: the shell shows sign-in instead of the app. */
    val signedIn: StateFlow<Boolean> = _signedIn.asStateFlow()

    /** Save the server address and device token, reconnect, and reload what the app shows. */
    fun saveCredentials(serverUrl: String, token: String) {
        settings.save(serverUrl, token)
        playerSync.restart()
        _signedIn.value = settings.token.isNotBlank()
        if (_signedIn.value) {
            navigator.tab(Route.Home)
            appScope.launch { AppData.refreshPlaylists(this@AppContainer) }
            appScope.launch { FriendsData.refresh(this@AppContainer) } // ---- friends & sharing ----
            appScope.launch { GiftsData.refresh(this@AppContainer) } // ---- song gifts ----
        }
    }

    /** Forget the token: back to the sign-in screen. */
    fun signOut() {
        settings.token = ""
        playerSync.restart()
        _signedIn.value = false
        FriendsData.clear() // ---- friends & sharing ----
        GiftsData.clear() // ---- song gifts ----
        GiftAudio.stop()
        navigator.tab(Route.Home)
    }

    init {
        // the playlists' song counts follow the library
        appScope.launch { LibraryEvents.changed.collect { if (_signedIn.value) AppData.refreshPlaylists(this@AppContainer) } }
        // ---- friends & sharing ---- a request came in (live): the badges and the Friends page follow
        appScope.launch { FriendsData.changes.collect { if (_signedIn.value) FriendsData.refreshAndAnnounce(this@AppContainer) } }
        // ---- song gifts ---- a song came in, or one I sent was opened / reacted to: reload, then say so
        appScope.launch { GiftsData.events.collect { if (_signedIn.value) GiftsData.handle(this@AppContainer, it) } }
    }
}

class MousaApplication : Application() {
    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        container = AppContainer(this)
        PlayerHolder.attach(this, container)
        Offline.init(container)
        startThemeSync(container)
        container.appScope.launch { AppData.refreshPlaylists(container) }
        container.appScope.launch { FriendsData.refresh(container) } // ---- friends & sharing ----
        // ---- song gifts ----
        GiftNotifications.install(this)
        GiftAudio.install(container)
        container.appScope.launch { GiftsData.refresh(container) }
        DownloadsWatcher.start(this, container)
    }
}
