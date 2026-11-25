package dev.mousa.automotive.data

import kotlinx.serialization.Serializable

// ---- song gifts ---- wire models of server/src/types.ts (Gift, GiftsOverview, NewGift, GiftEvent)

/** A song one person sent another, as either side sees it. */
@Serializable
data class Gift(
    val id: Long,
    /** Relative to me: "in" = sent to me, "out" = I sent it. */
    val direction: String = "in",
    val from: PersonRef,
    val to: PersonRef,
    val track: Track,
    /** "love", "friends" or "family". */
    val theme: String = "love",
    /** 0–3 emoji the sender picked: the particles of the opening animation. */
    val emojis: List<String> = emptyList(),
    /** The sender's short message ("" for none, at most 280 characters). */
    val note: String = "",
    /** The part of the song to play: null start = from the beginning, null end = to the end. */
    val startMs: Long? = null,
    val endMs: Long? = null,
    val createdAt: Long = 0,
    /** When the recipient opened it; null while it is still sealed. */
    val openedAt: Long? = null,
    val reaction: String? = null,
    val reactedAt: Long? = null,
) {
    /** Sent to me. */
    val incoming: Boolean get() = direction == "in"

    /** The other person of the gift: who sent it to me, or who I sent it to. */
    val other: PersonRef get() = if (incoming) from else to

    val sealed: Boolean get() = openedAt == null
}

/** `GET /api/gifts`: sent and received, newest first. */
@Serializable
data class GiftsOverview(
    val gifts: List<Gift> = emptyList(),
    /** How many gifts sent to me are still sealed. */
    val unopened: Int = 0,
)

/** `POST /api/gifts`; null start/end are left out (= the whole song). */
@Serializable
data class NewGift(
    /** The recipient's user id: must be a friend. */
    val to: String,
    val trackId: Long,
    val theme: String,
    val emojis: List<String> = emptyList(),
    val note: String = "",
    val startMs: Long? = null,
    val endMs: Long? = null,
)

/**
 * The live `gifts` event: received (someone sent me one), opened / reacted (the recipient of
 * one I sent did that), unsent (the sender took back one sent to me before I opened it).
 */
@Serializable
data class GiftEvent(val type: String, val giftId: Long, val by: PersonRef)
