package dev.mousa.automotive

import android.app.SearchManager
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.provider.MediaStore
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.mousa.automotive.feature.gifts.GiftActions
import dev.mousa.automotive.playback.PlaybackService
import dev.mousa.automotive.state.GiftNotifications
import dev.mousa.automotive.ui.AppRoot
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.MousaBackground
import dev.mousa.automotive.ui.MousaTheme
import dev.mousa.automotive.ui.NavRail
import dev.mousa.automotive.ui.PlayerBar
import dev.mousa.automotive.ui.nav.LocalNavigator
import dev.mousa.automotive.ui.nav.Route
import dev.mousa.automotive.ui.nav.RouteHost
import dev.mousa.automotive.vm.MousaViewModel

/**
 * Single-activity UI. Launching from the car app grid lands here; playback itself lives in
 * PlaybackService so it keeps running when this activity goes away. A phone gets the app
 * shell (ui/Phone.kt); a car screen keeps its side menu and wide player bar.
 */
class MainActivity : ComponentActivity() {

    // only the car layout uses it (lazy: a phone never creates it)
    private val carViewModel: MousaViewModel by viewModels()
    private var car = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // the same APK runs on a car screen (Android Automotive OS) and on a phone, which
        // gets its own layout
        car = packageManager.hasSystemFeature(PackageManager.FEATURE_AUTOMOTIVE)
        Dims.phone = !car
        if (!car) enableEdgeToEdge()

        // make sure the MediaSession exists so the car's media panel can see us
        startService(Intent(this, PlaybackService::class.java))
        playFromVoice(intent)
        if (savedInstanceState == null) openGift(intent)

        setContent {
            MousaTheme {
                Surface(color = MousaBackground, modifier = Modifier.fillMaxSize()) {
                    AppRoot(car = { CarApp() })
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        playFromVoice(intent)
        openGift(intent)
    }

    /** ---- song gifts ---- the "sent you a song" notification was tapped: open that gift. */
    private fun openGift(intent: Intent?) {
        if (intent?.action != GiftNotifications.ACTION_OPEN) return
        val id = intent.getLongExtra(GiftNotifications.EXTRA_GIFT, -1L)
        if (id < 0) return
        GiftActions((application as MousaApplication).container).openFromNotification(id)
    }

    /**
     * "Play road trip on mousa" handed to the app (rather than to the media session): matching
     * songs from the library, or what was playing for an empty request, moved to this device.
     */
    private fun playFromVoice(intent: Intent?) {
        if (intent?.action != MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH) return
        val query = intent.getStringExtra(SearchManager.QUERY).orEmpty().trim()
        val container = (application as MousaApplication).container
        container.playerSync.command("Play") {
            val tracks = if (query.isEmpty()) emptyList() else tracks(limit = 50, query = query).tracks.filter { !it.missing }
            when {
                tracks.isNotEmpty() -> playQueue(tracks.map { it.id }, "search", 0)
                query.isEmpty() -> play()
                else -> throw dev.mousa.automotive.data.ApiException(404, "not_found", "Nothing matches \"$query\"")
            }
            playHere()
        }
    }

    override fun onResume() {
        super.onResume()
        if (car) {
            carViewModel.refreshHealth()
            carViewModel.refreshLibrary()
        }
    }

    @androidx.compose.runtime.Composable
    private fun CarApp() {
        val navigator = LocalNavigator.current
        val stack by navigator.stack.collectAsStateWithLifecycle()
        val ui by carViewModel.ui.collectAsStateWithLifecycle()
        Row(Modifier.fillMaxSize()) {
            NavRail(stack.last(), onSelect = { navigator.tab(it) })
            Column(Modifier.fillMaxHeight().weight(1f)) {
                Box(Modifier.weight(1f)) { RouteHost(stack.last()) }
                PlayerBar(ui, carViewModel, onQueue = { navigator.tab(Route.Queue) })
            }
        }
    }
}
