package dev.mousa.automotive.gifts

import dev.mousa.automotive.data.Gift
import dev.mousa.automotive.data.GiftEvent
import dev.mousa.automotive.data.GiftsOverview
import dev.mousa.automotive.data.NewGift
import dev.mousa.automotive.data.PersonRef
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.feature.gifts.ClipBounds
import dev.mousa.automotive.feature.gifts.GiftThemes
import dev.mousa.automotive.feature.gifts.clipBounds
import dev.mousa.automotive.feature.gifts.clipLabel
import dev.mousa.automotive.feature.gifts.constrainRange
import dev.mousa.automotive.feature.gifts.conversations
import dev.mousa.automotive.feature.gifts.dayLabel
import dev.mousa.automotive.feature.gifts.previewLine
import dev.mousa.automotive.feature.gifts.rangeProblem
import dev.mousa.automotive.feature.gifts.toggleEmoji
import dev.mousa.automotive.feature.gifts.wireRange
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneOffset

/** Song gifts: the wire models (same Json as MousaApi) and the Messages / composer rules. */
class GiftLogicTest {
    private val json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        encodeDefaults = true
    }

    private val me = PersonRef("me", "Me")
    private val maria = PersonRef("u-maria", "Maria")
    private val nikos = PersonRef("u-nikos", "Nikos")
    private val alex = PersonRef("u-alex", "Alex")

    private fun gift(
        id: Long,
        other: PersonRef,
        incoming: Boolean,
        createdAt: Long,
        openedAt: Long? = null,
        reaction: String? = null,
        reactedAt: Long? = null,
        title: String = "Song $id",
    ) = Gift(
        id = id,
        direction = if (incoming) "in" else "out",
        from = if (incoming) other else me,
        to = if (incoming) me else other,
        track = Track(id = id, title = title, durationMs = 200_000),
        createdAt = createdAt,
        openedAt = openedAt,
        reaction = reaction,
        reactedAt = reactedAt,
    )

    @Test
    fun parsesOverviewAndEvent() {
        val text = """{"gifts":[{"id":4,"direction":"in","from":{"id":"a","name":"Ana","image":null},
            "to":{"id":"b","name":"Bo","image":null},"track":{"id":9,"title":"Hey","artist":"X","durationMs":75000,
            "filePath":"/x","downloaded":true,"readOnly":false,"missing":false,"coverPath":null},
            "theme":"friends","emojis":["🎉","🔥"],"note":"hi","startMs":5000,"endMs":null,"createdAt":10,
            "openedAt":null,"reaction":null,"reactedAt":null}],"unopened":1}"""
        val overview = json.decodeFromString<GiftsOverview>(text)
        val g = overview.gifts.single()
        assertEquals(1, overview.unopened)
        assertTrue(g.incoming)
        assertTrue(g.sealed)
        assertEquals("Ana", g.other.name)
        assertEquals(listOf("🎉", "🔥"), g.emojis)
        assertEquals(5000L, g.startMs)
        assertNull(g.endMs)
        val event = json.decodeFromString<GiftEvent>("""{"type":"reacted","giftId":4,"by":{"id":"b","name":"Bo","image":null}}""")
        assertEquals("reacted", event.type)
        assertEquals(4L, event.giftId)
    }

    @Test
    fun newGiftLeavesOpenRangeOut() {
        val body = json.encodeToString(NewGift.serializer(), NewGift("u1", 3, "love"))
        assertFalse(body.contains("startMs"))
        assertFalse(body.contains("endMs"))
        assertTrue(body.contains("\"trackId\":3"))
    }

    @Test
    fun conversationsOrderByLatestActivityThenQuietFriends() {
        val gifts = listOf(
            gift(1, maria, incoming = false, createdAt = 100, openedAt = 500),
            gift(2, nikos, incoming = true, createdAt = 300),
            gift(3, maria, incoming = true, createdAt = 50),
        )
        val list = conversations(gifts, friends = listOf(alex, maria))
        assertEquals(listOf("u-maria", "u-nikos", "u-alex"), list.map { it.person.id })
        // Maria's newest activity is my song being opened at 500; Nikos is not (any more) a friend
        assertEquals(500L, list[0].lastActivity)
        assertFalse(list[1].friend)
        assertEquals(1, list[1].unopened)
        assertTrue(list[2].gifts.isEmpty())
        assertEquals(listOf(1L, 3L), list[0].gifts.map { it.id })
    }

    @Test
    fun previewNeverSpoilsASealedSong() {
        val sealed = gift(1, maria, incoming = true, createdAt = 10, title = "Secret")
        val opened = gift(2, maria, incoming = false, createdAt = 20, openedAt = 30, reaction = "❤️", reactedAt = 31)
        val conversation = conversations(listOf(sealed, opened), listOf(maria)).single()
        val line = previewLine(conversation)
        assertEquals("💌 Sent you a song", line)
        assertFalse(line.contains("Secret"))
        assertEquals("Reacted ❤️ to “Song 2”", previewLine(opened))
        assertEquals("You sent “Song 3”", previewLine(gift(3, maria, incoming = false, createdAt = 1)))
        assertEquals("Opened “Song 4”", previewLine(gift(4, maria, incoming = false, createdAt = 1, openedAt = 2)))
        assertEquals("You reacted 🔥 to “Song 5”", previewLine(gift(5, maria, incoming = true, createdAt = 1, openedAt = 2, reaction = "🔥", reactedAt = 3)))
        val two = conversations(listOf(sealed, gift(6, maria, incoming = true, createdAt = 40)), listOf(maria)).single()
        assertEquals("💌 Sent you 2 songs", previewLine(two))
    }

    @Test
    fun emojiPickerKeepsAtMostThree() {
        var picked = emptyList<String>()
        listOf("❤️", "🔥", "🎶", "😂").forEach { picked = toggleEmoji(picked, it) }
        assertEquals(listOf("❤️", "🔥", "🎶"), picked)
        assertEquals(listOf("❤️", "🎶"), toggleEmoji(picked, "🔥"))
        assertEquals(GiftThemes.MAX_EMOJIS, 3)
    }

    @Test
    fun rangeStaysInsideTheSongAndAtLeastFiveSeconds() {
        val duration = 75_000L
        // the start dragged onto the end pushes back from it
        assertEquals(ClipBounds(70_000, 75_000), constrainRange(74_000, 75_000, duration, movedEnd = false))
        // the end dragged onto the start pushes the start back
        assertEquals(ClipBounds(0, 5_000), constrainRange(2_000, 3_000, duration, movedEnd = true))
        assertEquals(ClipBounds(10_000, 40_000), constrainRange(10_000, 40_000, duration, movedEnd = true))
        // shorter than the minimum: the whole song
        assertEquals(ClipBounds(0, 4_000), constrainRange(1_000, 2_000, 4_000, movedEnd = true))
    }

    @Test
    fun wireRangeLeavesTheSongsEdgesOpen() {
        assertEquals(null to null, wireRange(ClipBounds(0, 75_000), 75_000))
        assertEquals(10_000L to null, wireRange(ClipBounds(10_000, 75_000), 75_000))
        assertEquals(null to 30_000L, wireRange(ClipBounds(0, 30_000), 75_000))
    }

    @Test
    fun rangeProblemMirrorsTheServer() {
        assertNull(rangeProblem(null, null, 0))
        assertNull(rangeProblem(10_000, 15_000, 75_000))
        assertNotNull(rangeProblem(10_000, 14_999, 75_000))
        assertNotNull(rangeProblem(null, 4_000, 75_000))
        assertNotNull(rangeProblem(75_000, null, 75_000))
        assertNotNull(rangeProblem(-1, null, 75_000))
        // an unknown duration does not block a start
        assertNull(rangeProblem(90_000, null, 0))
    }

    @Test
    fun clipLabelsAndBounds() {
        assertNull(clipLabel(null, null, 200_000))
        assertNull(clipLabel(0, 200_000, 200_000))
        assertEquals("0:45 – 1:20", clipLabel(45_000, 80_000, 200_000))
        assertEquals("0:45 – 3:20", clipLabel(45_000, null, 200_000))
        assertEquals(ClipBounds(45_000, 200_000), clipBounds(45_000, null, 200_000))
        assertEquals(35_000L, clipBounds(45_000, 80_000, 200_000).lengthMs)
    }

    @Test
    fun dayLabels() {
        val day = 86_400_000L
        val now = 20_000 * day + 12 * 3_600_000L
        assertEquals("Today", dayLabel(now - 3_600_000L, now, ZoneOffset.UTC))
        assertEquals("Yesterday", dayLabel(now - day, now, ZoneOffset.UTC))
        assertTrue(dayLabel(now - 3 * day, now, ZoneOffset.UTC).isNotBlank())
    }
}
