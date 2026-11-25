package dev.mousa.automotive.ui.nav

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/**
 * The route stack (what the web app keeps in its view state and history). The bottom entry
 * is the tab's root; a route opened from it goes on top and back pops it.
 */
class Navigator {
    private val _stack = MutableStateFlow<List<Route>>(listOf(Route.Home))
    val stack: StateFlow<List<Route>> = _stack.asStateFlow()

    val current: Route get() = _stack.value.last()

    /** The view the shell draws under any overlays. */
    val base: Route get() = _stack.value.lastOrNull { !it.overlay } ?: Route.Home

    /** Push a route (no-op when it is already on top). */
    fun open(route: Route) {
        _stack.update { if (it.last() == route) it else it + route }
    }

    /**
     * Pop one route. At the root of a tab other than Home it goes to Home. False at Home's
     * root: the caller decides (stay while music plays, otherwise leave).
     */
    fun back(): Boolean {
        val stack = _stack.value
        if (stack.size > 1) {
            _stack.value = stack.dropLast(1)
            return true
        }
        if (stack[0] != Route.Home) {
            _stack.value = listOf(Route.Home)
            return true
        }
        return false
    }

    /** Switch to a tab: the stack becomes just that root. */
    fun tab(route: Route) {
        _stack.value = listOf(route)
    }

    /** Swap the top route for another. */
    fun replace(route: Route) {
        _stack.update { it.dropLast(1) + route }
    }

    companion object {
        /** The phone tab a route belongs to (LIBRARY_VIEWS in mobile.ts go under Your Library). */
        fun tabOf(route: Route): Route = when (route) {
            Route.Home, Route.Discover, Route.Search -> route
            is Route.Playlist, Route.Library, Route.Playlists, Route.Import, Route.Downloads, Route.Theme, Route.Friends,
            Route.Messages, is Route.MessageThread -> Route.Playlists
            Route.Queue, Route.NowPlaying, Route.Account, Route.SignIn -> Route.Home
        }
    }
}
