package dev.mousa.automotive

import android.content.Intent
import android.content.pm.PackageManager
import androidx.activity.enableEdgeToEdge
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.PhoneApp
import dev.mousa.automotive.vm.Screen
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.mousa.automotive.playback.PlaybackService
import dev.mousa.automotive.ui.MousaBackground
import dev.mousa.automotive.ui.MousaSurfaceHigh
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTheme
import dev.mousa.automotive.ui.NavRail
import dev.mousa.automotive.ui.PlayerBar
import dev.mousa.automotive.ui.ScreenHost
import dev.mousa.automotive.vm.MousaViewModel

/**
 * Single-activity, full-screen car UI. Launching from the car app grid lands here;
 * playback itself lives in PlaybackService so it keeps running when this activity
 * goes away.
 */
class MainActivity : ComponentActivity() {

    private val viewModel: MousaViewModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // the same APK runs on a car screen (Android Automotive OS) and on a phone, which
        // gets its own layout
        val car = packageManager.hasSystemFeature(PackageManager.FEATURE_AUTOMOTIVE)
        Dims.phone = !car
        if (!car) {
            enableEdgeToEdge()
            if (savedInstanceState == null) viewModel.setScreen(Screen.Library)
        }

        // make sure the MediaSession exists so the car's media panel can see us
        startService(Intent(this, PlaybackService::class.java))

        setContent {
            MousaTheme {
                Surface(color = MousaBackground, modifier = Modifier.fillMaxSize()) {
                    val ui by viewModel.ui.collectAsStateWithLifecycle()

                    Box(Modifier.fillMaxSize()) {
                        if (Dims.phone) PhoneApp(ui, viewModel) else Row(Modifier.fillMaxSize()) {
                            NavRail(ui.screen, onSelect = { viewModel.setScreen(it) })
                            Column(Modifier.fillMaxHeight().weight(1f)) {
                                Box(Modifier.weight(1f)) { ScreenHost(ui, viewModel) }
                                PlayerBar(ui, viewModel)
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

    override fun onResume() {
        super.onResume()
        viewModel.refreshHealth()
        viewModel.refreshLibrary()
    }
}

@Composable
private fun MessageBanner(message: String, onDismiss: () -> Unit) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.BottomCenter) {
        Box(
            Modifier
                .padding(bottom = if (Dims.phone) 150.dp else 148.dp)
                .clip(RoundedCornerShape(999.dp))
                .background(MousaSurfaceHigh)
                .clickable(onClick = onDismiss)
                .padding(horizontal = 22.dp, vertical = 12.dp),
        ) {
            Text(
                message,
                style = MaterialTheme.typography.bodyMedium,
                color = MousaText,
                modifier = Modifier.align(Alignment.Center),
            )
        }
    }
}
