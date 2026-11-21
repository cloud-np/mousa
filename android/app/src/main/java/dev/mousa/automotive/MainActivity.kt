package dev.mousa.automotive

import android.app.SearchManager
import android.content.Intent
import android.os.Bundle
import android.provider.MediaStore
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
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
import androidx.media3.common.MediaItem
import dev.mousa.automotive.playback.PlaybackService
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.ui.ConnectionBanner
import dev.mousa.automotive.ui.MessageBanner
import dev.mousa.automotive.ui.MousaBackground
import dev.mousa.automotive.ui.MousaTheme
import dev.mousa.automotive.ui.NavRail
import dev.mousa.automotive.ui.PlayerBar
import dev.mousa.automotive.ui.ScreenHost
import dev.mousa.automotive.vm.MousaViewModel
import dev.mousa.automotive.vm.Screen
import kotlinx.coroutines.launch

/**
 * mousa's own full-screen car UI. It is marked distraction-optimised in the manifest, so the
 * car keeps it open while driving. Playback lives in [PlaybackService] and the process-wide
 * player, so the music and the car's media centre carry on when this screen closes.
 */
class MainActivity : ComponentActivity() {

    private val viewModel: MousaViewModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // the player (and its speakers) exist as soon as mousa is open, and the media session
        // with it, so the car's media card shows mousa
        PlayerHolder.player(this)
        runCatching { startService(Intent(this, PlaybackService::class.java)) }
        handleVoiceSearch(intent)

        setContent {
            MousaTheme {
                Surface(color = MousaBackground, modifier = Modifier.fillMaxSize()) {
                    val ui by viewModel.ui.collectAsStateWithLifecycle()

                    BackHandler(enabled = ui.screen != Screen.Home) { viewModel.back() }

                    Box(Modifier.fillMaxSize()) {
                        Row(Modifier.fillMaxSize()) {
                            NavRail(ui, onSelect = { viewModel.setScreen(it) })
                            Column(Modifier.fillMaxHeight().weight(1f)) {
                                ConnectionBanner(ui, viewModel)
                                Box(Modifier.weight(1f)) { ScreenHost(ui, viewModel) }
                                if (ui.screen != Screen.NowPlaying) PlayerBar(ui, viewModel)
                            }
                        }

                        ui.message?.let { message ->
                            MessageBanner(message) { viewModel.clearMessage() }
                        }
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleVoiceSearch(intent)
    }

    /** "Play road trip on mousa": a playlist by that name, else matching songs. */
    private fun handleVoiceSearch(intent: Intent?) {
        if (intent?.action != MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH) return
        val query = intent.getStringExtra(SearchManager.QUERY).orEmpty()
        val catalog = PlayerHolder.catalog(this)
        (application as MousaApplication).container.appScope.launch {
            catalog.play(MediaItem.Builder().setMediaId("voice:$query").build())
        }
    }

    override fun onResume() {
        super.onResume()
        viewModel.refreshAll()
    }
}
