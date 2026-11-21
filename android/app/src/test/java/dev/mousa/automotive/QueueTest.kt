package dev.mousa.automotive

import dev.mousa.automotive.data.MousaApi
import dev.mousa.automotive.data.PlayerState
import dev.mousa.automotive.data.QueueItem
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.playback.PlayerRepository
import dev.mousa.automotive.ui.sections
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class QueueTest {
    private fun track(id: Long) = Track(id = id, title = "t$id")

    /** Queue entries 0..4 (tracks 10..14), shuffled into play order 0,3,1,2,4; entry 3 queued. */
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
        sessionId = "s1",
        updatedAt = 9,
    )

    @Test fun playOrderFollowsShuffle() {
        assertEquals(listOf(10L, 13L, 11L, 12L, 14L), shuffled.inPlayOrder().map { it.track.id })
        assertEquals(0, shuffled.currentPlayPosition())
    }

    @Test fun sectionsSplitQueuedFromUpNext() {
        val sections = shuffled.sections()
        assertEquals(10L, sections.current?.track?.id)
        assertEquals(listOf(13L), sections.queued.map { it.track.id })
        assertEquals(listOf(11L, 12L, 14L), sections.upNext.map { it.track.id })
    }

    @Test fun oldServerWithoutPlayOrderUsesQueueOrder() {
        val state = shuffled.copy(playOrder = emptyList())
        assertEquals(listOf(10L, 11L, 12L, 13L, 14L), state.inPlayOrder().map { it.track.id })
    }

    @Test fun livePositionStopsAtTheEnd() {
        val state = PlayerState(track = track(1), isPlaying = true, positionMs = 1_000, positionUpdatedAt = 0, durationMs = 5_000)
        assertEquals(5_000L, state.livePosition(now = 60_000))
    }

    /**
     * Picking a song in the queue rebuilds the queue from it in play order, as the web app does:
     * the queued song stays next, the skipped one is not replayed.
     */
    @Test fun jumpRebuildsTheQueueFromThePickedSong() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            server.enqueue(MockResponse().setBody("{}")) // the play answer (content not needed)
            val api = MousaApi(TestSettings(server.url("/").toString()))
            val repository = PlayerRepository(api, CoroutineScope(SupervisorJob() + Dispatchers.IO))
            repository.accept(shuffled)

            repository.jumpTo(2) // entry 2 = track 12, third after the current song

            val request = server.takeRequest()
            assertEquals("PUT", request.method)
            assertEquals("/api/player/play", request.path)
            assertEquals(
                """{"trackIds":[12,13,14],"context":"playlist:7","startIndex":0,"keepOrder":true,"queued":1}""",
                request.body.readUtf8(),
            )
        } finally {
            server.shutdown()
        }
    }

    /** A play pressed in the car while the phone plays moves playback to the car first. */
    @Test fun playingFromTheCarClaimsPlayback() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            server.enqueue(MockResponse().setBody("""{"updatedAt":10,"activeDevice":{"id":"car-0123456789abcdef","name":"Test car"}}"""))
            server.enqueue(MockResponse().setBody("""{"updatedAt":11,"activeDevice":{"id":"car-0123456789abcdef","name":"Test car"}}"""))
            val api = MousaApi(TestSettings(server.url("/").toString()))
            val repository = PlayerRepository(api, CoroutineScope(SupervisorJob() + Dispatchers.IO))
            repository.accept(shuffled.copy(activeDevice = dev.mousa.automotive.data.DeviceInfo("phone-abcdefgh", "iPhone")))

            repository.playList(listOf(track(20), track(21)), "library", 1)

            val transfer = server.takeRequest()
            assertEquals("/api/player/transfer", transfer.path)
            val play = server.takeRequest()
            assertEquals("/api/player/play", play.path)
            assertEquals("""{"trackIds":[20,21],"context":"library","startIndex":1}""", play.body.readUtf8())
            assertEquals("car-0123456789abcdef", repository.state.value?.activeDevice?.id)
        } finally {
            server.shutdown()
        }
    }

    @Test fun anOlderStateNeverReplacesANewerOne() {
        val api = MousaApi(TestSettings("http://localhost:1"))
        val repository = PlayerRepository(api, CoroutineScope(SupervisorJob() + Dispatchers.IO))
        repository.accept(shuffled)
        repository.accept(shuffled.copy(updatedAt = 3, track = null))
        assertEquals(10L, repository.state.value?.track?.id)
        repository.accept(shuffled.copy(updatedAt = 12, track = null))
        assertNull(repository.state.value?.track)
    }
}
