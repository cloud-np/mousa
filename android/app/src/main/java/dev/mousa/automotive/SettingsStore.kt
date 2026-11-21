package dev.mousa.automotive

import android.content.Context
import android.content.SharedPreferences
import dev.mousa.automotive.data.ApiSettings
import dev.mousa.automotive.data.MousaApi
import java.util.UUID

/** Small persisted configuration: where the mousa server lives, its token, and who this car is. */
class SettingsStore(context: Context) : ApiSettings {

    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences("mousa", Context.MODE_PRIVATE)

    override var serverUrl: String
        get() = prefs.getString(KEY_SERVER, MousaApi.DEFAULT_SERVER) ?: MousaApi.DEFAULT_SERVER
        set(value) = prefs.edit().putString(KEY_SERVER, value.trim()).apply()

    override var token: String
        get() = prefs.getString(KEY_TOKEN, "") ?: ""
        set(value) = prefs.edit().putString(KEY_TOKEN, value.trim()).apply()

    /**
     * This car's id for the server's device list (`X-Mousa-Device`, 8–64 of `A-Za-z0-9_-`).
     * Made once and kept, so the server recognises the car across restarts.
     */
    override val deviceId: String
        @Synchronized get() {
            val stored = prefs.getString(KEY_DEVICE_ID, null)
            if (stored != null && DEVICE_ID.matches(stored)) return stored
            val fresh = "car-" + UUID.randomUUID().toString().replace("-", "")
            prefs.edit().putString(KEY_DEVICE_ID, fresh).apply()
            return fresh
        }

    /** What the web app's "Playing on" and device list call this car. */
    override var deviceName: String
        get() = prefs.getString(KEY_DEVICE_NAME, null)?.takeIf { it.isNotBlank() } ?: DEFAULT_DEVICE_NAME
        set(value) = prefs.edit().putString(KEY_DEVICE_NAME, value.trim().take(MAX_NAME)).apply()

    fun save(serverUrl: String, token: String, deviceName: String = this.deviceName) {
        prefs.edit()
            .putString(KEY_SERVER, serverUrl.trim())
            .putString(KEY_TOKEN, token.trim())
            .putString(KEY_DEVICE_NAME, deviceName.trim().take(MAX_NAME))
            .apply()
    }

    companion object {
        const val DEFAULT_DEVICE_NAME = "Car"
        private const val MAX_NAME = 40
        private val DEVICE_ID = Regex("^[A-Za-z0-9_-]{8,64}$")
        private const val KEY_SERVER = "server_url"
        private const val KEY_TOKEN = "token"
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_DEVICE_NAME = "device_name"
    }
}
