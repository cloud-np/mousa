package dev.mousa.automotive.state

import android.Manifest
import android.app.Activity
import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import dev.mousa.automotive.MainActivity
import dev.mousa.automotive.R
import dev.mousa.automotive.data.Gift
import dev.mousa.automotive.feature.gifts.GiftThemes

// ---- song gifts ---- the system notification for a song that came in while the app is in the background

/**
 * A received gift with no screen of ours in front: a heads-up notification that opens it. Never
 * asks for the permission on its own (Android 13+): it posts only when that was already
 * granted; the Messages view offers an "Enable notifications" button instead.
 */
object GiftNotifications {
    private const val CHANNEL = "gifts"
    private const val TAG = "gift"
    const val ACTION_OPEN = "dev.mousa.automotive.action.OPEN_GIFT"
    const val EXTRA_GIFT = "dev.mousa.automotive.extra.GIFT"

    private var app: Application? = null

    /** Our activities between onStart and onStop (counted on the main thread, read from the event stream's). */
    @Volatile
    private var started = 0

    /** One of our activities is on screen. */
    val foreground: Boolean get() = started > 0

    fun install(application: Application) {
        if (app != null) return
        app = application
        application.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityStarted(activity: Activity) {
                started++
            }

            override fun onActivityStopped(activity: Activity) {
                started = (started - 1).coerceAtLeast(0)
            }

            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
            override fun onActivityResumed(activity: Activity) = Unit
            override fun onActivityPaused(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
            override fun onActivityDestroyed(activity: Activity) = Unit
        })
        val channel = NotificationChannel(CHANNEL, "Songs from friends", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "When a friend sends you a song"
        }
        application.getSystemService(NotificationManager::class.java)?.createNotificationChannel(channel)
    }

    /** Android 13+ and the permission not granted yet: the Messages view offers to ask. */
    fun needsPermission(context: Context): Boolean =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED

    private fun canPost(context: Context): Boolean =
        !needsPermission(context) && NotificationManagerCompat.from(context).areNotificationsEnabled()

    /** A gift came in: notify, unless the app is in front (the banner says it there). */
    fun received(gift: Gift) {
        val context = app ?: return
        if (foreground || !canPost(context)) return
        val theme = GiftThemes.of(gift.theme)
        val open = Intent(context, MainActivity::class.java)
            .setAction(ACTION_OPEN)
            .putExtra(EXTRA_GIFT, gift.id)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val pending = PendingIntent.getActivity(
            context,
            gift.id.toInt(),
            open,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        // never the title: the song stays a surprise until it is opened
        val notification = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.media3_notification_small_icon)
            .setContentTitle("${theme.glyph} ${gift.from.name} sent you a song")
            .setContentText(gift.emojis.joinToString(" ").ifBlank { theme.label } + " · tap to open it")
            .setColor(theme.from.toInt())
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pending)
            .build()
        try {
            NotificationManagerCompat.from(context).notify(TAG, gift.id.toInt(), notification)
        } catch (_: SecurityException) {
            // the permission was taken back meanwhile
        }
    }

    /** The gift was opened or unsent: its notification goes. */
    fun cancel(giftId: Long) {
        val context = app ?: return
        NotificationManagerCompat.from(context).cancel(TAG, giftId.toInt())
    }

    fun cancelAll() {
        val context = app ?: return
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        manager.activeNotifications.filter { it.tag == TAG }.forEach { manager.cancel(it.tag, it.id) }
    }
}
