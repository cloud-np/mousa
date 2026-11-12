package dev.mousa.automotive

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import dev.mousa.automotive.data.MousaApi
import java.util.UUID

/** Small persisted configuration: where the mousa server lives, its token, and who we are. */
class SettingsStore(context: Context) {

    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences("mousa", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = prefs.getString(KEY_SERVER, MousaApi.DEFAULT_SERVER) ?: MousaApi.DEFAULT_SERVER
        set(value) = prefs.edit().putString(KEY_SERVER, value.trim()).apply()

    var token: String
        get() = prefs.getString(KEY_TOKEN, "") ?: ""
        set(value) = prefs.edit().putString(KEY_TOKEN, value.trim()).apply()

    /**
     * This install's mousa device id (`X-Mousa-Device`): the server lets exactly one device
     * play the audio, and tells the others apart by it. Random, made once, kept.
     */
    val deviceId: String by lazy {
        prefs.getString(KEY_DEVICE, null) ?: UUID.randomUUID().toString().replace("-", "").also {
            prefs.edit().putString(KEY_DEVICE, it).apply()
        }
    }

    /** What the web app's device picker shows for this phone ("Pixel 8 · app"). */
    var deviceName: String
        get() = prefs.getString(KEY_DEVICE_NAME, null) ?: "${Build.MODEL.ifBlank { "Android" }} · app"
        set(value) = prefs.edit().putString(KEY_DEVICE_NAME, value.trim().take(60)).apply()

    fun save(serverUrl: String, token: String) {
        prefs.edit()
            .putString(KEY_SERVER, serverUrl.trim())
            .putString(KEY_TOKEN, token.trim())
            .apply()
    }

    private companion object {
        const val KEY_SERVER = "server_url"
        const val KEY_TOKEN = "token"
        const val KEY_DEVICE = "device_id"
        const val KEY_DEVICE_NAME = "device_name"
    }
}
