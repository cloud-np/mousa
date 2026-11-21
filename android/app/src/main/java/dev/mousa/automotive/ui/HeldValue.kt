package dev.mousa.automotive.ui

import android.os.SystemClock
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import kotlinx.coroutines.delay
import kotlin.math.abs

/**
 * A slider's value while the user owns it: while it is dragged, and after the finger lifts
 * until the server's value shows it (or a few seconds pass). Without the hold the thumb jumped
 * back to the old value the moment the finger lifted, and forward again when the answer came.
 */
@Stable
class HeldValue internal constructor() {
    /** What the slider shows instead of the server's value; null: the server's. */
    var value by mutableStateOf<Float?>(null)
        private set
    var dragging by mutableStateOf(false)
        private set
    internal var releasedAt by mutableLongStateOf(0L)
        private set

    fun drag(to: Float) {
        dragging = true
        value = to
    }

    /** The finger lifted: the value to send (null if nothing was dragged). */
    fun release(): Float? {
        dragging = false
        releasedAt = SystemClock.elapsedRealtime()
        return value
    }

    internal fun letGo() {
        if (!dragging) value = null
    }

    /** [server] while nobody holds the slider. */
    fun shown(server: Float): Float = value ?: server
}

/**
 * [server] is the server's value in slider units; [tolerance] is how close it must come to the
 * released value to count as having caught up.
 */
@Composable
fun rememberHeldValue(server: Float, tolerance: Float, holdMs: Long = 4000L): HeldValue {
    val held = remember { HeldValue() }
    val released = held.releasedAt
    LaunchedEffect(server, released, held.dragging) {
        val wanted = held.value ?: return@LaunchedEffect
        if (held.dragging) return@LaunchedEffect
        if (abs(server - wanted) <= tolerance) {
            held.letGo()
            return@LaunchedEffect
        }
        // never caught up (refused, or changed elsewhere meanwhile): the server's value after all
        val left = holdMs - (SystemClock.elapsedRealtime() - released)
        if (left > 0) delay(left)
        held.letGo()
    }
    return held
}
