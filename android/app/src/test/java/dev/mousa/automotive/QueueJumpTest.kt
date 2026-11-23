package dev.mousa.automotive

import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.data.QueueItem
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.feature.queue.QueueJumpException
import dev.mousa.automotive.feature.queue.QueueJumpRefusal
import dev.mousa.automotive.feature.queue.planQueueJump
import dev.mousa.automotive.feature.queue.queueInPlayOrder
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Picking a song in the car's queue (the Up next tab, or the now-playing queue) jumps to it
 * the way the app's queue screen and the web app do.
 */
class QueueJumpTest {
    private fun track(id: Long, missing: Boolean = false) = Track(id = id, title = "t$id", missing = missing)

    /** Queue entries 0..4 (tracks 10..14), shuffled into play order 0,3,1,2,4; entry 3 queued by the user. */
    private val shuffled = PlayerState(
        track = track(10),
        isPlaying = true,
        shuffle = true,
        queue = (0..4).map { QueueItem(it, track(10L + it)) },
        queueIndex = 0,
        playOrder = listOf(0, 3, 1, 2, 4),
        playOrderIndex = 0,
        queued = listOf(3),
        context = "playlist:7",
    )

    @Test fun theQueueIsShownInPlayOrder() {
        val view = queueInPlayOrder(shuffled)
        assertEquals(10L, view.current?.track?.id)
        assertEquals(listOf(13L, 11L, 12L, 14L), view.upcoming.map { it.track.id })
        assertEquals(1, view.queued)
    }

    @Test fun jumpingRebuildsTheQueueFromThePickedSongKeepingQueuedSongsNext() {
        val plan = planQueueJump(shuffled, 2).getOrThrow() // entry 2 = track 12
        assertEquals(listOf(12L, 13L, 14L), plan.trackIds)
        assertEquals(1, plan.queued)
        assertEquals("playlist:7", plan.context)
    }

    @Test fun jumpingToAQueuedSongSkipsOnlyTheOnesQueuedAboveIt() {
        val state = shuffled.copy(queued = listOf(3, 1), playOrder = listOf(0, 3, 1, 2, 4))
        val plan = planQueueJump(state, 1).getOrThrow() // the second queued song
        assertEquals(listOf(11L, 12L, 14L), plan.trackIds)
        assertEquals(0, plan.queued)
    }

    @Test fun aMissingFileOrAGoneEntryIsRefused() {
        val withMissing = shuffled.copy(queue = shuffled.queue.map { if (it.index == 2) it.copy(track = track(12, missing = true)) else it })
        assertEquals(QueueJumpRefusal.Missing, (planQueueJump(withMissing, 2).exceptionOrNull() as QueueJumpException).refusal)
        assertEquals(QueueJumpRefusal.NotInQueue, (planQueueJump(shuffled, 42).exceptionOrNull() as QueueJumpException).refusal)
    }
}
