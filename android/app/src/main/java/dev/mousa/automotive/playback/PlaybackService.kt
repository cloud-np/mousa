package dev.mousa.automotive.playback

import android.app.PendingIntent
import android.content.Intent
import androidx.media3.common.Player
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.SessionResult
import dev.mousa.automotive.MainActivity
import dev.mousa.automotive.MousaApplication
import kotlinx.coroutines.launch

/**
 * MediaSessionService: this is what makes mousa appear in the Android Automotive OS
 * media panel and respond to steering-wheel / hardware media keys.
 *
 * Play/pause from the car go straight to ExoPlayer and are mirrored back to the
 * server by PlayerHolder. Next/previous are intercepted here and turned into server
 * calls, because the queue lives on the server — letting ExoPlayer advance its own
 * timeline would silently desync every other client.
 */
class PlaybackService : MediaSessionService() {

    private var mediaSession: MediaSession? = null

    override fun onCreate() {
        super.onCreate()
        val app = application as MousaApplication
        PlayerHolder.attach(this, app.container)
        val player = PlayerHolder.get(this)

        val sessionActivity = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

        mediaSession = MediaSession.Builder(this, player)
            .setSessionActivity(sessionActivity)
            .setCallback(object : MediaSession.Callback {
                override fun onPlayerCommandRequest(
                    session: MediaSession,
                    controller: MediaSession.ControllerInfo,
                    command: Int,
                ): Int {
                    return when (command) {
                        Player.COMMAND_SEEK_TO_NEXT,
                        Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
                        -> {
                            app.container.appScope.launch {
                                runCatching { app.container.api.next() }
                            }
                            SessionResult.RESULT_SUCCESS
                        }

                        Player.COMMAND_SEEK_TO_PREVIOUS,
                        Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
                        -> {
                            app.container.appScope.launch {
                                runCatching { app.container.api.previous() }
                            }
                            SessionResult.RESULT_SUCCESS
                        }

                        else -> super.onPlayerCommandRequest(session, controller, command)
                    }
                }
            })
            .build()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = mediaSession

    override fun onTaskRemoved(rootIntent: Intent?) {
        val player = mediaSession?.player
        // stop the foreground service only when nothing is playing
        if (player == null || !player.playWhenReady || player.mediaItemCount == 0) {
            stopSelf()
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        mediaSession?.run {
            player.release()
            release()
        }
        mediaSession = null
        super.onDestroy()
    }
}
