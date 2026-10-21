package dev.mousa.automotive

import android.content.Context
import android.content.SharedPreferences
import dev.mousa.automotive.data.MousaApi

/** Small persisted configuration: where the mousa server lives, and its token. */
class SettingsStore(context: Context) {

    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences("mousa", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = prefs.getString(KEY_SERVER, MousaApi.DEFAULT_SERVER) ?: MousaApi.DEFAULT_SERVER
        set(value) = prefs.edit().putString(KEY_SERVER, value.trim()).apply()

    var token: String
        get() = prefs.getString(KEY_TOKEN, "") ?: ""
        set(value) = prefs.edit().putString(KEY_TOKEN, value.trim()).apply()

    fun save(serverUrl: String, token: String) {
        prefs.edit()
            .putString(KEY_SERVER, serverUrl.trim())
            .putString(KEY_TOKEN, token.trim())
            .apply()
    }

    private companion object {
        const val KEY_SERVER = "server_url"
        const val KEY_TOKEN = "token"
    }
}
