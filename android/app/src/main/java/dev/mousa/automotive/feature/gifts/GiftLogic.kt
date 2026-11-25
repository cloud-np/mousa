package dev.mousa.automotive.feature.gifts

import dev.mousa.automotive.data.Gift
import dev.mousa.automotive.data.PersonRef
import dev.mousa.automotive.ui.formatDuration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale

// ---- song gifts ---- the rules behind the Messages view and the composer, kept free of UI so they are unit-tested

/** One person in the Messages list: a friend, or anyone I have gift history with. */
data class Conversation(
    val person: PersonRef,
    /** Newest first. */
    val gifts: List<Gift>,
    /** The newest send, open or reaction between us (0 with no history). */
    val lastActivity: Long,
    /** Gifts from them I have not opened yet. */
    val unopened: Int,
    /** Still friends (only friends can be sent a song; the history stays after unfriending). */
    val friend: Boolean,
)

/** When something last happened to a gift: sent, opened or reacted to. */
fun activityAt(gift: Gift): Long = maxOf(gift.createdAt, gift.openedAt ?: 0L, gift.reactedAt ?: 0L)

/**
 * The Messages list: everyone with gift history, latest activity first, then the friends I
 * have not exchanged songs with yet, by name. A friend's current name and picture win over the
 * ones a gift carries.
 */
fun conversations(gifts: List<Gift>, friends: List<PersonRef>): List<Conversation> {
    val friendsById = friends.associateBy { it.id }
    val byPerson = gifts.groupBy { it.other.id }
    val withHistory = byPerson.map { (id, theirs) ->
        val newestFirst = theirs.sortedByDescending { it.createdAt }
        Conversation(
            person = friendsById[id] ?: newestFirst.first().other,
            gifts = newestFirst,
            lastActivity = newestFirst.maxOf(::activityAt),
            unopened = newestFirst.count { it.incoming && it.sealed },
            friend = id in friendsById,
        )
    }.sortedByDescending { it.lastActivity }
    val quiet = friends.filter { it.id !in byPerson }
        .sortedBy { it.name.lowercase(Locale.ROOT) }
        .map { Conversation(it, emptyList(), 0L, 0, true) }
    return withHistory + quiet
}

/**
 * The line under a person's name. Never spoils a sealed gift: an unopened one wins over
 * anything else and only says that a song came.
 */
fun previewLine(conversation: Conversation): String {
    if (conversation.unopened > 1) return "💌 Sent you ${conversation.unopened} songs"
    if (conversation.unopened == 1) return "💌 Sent you a song"
    val latest = conversation.gifts.maxByOrNull(::activityAt) ?: return "Send them a song"
    return previewLine(latest)
}

/** What the latest thing that happened to [gift] was, in a few words. */
fun previewLine(gift: Gift): String {
    val title = "“${gift.track.title}”"
    val reaction = gift.reaction
    val reactedLast = reaction != null && (gift.reactedAt ?: 0L) >= (gift.openedAt ?: 0L)
    return when {
        gift.incoming && gift.sealed -> "💌 Sent you a song"
        gift.incoming && reactedLast -> "You reacted $reaction to $title"
        gift.incoming -> "Sent you $title"
        reaction != null -> "Reacted $reaction to $title"
        !gift.sealed -> "Opened $title"
        else -> "You sent $title"
    }
}

/** Pick or drop an emoji; a full selection ([max]) ignores new ones. */
fun toggleEmoji(selected: List<String>, emoji: String, max: Int = GiftThemes.MAX_EMOJIS): List<String> = when {
    emoji in selected -> selected - emoji
    selected.size >= max -> selected
    else -> selected + emoji
}

/** The note as it will be sent: at most [GiftThemes.MAX_NOTE] characters. */
fun clampNote(note: String): String = note.take(GiftThemes.MAX_NOTE)

// ------------------------------------------------------------ the clip

/** The part that plays: an absolute start and end in the song (end = the song's end when open). */
data class ClipBounds(val startMs: Long, val endMs: Long) {
    val lengthMs: Long get() = (endMs - startMs).coerceAtLeast(0L)
}

/** Where a gift's clip starts and ends; an unknown duration (0) leaves the end at the start (unknown). */
fun clipBounds(startMs: Long?, endMs: Long?, durationMs: Long): ClipBounds {
    val start = (startMs ?: 0L).coerceAtLeast(0L)
    val end = endMs ?: durationMs
    return ClipBounds(start, maxOf(end, start))
}

