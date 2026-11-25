package dev.mousa.automotive.ui

import android.app.Activity
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.AccountCircle
import androidx.compose.material.icons.filled.Explore
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.LibraryMusic
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import coil.compose.AsyncImage
import dev.mousa.automotive.MousaApplication
import dev.mousa.automotive.feature.account.SignInScreen
import dev.mousa.automotive.feature.menu.MenuHost
import dev.mousa.automotive.feature.nowplaying.MiniPlayer
import dev.mousa.automotive.state.FriendsData
import dev.mousa.automotive.state.GiftsData
import dev.mousa.automotive.feature.gifts.GiftHost
import dev.mousa.automotive.ui.nav.LocalContainer
import dev.mousa.automotive.ui.nav.LocalNavigator
import dev.mousa.automotive.ui.nav.Navigator
import dev.mousa.automotive.ui.nav.Route
import dev.mousa.automotive.ui.nav.RouteHost
import java.util.Calendar
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * The root of the app: provides the container and navigator, shows sign-in until the
 * device has a token, handles back, and hosts the menus and toasts. [car] draws the car
 * layout; a phone gets [PhoneShell].
 */
@Composable
fun AppRoot(car: @Composable () -> Unit) {
    val context = LocalContext.current
    val container = (context.applicationContext as MousaApplication).container
    val navigator = container.navigator
    val signedIn by container.signedIn.collectAsStateWithLifecycle()
    val player by container.playerSync.state.collectAsStateWithLifecycle()
    val playingHere = player?.isPlaying == true && player?.activeDevice?.id == container.settings.deviceId

    // back closes the top layer, then walks to the parent view, and at the root goes Home;
    // at Home it keeps the app alive while music plays here (leaving would stop it)
    BackHandler(enabled = signedIn) {
        if (!navigator.back()) {
            val activity = context as? Activity
            if (playingHere) activity?.moveTaskToBack(true) else activity?.finish()
        }
    }

    val snackbar = remember { SnackbarHostState() }
    var toastKind by remember { mutableStateOf(ToastKind.Info) }
    LaunchedEffect(Unit) {
        var timer: Job? = null
        Toasts.messages.collect { toast ->
            timer?.cancel()
            snackbar.currentSnackbarData?.dismiss()
            toastKind = toast.kind
            // Snackbar's Short/Long are 4/10 s; store.ts wants 3.5 s, errors 6 s
            launch { snackbar.showSnackbar(toast.message, duration = SnackbarDuration.Indefinite) }
            timer = launch {
                delay(if (toast.kind == ToastKind.Error) 6000L else 3500L)
                snackbar.currentSnackbarData?.dismiss()
            }
        }
    }

    CompositionLocalProvider(LocalContainer provides container, LocalNavigator provides navigator) {
        Box(Modifier.fillMaxSize().background(MousaBackground)) {
            ThemeBackdropLayer()
            if (!signedIn) {
                Box(
                    Modifier
                        .fillMaxSize()
                        .windowInsetsPadding(WindowInsets.safeDrawing)
                        .imePadding(),
                ) { SignInScreen() }
            } else if (Dims.phone) {
                PhoneShell(navigator)
            } else {
                car()
            }
            MenuHost()
            GiftHost() // ---- song gifts ---- the composer, the reveal and the "sent you a song" banner
            SnackbarHost(
                snackbar,
                snackbar = { data ->
                    if (toastKind == ToastKind.Error) {
                        Snackbar(data, containerColor = MousaDanger, contentColor = Color.White)
                    } else {
                        Snackbar(data)
                    }
                },
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom + WindowInsetsSides.Horizontal))
                    .padding(bottom = if (Dims.phone) 140.dp else 148.dp),
            )
        }
    }
}

private data class TabSpec(val route: Route, val label: String, val icon: ImageVector)

/** TABS in mobile.ts. */
private val tabs = listOf(
    TabSpec(Route.Home, "Home", Icons.Filled.Home),
    TabSpec(Route.Discover, "Discover", Icons.Filled.Explore),
    TabSpec(Route.Search, "Search", Icons.Filled.Search),
    TabSpec(Route.Playlists, "Your Library", Icons.Filled.LibraryMusic),
)

/** The views that sit under Your Library and show a back arrow (SUB_VIEWS in mobile.ts). */
private fun isSubView(route: Route) = route is Route.Playlist || route == Route.Library ||
    route == Route.Import || route == Route.Downloads || route == Route.Theme || route == Route.Friends ||
    route == Route.Messages || route is Route.MessageThread

