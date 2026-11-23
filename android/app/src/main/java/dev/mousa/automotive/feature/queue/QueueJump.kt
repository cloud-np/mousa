package dev.mousa.automotive.feature.queue

import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.feature.home.MISSING_MESSAGE
import dev.mousa.automotive.playback.PlayerHolder
import dev.mousa.automotive.ui.Toasts

/** The `play` that jumps to a queue entry: [trackIds] from the entry on, [queued] of them the user's. */
data class QueueJumpPlan(val trackIds: List<Long>, val context: String?, val queued: Int)

/** Why a jump cannot happen. */
enum class QueueJumpRefusal { NotInQueue, Missing }

/**
 * How to jump to the queue entry [index] (QueueItem.index), as the web does: the queue is
 * rebuilt from there in play order, so the songs skipped are not played again, and the user's
 * queued songs stay next (those queued above a picked queued song are skipped). Shared by the
 * queue screen, the entry's menu, and the car (the queue tab and the now-playing queue).
 */
fun planQueueJump(state: PlayerState, index: Int): Result<QueueJumpPlan> {
    val view = queueInPlayOrder(state)
    val ordered = view.played + listOfNotNull(view.current) + view.upcoming
    val at = ordered.indexOfFirst { it.index == index }
    val target = ordered.getOrNull(at) ?: return Result.failure(QueueJumpException(QueueJumpRefusal.NotInQueue))
    if (target.track.missing) return Result.failure(QueueJumpException(QueueJumpRefusal.Missing))
    val queuedMine = view.upcoming.take(view.queued)
    val picked = queuedMine.indexOf(target)
    val stillQueued = (if (picked >= 0) queuedMine.drop(picked + 1) else queuedMine).filter { !it.track.missing }
    val after = ordered.drop(at + 1).filter { !it.track.missing && it !in queuedMine }
    val ids = (listOf(target) + stillQueued + after).map { it.track.id }
    return Result.success(QueueJumpPlan(ids, state.context, stillQueued.size))
}

class QueueJumpException(val refusal: QueueJumpRefusal) : Exception(
    when (refusal) {
        QueueJumpRefusal.Missing -> MISSING_MESSAGE
        QueueJumpRefusal.NotInQueue -> "That song is no longer in the queue"
    },
)

/**
 * Jump to a queue entry, as the web does: rebuild the queue from there, the user's queued songs
 * staying next. [index] is QueueItem.index. Shared by the queue screen and the entry's menu.
 */
fun jumpInQueue(container: AppContainer, index: Int) {
    val state = container.playerSync.state.value ?: return
    val plan = planQueueJump(state, index).getOrElse { error ->
        if ((error as? QueueJumpException)?.refusal == QueueJumpRefusal.Missing) Toasts.show(MISSING_MESSAGE)
        return
    }
    // offline: only move to it, rebuilding the queue needs the server (web main.ts jump)
    container.playerSync.command("Jump", offline = { PlayerHolder.localJump(index) }) {
        playQueue(plan.trackIds, plan.context, startIndex = 0, keepOrder = true, queued = plan.queued)
    }
}
