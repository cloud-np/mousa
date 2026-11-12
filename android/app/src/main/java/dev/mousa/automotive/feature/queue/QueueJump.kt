package dev.mousa.automotive.feature.queue

import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.feature.home.MISSING_MESSAGE
import dev.mousa.automotive.ui.Toasts

/**
 * Jump to a queue entry, as the web does: rebuild the queue from there, the user's queued songs
 * staying next. [index] is QueueItem.index. Shared by the queue screen and the entry's menu.
 */
fun jumpInQueue(container: AppContainer, index: Int) {
    val state = container.playerSync.state.value ?: return
    val view = queueInPlayOrder(state)
    val ordered = view.played + listOfNotNull(view.current) + view.upcoming
    val at = ordered.indexOfFirst { it.index == index }
    val target = ordered.getOrNull(at) ?: return
    if (target.track.missing) {
        Toasts.show(MISSING_MESSAGE)
        return
    }
    val queuedMine = view.upcoming.take(view.queued)
    val picked = queuedMine.indexOf(target)
    val stillQueued = (if (picked >= 0) queuedMine.drop(picked + 1) else queuedMine).filter { !it.track.missing }
    val after = ordered.drop(at + 1).filter { !it.track.missing && it !in queuedMine }
    val ids = (listOf(target) + stillQueued + after).map { it.track.id }
    container.playerSync.command("Jump") { playQueue(ids, state.context, startIndex = 0, keepOrder = true, queued = stillQueued.size) }
}
