package dev.mousa.automotive

import dev.mousa.automotive.data.ApiSettings
import dev.mousa.automotive.data.LiveEvent
import dev.mousa.automotive.data.MousaApi
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class TestSettings(override val serverUrl: String) : ApiSettings {
    override val token: String = "mousa_test"
    override val deviceId: String = "car-0123456789abcdef"
    override val deviceName: String = "Test car"
}

/**
 * The event stream carries `hello`, `state`, `clock`, `devices` and `ping` frames. Every one
 * of them decodes as a PlayerState (all fields have defaults), and the car used to take each
 * as one: a ping every 15s was "nothing playing" and stopped the music. Only `state` frames
 * may become states.
 */
class LiveEventsTest {
    private lateinit var server: MockWebServer

    @Before fun start() {
        server = MockWebServer()
        server.start()
    }

    @After fun stop() = server.shutdown()

    @Test fun readsEveryFrameByItsEventName() = runBlocking {
        val stream = """
            |event: hello
            |data: {"build":"abc"}
            |
            |event: state
            |data: {"track":{"id":1,"title":"One"},"isPlaying":true,"queue":[{"index":0,"track":{"id":1,"title":"One"}}],"queueIndex":0,"updatedAt":5,"activeDevice":{"id":"car-0123456789abcdef","name":"Test car"}}
            |
            |event: ping
            |data: {"t":1}
            |
            |event: clock
            |data: {"updatedAt":5,"trackId":1,"queueIndex":0,"isPlaying":true,"positionMs":5000,"positionUpdatedAt":123,"durationMs":200000}
            |
            |event: ping
            |data: {"t":2}
            |
            |event: devices
            |data: [{"id":"car-0123456789abcdef","name":"Test car"},{"id":"phone-abcdefgh","name":"iPhone"}]
            |
            |
        """.trimMargin()
        server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setBody(stream))

        val api = MousaApi(TestSettings(server.url("/").toString()))
        val events = withTimeout(10_000) { api.playerEvents().take(4).toList() }

        assertEquals(LiveEvent.Connected, events[0])
        val state = (events[1] as LiveEvent.State).state
        assertEquals(1L, state.track?.id)
        assertTrue(state.isPlaying)
        assertEquals("car-0123456789abcdef", state.activeDevice?.id)
        val clock = (events[2] as LiveEvent.Clock).frame
        assertEquals(5000L, clock.positionMs)
        assertEquals(1L, clock.trackId)
        val devices = (events[3] as LiveEvent.Devices).devices
        assertEquals(listOf("Test car", "iPhone"), devices.map { it.name })

        // the car names itself on the stream and sends its token
        val request = server.takeRequest()
        assertTrue(request.path!!.startsWith("/api/player/events?device=car-0123456789abcdef&deviceName=Test+car"))
        assertEquals("Bearer mousa_test", request.getHeader("Authorization"))
        assertEquals("car-0123456789abcdef", request.getHeader("X-Mousa-Device"))
        assertEquals("Test%20car", request.getHeader("X-Mousa-Device-Name"))
    }

    @Test fun aRefusedTokenIsReported() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":{"code":"invalid_token","message":"nope"}}"""))
        val api = MousaApi(TestSettings(server.url("/").toString()))
        val first = withTimeout(10_000) { api.playerEvents().take(1).toList() }.single()
        val error = (first as LiveEvent.Disconnected).error as dev.mousa.automotive.data.ApiException
        assertEquals(401, error.status)
    }
}
