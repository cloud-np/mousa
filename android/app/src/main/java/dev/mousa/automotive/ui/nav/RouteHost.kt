package dev.mousa.automotive.ui.nav

import androidx.compose.runtime.Composable
import dev.mousa.automotive.feature.account.AccountScreen
import dev.mousa.automotive.feature.account.SignInScreen
import dev.mousa.automotive.feature.discover.DiscoverScreen
import dev.mousa.automotive.feature.downloads.DownloadsScreen
import dev.mousa.automotive.feature.friends.FriendsScreen
import dev.mousa.automotive.feature.home.HomeScreen
import dev.mousa.automotive.feature.imports.ImportScreen
import dev.mousa.automotive.feature.library.LibraryScreen
import dev.mousa.automotive.feature.messages.MessageThreadScreen
import dev.mousa.automotive.feature.messages.MessagesScreen
import dev.mousa.automotive.feature.nowplaying.NowPlayingScreen
import dev.mousa.automotive.feature.playlists.PlaylistScreen
import dev.mousa.automotive.feature.playlists.PlaylistsScreen
import dev.mousa.automotive.feature.queue.QueueScreen
import dev.mousa.automotive.feature.search.SearchScreen
import dev.mousa.automotive.feature.theme.ThemeScreen

/** The screen for a route. */
@Composable
fun RouteHost(route: Route) {
    when (route) {
        Route.Home -> HomeScreen()
        Route.Discover -> DiscoverScreen()
        Route.Search -> SearchScreen()
        Route.Library -> LibraryScreen()
        Route.Playlists -> PlaylistsScreen()
        is Route.Playlist -> PlaylistScreen(route.id)
        Route.Import -> ImportScreen()
        Route.Downloads -> DownloadsScreen()
        Route.Theme -> ThemeScreen()
        Route.Friends -> FriendsScreen() // ---- friends & sharing ----
        Route.Messages -> MessagesScreen() // ---- song gifts ----
        is Route.MessageThread -> MessageThreadScreen(route.userId, route.name)
        Route.Queue -> QueueScreen()
        Route.NowPlaying -> NowPlayingScreen()
        Route.Account -> AccountScreen()
        Route.SignIn -> SignInScreen()
    }
}
