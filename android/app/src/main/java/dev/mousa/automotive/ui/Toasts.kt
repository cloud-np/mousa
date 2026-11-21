package dev.mousa.automotive.ui

import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow

/** store.ts's toast kinds: errors are tinted and linger (6 s vs 3.5 s). */
enum class ToastKind { Ok, Info, Error }

data class Toast(val message: String, val kind: ToastKind)

/** The web app's toast: a short message. The shell shows it as a Snackbar. */
object Toasts {
    private val _messages = MutableSharedFlow<Toast>(extraBufferCapacity = 16)
    val messages: SharedFlow<Toast> = _messages.asSharedFlow()

    fun show(message: String, kind: ToastKind = ToastKind.Info) {
        _messages.tryEmit(Toast(message, kind))
    }
}
