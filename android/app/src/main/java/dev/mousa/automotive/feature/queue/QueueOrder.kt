package dev.mousa.automotive.feature.queue

import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.data.QueueItem
import dev.mousa.automotive.data.Playlist

/** The queue in the order it will PLAY (web ui.ts queueInPlayOrder). */
data class QueueView(
    val current: QueueItem?,
    val upcoming: List<QueueItem>,
    /** How many of [upcoming], from the top, the user queued ("Next in queue"). */
    val queued: Int,
    val played: List<QueueItem>,
    /** False when the server sent no play order under shuffle: this is the list order. */
    val exact: Boolean,
)

/** play-order.ts playOrderOf: null when the order is unknown (shuffle, no order sent). */
private fun playOrderOf(state: PlayerState): List<Int>? {
    if (state.playOrder.isNotEmpty()) return state.playOrder
    if (state.shuffle) return null
    return state.queue.map { it.index }
}

private fun playOrderIndexOf(state: PlayerState, order: List<Int>): Int {
    if (state.playOrderIndex >= 0 && order.getOrNull(state.playOrderIndex) == state.queueIndex) return state.playOrderIndex
    return order.indexOf(state.queueIndex)
}

fun queueInPlayOrder(player: PlayerState?): QueueView {
    if (player == null || player.queue.isEmpty()) return QueueView(null, emptyList(), 0, emptyList(), true)
    val byIndex = player.queue.associateBy { it.index }
    val known = playOrderOf(player)
    val order = known ?: player.queue.map { it.index }
    fun pick(indices: List<Int>) = indices.mapNotNull { byIndex[it] }
    if (player.track == null) {
        // stopped at the end with the queue kept: play starts again from queueIndex
        var from = order.indexOf(player.queueIndex)
        if (from < 0) from = 0
        return QueueView(null, pick(order.drop(from)), 0, pick(order.take(from)), known != null)
    }
    val at = playOrderIndexOf(player, order)
    if (at < 0) return QueueView(byIndex[player.queueIndex], pick(order), 0, emptyList(), known != null)
    val upcoming = pick(order.drop(at + 1))
    val queuedSet = player.queued.toSet()
    var queued = 0
    while (queued < upcoming.size && upcoming[queued].index in queuedSet) queued++
    return QueueView(byIndex[order[at]], upcoming, queued, pick(order.take(at)), known != null)
}

/** Where the music is from: a playlist's name, the library, an artist. */
fun contextLabel(playlists: List<Playlist>, context: String?): String {
    if (context.isNullOrEmpty()) return ""
    if (context == "library") return "Your library"
    if (context.startsWith("artist:")) return context.removePrefix("artist:")
    if (context.startsWith("playlist:")) {
        val id = context.removePrefix("playlist:").toLongOrNull() ?: return ""
        return playlists.firstOrNull { it.id == id }?.name ?: ""
    }
    return ""
}

fun songCount(n: Int): String = "%,d song%s".format(n, if (n == 1) "" else "s")

fun clock(ms: Long): String {
    if (ms <= 0) return "0:00"
    val total = (ms + 500) / 1000
    val h = total / 3600
    val m = (total % 3600) / 60
    val s = total % 60
    return if (h > 0) "%d:%02d:%02d".format(h, m, s) else "%d:%02d".format(m, s)
}
