package dev.mousa.automotive.feature.gifts

// ---- song gifts ---- the three looks a gift can open with (web/src/gift-themes.ts)

/** How a theme's opening animation moves its emoji. */
enum class GiftMotion {
    /** love: hearts and the emoji float up softly while the blur melts away */
    Rise,

    /** friends: a confetti burst of the emoji from the centre, the card flips */
    Burst,

    /** family: a warm sunrise glow, the emoji drift in a slow orbit */
    Orbit,
}

/**
 * One theme: its card and bubble colours (ARGB, a gradient [from] → [to] plus an [accent]),
 * its glyph, and the emoji the picker offers. Pure data: the composer, the reveal and the
 * Messages thread all read it, and the tests too.
 */
data class GiftThemeInfo(
    val id: String,
    /** "With love", "For a friend", "For family" */
    val label: String,
    /** One line under the label in the composer. */
    val tagline: String,
    /** The theme's own glyph (on its card and on a sealed gift). */
    val glyph: String,
    /** The particles when the sender picked no emoji. */
    val defaultEmojis: List<String>,
    /** The curated set the emoji picker offers. */
    val suggestions: List<String>,
    val from: Long,
    val to: Long,
    val accent: Long,
    val motion: GiftMotion,
)

object GiftThemes {
    val love = GiftThemeInfo(
        id = "love",
        label = "With love",
        tagline = "For your person",
        glyph = "💌",
        defaultEmojis = listOf("❤️"),
        suggestions = listOf("❤️", "💖", "💕", "💘", "💞", "🥰", "😘", "🫶", "🌹", "💐", "🦋", "🌙", "✨", "💋", "🍓", "🕊️"),
        from = 0xFFFF5F8F,
        to = 0xFFA1236B,
        accent = 0xFFFF8FB1,
        motion = GiftMotion.Rise,
    )
    val friends = GiftThemeInfo(
        id = "friends",
        label = "For a friend",
        tagline = "Made me think of you",
        glyph = "🎉",
        defaultEmojis = listOf("🎉"),
        suggestions = listOf("🎉", "🥳", "🔥", "🙌", "😎", "🤘", "🕺", "💃", "🎸", "🎧", "⚡", "🌈", "🚀", "🍕", "🍻", "👯", "🤪", "💥"),
        from = 0xFFFFB347,
        to = 0xFF6A3DF0,
        accent = 0xFFFFD166,
        motion = GiftMotion.Burst,
    )
    val family = GiftThemeInfo(
        id = "family",
        label = "For family",
        tagline = "Something warm",
        glyph = "🏡",
        defaultEmojis = listOf("🌻"),
        suggestions = listOf("🌻", "🏡", "🌞", "🤗", "🫂", "🧡", "🌼", "🌷", "🌳", "🍂", "☕", "🍰", "🥧", "🕯️", "🐣", "🧸"),
        from = 0xFFF6C177,
        to = 0xFFC0582F,
        accent = 0xFFFFE0A3,
        motion = GiftMotion.Orbit,
    )

    /** Picker order. */
    val order = listOf(love, friends, family)

    /** The theme of a wire id; an unknown one (a newer server) looks like love. */
    fun of(id: String): GiftThemeInfo = order.firstOrNull { it.id == id } ?: love

    /** The reactions a recipient can send back, in picker order. */
    val reactions = listOf("❤️", "🥹", "😍", "🔥", "😭", "🎶", "🤗", "😂")

    /** At most this many emoji per gift (the server enforces the same). */
    const val MAX_EMOJIS = 3

    /** A clip is at least this long (the server enforces the same). */
    const val MIN_CLIP_MS = 5000L

    /** The note's limit (the server enforces the same). */
    const val MAX_NOTE = 280

    /** What flies in the opening animation: the sender's emoji, or the theme's own. */
    fun particles(theme: GiftThemeInfo, emojis: List<String>): List<String> = emojis.ifEmpty { theme.defaultEmojis }
}
