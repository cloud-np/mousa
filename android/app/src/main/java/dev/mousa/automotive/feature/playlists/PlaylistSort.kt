package dev.mousa.automotive.feature.playlists

import android.content.Context
import dev.mousa.automotive.data.Track
import java.text.Normalizer
import java.util.Locale

/** server/src/track-sort.ts: a playlist's "Sort by". */
enum class SortKey(val label: String) {
    Title("Title"), Artist("Artist"), Album("Album"), Added("Date added"), Duration("Duration");

    /** The direction a key starts in when picked: newest first for the date added. */
    val defaultDesc: Boolean get() = this == Added
}

data class TrackSort(val by: SortKey, val desc: Boolean) {
    fun directionLabel(): String = when (by) {
        SortKey.Added -> if (desc) "Newest first" else "Oldest first"
        SortKey.Duration -> if (desc) "Longest first" else "Shortest first"
        else -> if (desc) "Z–A" else "A–Z"
    }
}

/** A playlist's sort is kept on this device, like the web's localStorage. */
object PlaylistSorts {
    private fun prefs(context: Context) = context.getSharedPreferences("playlist_sorts", Context.MODE_PRIVATE)

    fun load(context: Context, id: Long): TrackSort? {
        val parts = prefs(context).getString("p$id", null)?.split(":") ?: return null
        val by = SortKey.entries.firstOrNull { it.name == parts.getOrNull(0) } ?: return null
        return TrackSort(by, parts.getOrNull(1) == "1")
    }

    fun save(context: Context, id: Long, sort: TrackSort?) {
        prefs(context).edit().apply {
            if (sort == null) remove("p$id") else putString("p$id", "${sort.by.name}:${if (sort.desc) 1 else 0}")
        }.apply()
    }
}

private fun fold(text: String): String =
    Normalizer.normalize(text, Normalizer.Form.NFD).replace(Regex("\\p{Mn}+"), "").lowercase(Locale.ROOT)

/** The words of what was typed, folded; none for a blank query (everything matches). */
fun filterWords(query: String): List<String> = fold(query).split(Regex("\\s+")).filter { it.isNotEmpty() }

/** Whether every word is in the track's title, artist or album. */
fun trackMatches(track: Track, words: List<String>): Boolean {
    if (words.isEmpty()) return true
    val haystack = fold("${track.title}\n${track.artist}\n${track.album ?: ""}")
    return words.all { haystack.contains(it) }
}

/** "track 2" before "track 10", case and accents ignored. */
private fun naturalCompare(a: String, b: String): Int {
    val x = fold(a)
    val y = fold(b)
    var i = 0
    var j = 0
    while (i < x.length && j < y.length) {
        if (x[i].isDigit() && y[j].isDigit()) {
            var ie = i
            while (ie < x.length && x[ie].isDigit()) ie++
            var je = j
            while (je < y.length && y[je].isDigit()) je++
            val n = x.substring(i, ie).trimStart('0')
            val m = y.substring(j, je).trimStart('0')
            val c = if (n.length != m.length) n.length.compareTo(m.length) else n.compareTo(m)
            if (c != 0) return c
            i = ie
            j = je
        } else {
            if (x[i] != y[j]) return x[i].compareTo(y[j])
            i++
            j++
        }
    }
    return (x.length - i).compareTo(y.length - j)
}

/** Text compared, blanks last (in either direction: [dir] is applied to filled ones only). */
private fun text(a: String?, b: String?, dir: Int): Int {
    val x = a?.trim().orEmpty()
    val y = b?.trim().orEmpty()
    if (x.isEmpty() || y.isEmpty()) return if (x.isNotEmpty()) -1 else if (y.isNotEmpty()) 1 else 0
    return dir * naturalCompare(x, y)
}

private data class Sortable(val track: Track, val addedAt: Long)

private fun albumOrder(a: Track, b: Track): Int {
    val disc = (a.discNumber ?: 1) - (b.discNumber ?: 1)
    if (disc != 0) return disc
    return (a.trackNumber ?: Int.MAX_VALUE).compareTo(b.trackNumber ?: Int.MAX_VALUE)
}

private fun compare(p: Sortable, q: Sortable, sort: TrackSort): Int {
    val a = p.track
    val b = q.track
    val dir = if (sort.desc) -1 else 1
    return when (sort.by) {
        SortKey.Title -> text(a.title, b.title, dir).takeIf { it != 0 } ?: text(a.artist, b.artist, 1)
        SortKey.Artist -> text(a.artist, b.artist, dir).takeIf { it != 0 }
            ?: text(a.album, b.album, 1).takeIf { it != 0 }
            ?: albumOrder(a, b).takeIf { it != 0 }
            ?: text(a.title, b.title, 1)
        SortKey.Album -> text(a.album, b.album, dir).takeIf { it != 0 }
            ?: text(a.albumArtist?.takeIf { it.isNotBlank() } ?: a.artist, b.albumArtist?.takeIf { it.isNotBlank() } ?: b.artist, 1).takeIf { it != 0 }
            ?: albumOrder(a, b).takeIf { it != 0 }
            ?: text(a.title, b.title, 1)
        SortKey.Added -> dir * p.addedAt.compareTo(q.addedAt)
        SortKey.Duration -> dir * a.durationMs.compareTo(b.durationMs)
    }
}

/**
 * The tracks of a playlist in the order its page shows them. "Date added" means added to this
 * playlist ([addedAt] has one date per track), else the library's. Stable.
 */
fun sortedTracks(tracks: List<Track>, addedAt: List<Long>, sort: TrackSort?): List<Track> {
    if (sort == null) return tracks
    val own = addedAt.size == tracks.size
    val items = tracks.mapIndexed { i, t -> Sortable(t, if (own) addedAt[i] else t.addedAt) }
    return items.sortedWith { p, q -> compare(p, q, sort) }.map { it.track }
}
