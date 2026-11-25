package dev.mousa.automotive.feature.friends

import dev.mousa.automotive.data.Playlist

// ---- friends & sharing ---- rules shared by every place that edits or lists playlists

/** Whether this playlist may be edited (renamed, reordered, added to, removed from, shared). */
val Playlist.editable: Boolean get() = !readOnly

/** The playlists a song may be added to: my own, never followed or shared ones. */
fun List<Playlist>.editablePlaylists(): List<Playlist> = filter { it.editable }

/** The playlist's "by <owner>" line, or null on my own playlists. */
fun Playlist.byOwner(): String? = owner?.let { "by ${it.name}" }

/** A visibility choice in the Share dialog. */
enum class Visibility(val wire: String, val title: String, val sub: String) {
    Private("private", "Private", "Only you"),
    Friends("friends", "Friends", "Your friends can open, follow and copy it"),
    Network("network", "Everyone on this server", "Anyone with an account here"),
}

/** The short label of a visibility ("Everyone" for network), null when private. */
fun visibilityHint(visibility: String): String? = when (visibility) {
    "network" -> "Everyone"
    "friends" -> "Friends"
    else -> null
}