private fun greeting(): String {
    val hour = Calendar.getInstance().get(Calendar.HOUR_OF_DAY)
    return when {
        hour < 5 -> "Good night"
        hour < 12 -> "Good morning"
        hour < 18 -> "Good afternoon"
        else -> "Good evening"
    }
}

/** TITLES in mobile.ts (a playlist's own header says its name). */
private fun titleOf(route: Route): String = when (route) {
    Route.Home -> greeting()
    Route.Discover -> "Discover"
    Route.Search -> "Search"
    Route.Playlists -> "Your Library"
    Route.Library -> "All songs"
    Route.Import -> "Import"
    Route.Downloads -> "Downloads"
    Route.Theme -> "Theme"
    Route.Friends -> "Friends"
    Route.Messages -> "Messages" // ---- song gifts ----
    is Route.MessageThread -> route.name
    else -> ""
}

/**
 * The app on a phone: a top bar, the view, a mini player and tabs along the bottom. The
 * queue, Now Playing and the account page are full-screen layers over all of it.
 */
@Composable
private fun PhoneShell(navigator: Navigator) {
    val stack by navigator.stack.collectAsStateWithLifecycle()
    val base = stack.lastOrNull { !it.overlay } ?: Route.Home
    val overlay = stack.last().takeIf { it.overlay }
    val activeTab = Navigator.tabOf(base)
    val friends by FriendsData.overview.collectAsStateWithLifecycle()
    val gifts by GiftsData.overview.collectAsStateWithLifecycle() // ---- song gifts ----

    Box(Modifier.fillMaxSize()) {
        Column(
            Modifier
                .fillMaxSize()
                // draw clear of the status bar and the camera cutout; the keyboard pushes the
                // content up instead of covering the field being typed in
                .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
                .imePadding(),
        ) {
            TopBar(base, showBack = isSubView(base) && stack.size > 1, navigator)
            Box(Modifier.weight(1f)) { RouteHost(base) }
            MiniPlayer()
            NavigationBar(
                containerColor = MousaSurface,
                windowInsets = WindowInsets.navigationBars,
            ) {
                tabs.forEach { tab ->
                    NavigationBarItem(
                        selected = activeTab == tab.route,
                        onClick = { navigator.tab(tab.route) },
                        icon = {
                            // friend requests waiting and songs not opened yet: a count on Your Library (the
                            // Friends and Messages rows inside say the rest)
                            val requests = if (tab.route == Route.Playlists) friends?.incoming?.size ?: 0 else 0
                            val unopened = if (tab.route == Route.Playlists) gifts?.unopened ?: 0 else 0
                            val waiting = requests + unopened
                            if (waiting > 0) {
                                val said = listOfNotNull(
                                    "$requests friend request${if (requests == 1) "" else "s"}".takeIf { requests > 0 },
                                    "$unopened unopened song${if (unopened == 1) "" else "s"}".takeIf { unopened > 0 },
                                ).joinToString(", ")
                                BadgedBox(badge = {
                                    Badge(containerColor = MousaAccentBright) { Text(if (waiting > 9) "9+" else "$waiting") }
                                }) { Icon(tab.icon, contentDescription = said) }
                            } else {
                                Icon(tab.icon, contentDescription = null)
                            }
                        },
                        label = { Text(tab.label, style = MaterialTheme.typography.labelSmall, maxLines = 1) },
                        colors = NavigationBarItemDefaults.colors(
                            selectedIconColor = MousaAccentBright,
                            selectedTextColor = MousaText,
                            unselectedIconColor = MousaTextDim,
                            unselectedTextColor = MousaTextDim,
                            indicatorColor = MousaSurfaceHigh,
                        ),
                    )
                }
            }
        }
        if (overlay != null) {
            Box(
                Modifier
                    .fillMaxSize()
                    .background(MousaBackground)
                    .windowInsetsPadding(WindowInsets.safeDrawing)
                    .imePadding(),
            ) { RouteHost(overlay) }
        }
    }
}

@Composable
private fun TopBar(route: Route, showBack: Boolean, navigator: Navigator) {
    Row(
        Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (showBack) {
            IconButton(onClick = { navigator.back() }) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back to Your Library", tint = MousaText)
            }
        }
        Text(
            titleOf(route),
            style = MaterialTheme.typography.titleLarge,
            color = MousaText,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f).padding(start = if (showBack) 0.dp else 12.dp),
        )
        IconButton(onClick = { navigator.open(Route.Account) }) {
            Icon(Icons.Filled.AccountCircle, contentDescription = "Account", tint = MousaText)
        }
    }
}
