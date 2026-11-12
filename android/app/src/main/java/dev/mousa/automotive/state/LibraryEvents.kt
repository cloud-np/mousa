package dev.mousa.automotive.state

import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow

/** "The library changed" (a track deleted or added, a download finished, a scan): lists reload on it. */
object LibraryEvents {
    private val _changed = MutableSharedFlow<Unit>(extraBufferCapacity = 8)
    val changed: SharedFlow<Unit> = _changed.asSharedFlow()

    fun emit() {
        _changed.tryEmit(Unit)
    }
}
