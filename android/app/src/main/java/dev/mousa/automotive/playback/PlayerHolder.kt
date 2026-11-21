package dev.mousa.automotive.playback

import android.content.Context
import android.os.Looper
import dev.mousa.automotive.MousaApplication

/**
 * The single [MousaPlayer] of the process, shared by the playback service (the car's media
 * centre, steering-wheel buttons, media card) and the app's own screens. Created on the main
 * thread on first use.
 */
object PlayerHolder {

    @Volatile private var player: MousaPlayer? = null
    @Volatile private var catalog: LibraryCatalog? = null

    val current: MousaPlayer? get() = player

    fun player(context: Context): MousaPlayer {
        player?.let { return it }
        check(Looper.myLooper() == Looper.getMainLooper()) { "create the player on the main thread" }
        val container = (context.applicationContext as MousaApplication).container
        return MousaPlayer(context.applicationContext, container.api, container.repository, catalog(context))
            .also { player = it }
    }

    fun catalog(context: Context): LibraryCatalog {
        catalog?.let { return it }
        synchronized(this) {
            catalog?.let { return it }
            val container = (context.applicationContext as MousaApplication).container
            return LibraryCatalog(context.applicationContext, container.api, container.repository).also { catalog = it }
        }
    }

    /** Where the car's audio is when it plays here; null when it plays elsewhere (or nowhere). */
    fun audiblePositionMs(): Long? = player?.engine?.positionMs()

    /** Where playback is for display: the car's audio, else the server clock. */
    fun livePositionMs(): Long? = player?.livePositionMs()
}
