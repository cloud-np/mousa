package dev.mousa.automotive.feature.account

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import dev.mousa.automotive.data.ApiException
import dev.mousa.automotive.data.DeviceToken
import dev.mousa.automotive.data.MeResponse
import dev.mousa.automotive.data.SpotifyStatus
import dev.mousa.automotive.offline.OfflineDownloadsSection
import dev.mousa.automotive.playback.AndroidAutoStatus
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaDanger
import dev.mousa.automotive.ui.MousaLine
import dev.mousa.automotive.ui.MousaOnAccent
import dev.mousa.automotive.ui.MousaSurfaceHigh
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.ScreenHeader
import dev.mousa.automotive.ui.Toasts
import dev.mousa.automotive.ui.nav.LocalContainer
import dev.mousa.automotive.ui.nav.LocalNavigator
import dev.mousa.automotive.ui.nav.Route
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

private fun explain(t: Throwable): String = when (t) {
    is ApiException -> t.message
    else -> "can't reach the server"
}

/** The web's account dialog, as a screen: who, this device, car access, Spotify, theme, downloads, sign out. */
@Composable
fun AccountScreen() {
    val container = LocalContainer.current
    val navigator = LocalNavigator.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var me by remember { mutableStateOf<MeResponse?>(null) }
    var meFailed by remember { mutableStateOf(false) }
    var deviceName by remember { mutableStateOf(container.settings.deviceName) }
    var renaming by remember { mutableStateOf(false) }
    var tokens by remember { mutableStateOf<List<DeviceToken>?>(null) }
    var tokensFailed by remember { mutableStateOf(false) }
    var label by remember { mutableStateOf("") }
    var created by remember { mutableStateOf<String?>(null) }
    var spotify by remember { mutableStateOf<SpotifyStatus?>(null) }
    var confirmSignOut by remember { mutableStateOf(false) }

    suspend fun loadTokens() {
        runCatching { container.api.deviceTokens() }
            .onSuccess { tokens = it.tokens; tokensFailed = false }
            .onFailure { tokensFailed = true }
    }
    suspend fun loadSpotify() {
        spotify = runCatching { container.api.spotifyStatus() }.getOrNull()
    }

    LaunchedEffect(Unit) {
        runCatching { container.api.me() }.onSuccess { me = it }.onFailure { meFailed = true }
        loadTokens()
        loadSpotify()
    }

    val user = me?.user
    val signedInReal = user != null && !user.isAnonymous

    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = Dims.gutter)) {
        ScreenHeader(
            phoneTitle = true,
            title = "Account",
            subtitle = if (signedInReal) "Account & car access" else null,
            leading = {
                IconButton(onClick = { navigator.back() }) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                }
            },
        )

        // who
        Section("Signed in") {
            when {
                user != null -> {
                    val who = user.name.trim().ifEmpty { user.email ?: "Account" }
                    Text(if (user.isAnonymous) "Guest" else who, style = MaterialTheme.typography.titleMedium)
                    Text(
                        if (user.isAnonymous) "Data stays on this device" else (user.email ?: ""),
                        color = MousaTextDim,
                        style = MaterialTheme.typography.bodySmall,
                    )
                    if (!user.isAnonymous) {
                        Text(
                            "Your playlists, queue and history live with this account.",
                            color = MousaTextDim,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
                meFailed -> Text("Can't reach the server.", color = MousaTextDim)
                else -> Text("Loading…", color = MousaTextDim)
            }
            Text(
                "Server: ${container.settings.serverUrl}",
                color = MousaTextDim,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(top = 4.dp),
            )
        }

        // this device
        Section("This device") {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(deviceName, style = MaterialTheme.typography.titleMedium)
                    Text("The name other devices see in the device picker.", color = MousaTextDim, style = MaterialTheme.typography.bodySmall)
                }
                TextButton(onClick = { renaming = true }) { Text("Rename", color = MousaAccent) }
            }
        }

        // downloads on this device
        Section("Downloads on this device") { OfflineDownloadsSection() }

        // why mousa might be missing from the car
        Section("Android Auto") { AndroidAutoSection() }

        // car access
        if (signedInReal) {
            Section("Android Automotive / other devices") {
                Text(
                    "Create a token, then paste it into the car app. It stays valid until you revoke it.",
                    color = MousaTextDim,
                    style = MaterialTheme.typography.bodySmall,
                )
                Row(Modifier.padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = label,
                        onValueChange = { label = it },
                        placeholder = { Text("Label (e.g. Car)") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                    )
                    Button(
                        onClick = {
                            val name = label.trim().ifEmpty { "Car" }
                            scope.launch {
                                try {
                                    val made = container.api.createDeviceToken(name)
                                    created = made.token
                                    label = ""
                                    loadTokens()
                                    Toasts.show("Token created — copy it now, it is shown once")
                                } catch (t: Throwable) {
                                    Toasts.show("device token: ${explain(t)}")
                                }
                            }
                        },
                        colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                    ) { Text("Create token") }
                }
                when {
                    tokensFailed -> Text("Could not load tokens.", color = MousaTextDim, modifier = Modifier.padding(top = 8.dp))
                    tokens == null -> Text("Loading…", color = MousaTextDim, modifier = Modifier.padding(top = 8.dp))
                    tokens!!.isEmpty() -> Text("No tokens yet.", color = MousaTextDim, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 8.dp))
                    else -> tokens!!.forEach { t ->
                        val fmt = DateFormat.getDateInstance(DateFormat.SHORT)
                        Row(Modifier.fillMaxWidth().padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(t.label ?: "device")
                                Text(
                                    fmt.format(Date(t.createdAt)) +
                                        (t.lastUsedAt?.let { " · used ${fmt.format(Date(it))}" } ?: " · never used"),
                                    color = MousaTextDim,
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            }
                            IconButton(onClick = {
                                scope.launch {
                                    try {
                                        container.api.revokeDeviceToken(t.id)
                                        created = null
                                        loadTokens()
                                        Toasts.show("Token revoked")
                                    } catch (e: Throwable) {
                                        Toasts.show("revoke token: ${explain(e)}")
                                    }
                                }
                            }) { Icon(Icons.Filled.Delete, contentDescription = "Revoke", tint = MousaDanger) }
                        }
                    }
                }
            }
        }

        // spotify
        Section("Spotify") {
            val s = spotify
            when {
                s == null -> Text("Spotify status unavailable.", color = MousaTextDim, style = MaterialTheme.typography.bodySmall)
                !s.configured -> Text(
                    "Connect Spotify is not set up on this server (SPOTIFY_CLIENT_ID is missing).",
                    color = MousaTextDim,
                    style = MaterialTheme.typography.bodySmall,
                )
                s.connected -> {
                    Text("Connected as ${s.displayName ?: s.spotifyUserId ?: "Spotify user"}")
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(top = 8.dp)) {
                        OutlinedButton(onClick = { scope.launch { loadSpotify(); Toasts.show("Spotify refreshed") } }) { Text("Refresh") }
                        OutlinedButton(onClick = {
                            scope.launch {
                                try {
                                    container.api.spotifyDisconnect()
                                    loadSpotify()
                                    Toasts.show("Spotify disconnected — its tokens are gone from this server")
                                } catch (t: Throwable) {
                                    Toasts.show("Disconnect: ${explain(t)}")
                                }
                            }
                        }) { Text("Disconnect") }
                    }
                }
                else -> {
                    Text("Not connected.", color = MousaTextDim, style = MaterialTheme.typography.bodySmall)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(top = 8.dp)) {
                        Button(
                            onClick = {
                                runCatching {
                                    context.startActivity(
                                        Intent(Intent.ACTION_VIEW, Uri.parse(container.api.spotifyConnectUrl()))
                                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                                    )
                                }.onFailure { Toasts.show("No browser to open Spotify with") }
                            },
                            colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                        ) { Text("Connect Spotify") }
                        OutlinedButton(onClick = { scope.launch { loadSpotify() } }) { Text("Refresh") }
                    }
                }
            }
        }

        // theme
        Section("Appearance") {
            OutlinedButton(onClick = { navigator.open(Route.Theme) }, modifier = Modifier.fillMaxWidth()) { Text("Theme") }
        }

        // sign out
        Section(null) {
            OutlinedButton(
                onClick = { confirmSignOut = true },
                modifier = Modifier.fillMaxWidth(),
            ) { Text("Sign out", color = MousaDanger) }
        }
    }

    if (renaming) {
        var draft by remember { mutableStateOf(deviceName) }
        AlertDialog(
            onDismissRequest = { renaming = false },
            title = { Text("Rename this device") },
            text = {
                OutlinedTextField(value = draft, onValueChange = { draft = it }, singleLine = true, label = { Text("Device name") })
            },
            confirmButton = {
                TextButton(
                    enabled = draft.isNotBlank(),
                    onClick = {
                        container.settings.deviceName = draft
                        deviceName = container.settings.deviceName
                        renaming = false
                        // the server lists devices by the name their stream gave: a new stream, under the new name
                        container.playerSync.restart(forget = false)
                    },
                ) { Text("Save", color = MousaAccent) }
            },
            dismissButton = { TextButton(onClick = { renaming = false }) { Text("Cancel") } },
        )
    }

    created?.let { value ->
        AlertDialog(
            onDismissRequest = { created = null },
            title = { Text("Copy this now") },
            text = {
                Column {
                    Text("It is shown only once:", color = MousaTextDim, style = MaterialTheme.typography.bodySmall)
                    Text(
                        value,
                        fontFamily = FontFamily.Monospace,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.padding(top = 8.dp),
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    val clip = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    clip.setPrimaryClip(ClipData.newPlainText("mousa device token", value))
                    Toasts.show("Token copied")
                }) { Text("Copy", color = MousaAccent) }
            },
            dismissButton = { TextButton(onClick = { created = null }) { Text("Close") } },
        )
    }

    if (confirmSignOut) {
        AlertDialog(
            onDismissRequest = { confirmSignOut = false },
            title = { Text("Sign out?") },
            text = { Text("This device forgets its token. Sign in again to keep listening.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmSignOut = false
                    container.signOut()
                }) { Text("Sign out", color = MousaDanger) }
            },
            dismissButton = { TextButton(onClick = { confirmSignOut = false }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun AndroidAutoSection() {
    val context = LocalContext.current
    var report by remember { mutableStateOf(AndroidAutoStatus.report(context)) }
    // read again whenever the screen comes back (after changing a setting elsewhere)
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle) {
        lifecycle.currentStateFlow.collect { state ->
            if (state == androidx.lifecycle.Lifecycle.State.RESUMED) report = AndroidAutoStatus.report(context)
        }
    }

    @Composable
    fun Check(ok: Boolean, text: String) {
        Row(Modifier.padding(vertical = 3.dp)) {
            Text(if (ok) "✓" else "!", color = if (ok) MousaAccent else MousaDanger, modifier = Modifier.padding(end = 10.dp))
            Text(text, style = MaterialTheme.typography.bodyMedium)
        }
    }

    Check(report.androidAutoVersion != null, report.androidAutoVersion?.let { "Android Auto $it is installed" } ?: "Android Auto is not installed on this phone")
    Check(report.mediaServiceVisible, if (report.mediaServiceVisible) "mousa offers Android Auto its media library" else "mousa's media service is missing — reinstall the app")
    Check(
        report.fromPlayStore,
        if (report.fromPlayStore) {
            "Installed from the Play Store"
        } else {
            "Installed outside the Play Store: Android Auto hides mousa (even from Customize launcher) until its Unknown sources setting is on"
        },
    )
    Check(
        report.lastConnectedAt > 0,
        if (report.lastConnectedAt > 0) {
            "Android Auto last opened mousa " + DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(report.lastConnectedAt))
        } else {
            "Android Auto has never opened mousa on this phone"
        },
    )
    Check(
        report.batteryUnrestricted,
        if (report.batteryUnrestricted) "Battery: not restricted" else "Battery: optimised — the phone may put mousa to sleep in the background",
    )

    if (!report.fromPlayStore) {
        Text(
            "If mousa is missing in the car: Android Auto settings → tap Version about ten times → ⋮ → Developer settings → " +
                "Unknown sources on. Then Customize launcher → tick mousa, and reconnect the car. Android Auto updates can " +
                "switch Unknown sources off again — check it there first when mousa disappears.",
            color = MousaTextDim,
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.padding(top = 8.dp),
        )
    }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(top = 10.dp)) {
        OutlinedButton(onClick = { AndroidAutoStatus.openAndroidAutoSettings(context) }) { Text("Android Auto settings") }
        if (!report.batteryUnrestricted) {
            OutlinedButton(onClick = { AndroidAutoStatus.openBatterySettings(context) }) { Text("Allow background") }
        }
    }
}

@Composable
private fun Section(title: String?, content: @Composable () -> Unit) {
    HorizontalDivider(color = MousaLine, modifier = Modifier.padding(top = 16.dp))
    Column(Modifier.fillMaxWidth().padding(vertical = 12.dp)) {
        if (title != null) {
            Text(title, style = MaterialTheme.typography.titleSmall, color = MousaTextDim, modifier = Modifier.padding(bottom = 8.dp))
        }
        content()
    }
}
