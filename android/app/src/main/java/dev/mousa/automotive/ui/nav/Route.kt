package dev.mousa.automotive.ui.nav

/**
 * Where the app is: the web views (store.ts ViewName) plus the phone's overlays (the queue
 * drawer, Now Playing, the account dialog, sign-in). The shell draws an overlay full screen
 * over the view beneath it.
 */
sealed interface Route {
    /** Drawn full screen over the shell (no top bar, no tab bar). */
    val overlay: Boolean get() = false

    data object Home : Route
    data object Discover : Route
    data object Search : Route
    data object Library : Route
    data object Playlists : Route
    data object Import : Route
    data object Downloads : Route
    data object Theme : Route
    data object Friends : Route // ---- friends & sharing ----

    // ---- song gifts ---- the Messages list, and one person's thread ([name] titles it)
    data object Messages : Route
    data class MessageThread(val userId: String, val name: String) : Route
    data class Playlist(val id: Long) : Route

    data object Queue : Route { override val overlay get() = true }
    data object NowPlaying : Route { override val overlay get() = true }
    data object Account : Route { override val overlay get() = true }
    data object SignIn : Route { override val overlay get() = true }
}
