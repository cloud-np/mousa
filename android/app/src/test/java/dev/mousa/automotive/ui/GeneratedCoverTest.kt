package dev.mousa.automotive.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The generated cover must look the same here as on the web. Expected values come from running
 * web/src/cover-gen.ts (hashTitle / generatedCover) under bun.
 */
class GeneratedCoverTest {
    private fun check(title: String, hash: Long, hue: Int, hue2: Int, sat: Int, angle: Int, text: String) {
        val clean = title.replace(Regex("\\s+"), " ").trim()
        assertEquals("hash of \"$title\"", hash, hashTitle(clean.lowercase()))
        val spec = generatedCoverSpec(title)
        assertEquals("hue of \"$title\"", hue, spec.hue)
        assertEquals("hue2 of \"$title\"", hue2, spec.hue2)
        assertEquals("saturation of \"$title\"", sat, spec.saturation)
        assertEquals("angle of \"$title\"", angle, spec.angle)
        assertEquals("text of \"$title\"", text, spec.text)
    }

    @Test
    fun matchesTheWebForPlainTitles() {
        check("Road Trip", 1153281646L, 46, 139, 73, 151, "Road Trip")
        check("Today's Top Hits", 3800824471L, 271, 16, 72, 124, "Today's Top Hits")
    }

    @Test
    fun caseAndWhitespaceDoNotChangeTheLook() {
        // the text keeps its case but is tidied; the colours come from the lower-cased title
        check("  road   trip ", 1153281646L, 46, 139, 73, 151, "road trip")
    }

    @Test
    fun matchesTheWebForNonAsciiTitles() {
        check("Chill Vibes 🎧", 656648721L, 81, 178, 64, 152, "Chill Vibes 🎧")
        check("Música para el café ☕", 1471521661L, 61, 116, 61, 151, "Música para el café ☕")
    }

    @Test
    fun emptyTitleIsTheBareOffsetBasis() {
        check("", 2166136261L, 61, 115, 61, 178, "")
    }

    @Test
    fun longTitlesAreCutWithAnEllipsis() {
        check(
            "A very long playlist title that goes well beyond the forty-four character limit for sure",
            3911322018L, 138, 248, 56, 173, "A very long playlist title that goes well b…",
        )
    }

    @Test
    fun uploadedCoversAreOurOwnCoverPath() {
        assertTrue(isUploadedCover("/api/playlists/12/cover?v=3"))
        assertTrue(isUploadedCover("/api/playlists/12/cover"))
        assertFalse(isUploadedCover("https://i.scdn.co/image/abc"))
        assertFalse(isUploadedCover("/api/tracks/12/cover"))
        assertFalse(isUploadedCover(null))
    }
}