/** The clip badge ("0:45 – 1:20"), or null when the whole song plays. */
fun clipLabel(startMs: Long?, endMs: Long?, durationMs: Long): String? {
    if (startMs == null && endMs == null) return null
    val start = startMs ?: 0L
    val end = endMs ?: durationMs
    if (start == 0L && (end <= 0L || (durationMs > 0 && end >= durationMs))) return null
    return if (end > 0) "${formatDuration(start)} – ${formatDuration(end)}" else "from ${formatDuration(start)}"
}

/**
 * Keep a dragged range valid: inside the song and at least [GiftThemes.MIN_CLIP_MS] long. The
 * thumb that moved ([movedEnd]) wins; the other one gives way. A song shorter than the minimum
 * can only be sent whole.
 */
fun constrainRange(startMs: Long, endMs: Long, durationMs: Long, movedEnd: Boolean): ClipBounds {
    val min = GiftThemes.MIN_CLIP_MS
    if (durationMs <= min) return ClipBounds(0L, durationMs.coerceAtLeast(0L))
    var start = startMs.coerceIn(0L, durationMs)
    var end = endMs.coerceIn(0L, durationMs)
    if (end - start >= min) return ClipBounds(start, end)
    if (movedEnd) {
        start = (end - min).coerceAtLeast(0L)
        end = start + min
    } else {
        end = (start + min).coerceAtMost(durationMs)
        start = end - min
    }
    return ClipBounds(start, end)
}

/** The range as the server wants it: a start at 0 and an end at the song's end are left open (null). */
fun wireRange(bounds: ClipBounds, durationMs: Long): Pair<Long?, Long?> {
    val start = bounds.startMs.takeIf { it > 0L }
    val end = bounds.endMs.takeIf { durationMs <= 0L || it < durationMs }
    return start to end
}

/**
 * Why the server would refuse this range (its own rules, so the composer can say so before
 * sending), or null when it is fine.
 */
fun rangeProblem(startMs: Long?, endMs: Long?, durationMs: Long): String? {
    val min = GiftThemes.MIN_CLIP_MS
    if (startMs != null && startMs < 0) return "The start can't be before the song begins"
    if (endMs != null && endMs < 0) return "The end can't be before the song begins"
    if (startMs != null && durationMs > 0 && startMs >= durationMs) return "The start is past the end of the song"
    if (startMs != null && endMs != null && endMs - startMs < min) return "A part is at least ${min / 1000} seconds long"
    if (startMs == null && endMs != null && endMs < min) return "A part is at least ${min / 1000} seconds long"
    return null
}

// ------------------------------------------------------------ times

/** The thread's day separators: "Today", "Yesterday", "Mon 3 Nov", with the year when it is not this one. */
fun dayLabel(ms: Long, nowMs: Long, zone: ZoneId = ZoneId.systemDefault()): String {
    val day = Instant.ofEpochMilli(ms).atZone(zone).toLocalDate()
    val today = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate()
    return when {
        day == today -> "Today"
        day == today.minusDays(1) -> "Yesterday"
        day.year == today.year -> day.format(DateTimeFormatter.ofPattern("EEE d MMM", Locale.ENGLISH))
        else -> day.format(DateTimeFormatter.ofPattern("d MMM yyyy", Locale.ENGLISH))
    }
}

/** The same calendar day (for grouping the thread under its separators). */
fun sameDay(a: Long, b: Long, zone: ZoneId = ZoneId.systemDefault()): Boolean =
    Instant.ofEpochMilli(a).atZone(zone).toLocalDate() == Instant.ofEpochMilli(b).atZone(zone).toLocalDate()

/** A short time for a list row: "now", "5m", "3h", "Mon", "3 Nov". */
fun shortWhen(ms: Long, nowMs: Long, zone: ZoneId = ZoneId.systemDefault()): String {
    val diff = nowMs - ms
    if (diff < 60_000) return "now"
    if (diff < 3_600_000) return "${diff / 60_000}m"
    val day = Instant.ofEpochMilli(ms).atZone(zone).toLocalDate()
    val today = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate()
    if (day == today) return "${diff / 3_600_000}h"
    return if (ChronoUnit.DAYS.between(day, today) < 7) {
        day.format(DateTimeFormatter.ofPattern("EEE", Locale.ENGLISH))
    } else {
        day.format(DateTimeFormatter.ofPattern("d MMM", Locale.ENGLISH))
    }
}

/** The time of day on a bubble ("14:05"). */
fun timeOfDay(ms: Long, zone: ZoneId = ZoneId.systemDefault()): String =
    Instant.ofEpochMilli(ms).atZone(zone).format(DateTimeFormatter.ofPattern("HH:mm", Locale.ENGLISH))
