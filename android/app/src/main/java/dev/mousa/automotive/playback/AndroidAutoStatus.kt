package dev.mousa.automotive.playback

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings

/**
 * Why mousa may be missing from Android Auto, as far as the phone can tell.
 *
 * Android Auto lists only apps from the Play Store unless its own developer setting
 * *Unknown sources* is on — and that setting can turn itself off (Android Auto updates are
 * known to reset it). The app cannot read that setting, but it can tell whether it was
 * installed from the Play Store, whether Android Auto has ever opened its media service, and
 * whether the system may put it to sleep; the Account screen shows that, and every time
 * Android Auto connects it is logged (`[playback] … android auto connected` on the server).
 */
object AndroidAutoStatus {
    const val ANDROID_AUTO = "com.google.android.projection.gearhead"
    private const val PLAY_STORE = "com.android.vending"
    private const val PREFS = "android_auto"
    private const val KEY_CONNECTED_AT = "connected_at"

    data class Report(
        /** Android Auto's version, or null when it is not installed. */
        val androidAutoVersion: String?,
        /** Who installed mousa ("com.android.vending" for the Play Store), null for adb or unknown. */
        val installer: String?,
        /** The media service Android Auto looks for is there and exported. */
        val mediaServiceVisible: Boolean,
        /** The system will not put mousa to sleep in the background. */
        val batteryUnrestricted: Boolean,
        /** When Android Auto last opened mousa's media service (epoch ms), 0 for never. */
        val lastConnectedAt: Long,
    ) {
        val fromPlayStore: Boolean get() = installer == PLAY_STORE
    }

    /** Android Auto (or a car running Android) just opened mousa's media session. */
    fun recordConnection(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putLong(KEY_CONNECTED_AT, System.currentTimeMillis())
            .apply()
    }

    fun report(context: Context): Report {
        val pm = context.packageManager
        val own = context.packageName
        val autoVersion = runCatching { pm.getPackageInfo(ANDROID_AUTO, 0).versionName ?: "installed" }.getOrNull()
        val installer = runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                pm.getInstallSourceInfo(own).installingPackageName
            } else {
                @Suppress("DEPRECATION")
                pm.getInstallerPackageName(own)
            }
        }.getOrNull()
        val service = pm.queryIntentServices(
            Intent("android.media.browse.MediaBrowserService").setPackage(own),
            PackageManager.MATCH_ALL,
        ).any { it.serviceInfo?.exported == true }
        val power = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val unrestricted = power?.isIgnoringBatteryOptimizations(own) == true
        val connectedAt = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getLong(KEY_CONNECTED_AT, 0L)
        return Report(autoVersion, installer, service, unrestricted, connectedAt)
    }

    /** Ask to let mousa run in the background unrestricted (no "sleeping app"). */
    @SuppressLint("BatteryLife")
    fun openBatterySettings(context: Context) {
        val ask = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${context.packageName}"))
        val list = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
        start(context, ask) || start(context, list) || start(context, details(context.packageName))
    }

    /** Android Auto's own settings (where Developer settings → Unknown sources lives), else its app info. */
    fun openAndroidAutoSettings(context: Context) {
        val settings = Intent("com.google.android.projection.gearhead.SETTINGS").setPackage(ANDROID_AUTO)
        val launch = context.packageManager.getLaunchIntentForPackage(ANDROID_AUTO)
        start(context, settings) || (launch != null && start(context, launch)) || start(context, details(ANDROID_AUTO))
    }

    private fun details(pkg: String) = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$pkg"))

    private fun start(context: Context, intent: Intent): Boolean = runCatching {
        context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }.isSuccess
}
