package dev.mousa.automotive.feature.friends

import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.Playlist
import dev.mousa.automotive.state.AppData
import dev.mousa.automotive.state.FriendsData
import dev.mousa.automotive.ui.ToastKind
import dev.mousa.automotive.ui.Toasts
import dev.mousa.automotive.ui.nav.Route
import kotlinx.coroutines.launch

// ---- friends & sharing ---- the actions behind the Friends page, Share dialog and Follow / Save a copy (friends.ts)

/** Fire-and-forget on the app scope; failures surface as toasts. */
class FriendsActions(private val container: AppContainer) {
    private val api get() = container.api

    private fun run(label: String, block: suspend () -> Unit) {
        container.appScope.launch {
            runCatching { block() }.onFailure { Toasts.show("$label failed: ${it.message}", ToastKind.Error) }
        }
    }

    private suspend fun reload() = FriendsData.refresh(container)

    fun add(userId: String, then: suspend () -> Unit = {}) = run("Friend request") {
        val result = api.requestFriend(userId)
        val name = result.person?.name ?: "them"
        Toasts.show(if (result.status == "accepted") "You and $name are friends" else "Request sent to $name", ToastKind.Ok)
        reload()
        then()
    }

    fun accept(requestId: Long, then: suspend () -> Unit = {}) = run("Accept") {
        api.acceptFriend(requestId)
        Toasts.show("Friend added", ToastKind.Ok)
        reload()
        then()
    }

    /** Decline an incoming request, or cancel one I sent. */
    fun decline(requestId: Long, then: suspend () -> Unit = {}) = run("Decline") {
        api.declineFriend(requestId)
        reload()
        then()
    }

    fun unfriend(userId: String, then: suspend () -> Unit = {}) = run("Unfriend") {
        api.unfriend(userId)
        reload()
        AppData.refreshPlaylists(container)
        then()
    }

    /** Sets who may see my playlist; returns the updated playlist to [done] (the dialog stays open on it). */
    fun setVisibility(id: Long, visibility: String, done: (Playlist) -> Unit) = run("Share") {
        val playlist = api.setVisibility(id, visibility)
        done(playlist)
        AppData.refreshPlaylists(container)
    }

    fun follow(id: Long, follow: Boolean, then: suspend () -> Unit = {}) = run("Follow") {
        api.followPlaylist(id, follow)
        AppData.refreshPlaylists(container)
        Toasts.show(if (follow) "Following — it is in your playlists now" else "Unfollowed", ToastKind.Ok)
        reload()
        then()
    }

    fun copy(id: Long) = run("Save a copy") {
        val copy = api.copyPlaylist(id)
        AppData.refreshPlaylists(container)
        Toasts.show("Saved “${copy.name}” to your playlists", ToastKind.Ok)
        container.navigator.open(Route.Playlist(copy.id))
    }
}
