package dev.mousa.automotive.offline

import dev.mousa.automotive.AppContainer
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.io.File

/** Tracks saved on this phone for offline play. */
object Offline {
    private val _downloaded = MutableStateFlow<Set<Long>>(emptySet())
    private val _pending = MutableStateFlow<Set<Long>>(emptySet())

    /** Track ids whose audio file is on this phone. */
    val downloaded: StateFlow<Set<Long>> = _downloaded.asStateFlow()

    /** Track ids being downloaded right now. */
    val pending: StateFlow<Set<Long>> = _pending.asStateFlow()

    /** False while the server can't be reached (the app then plays what is downloaded). */
    val serverReachable: StateFlow<Boolean> = MutableStateFlow(true).asStateFlow()

    fun init(container: AppContainer) {}

    fun download(trackIds: List<Long>) {}

    fun cancel(trackIds: List<Long>) {}

    fun remove(trackIds: List<Long>) {}

    fun localFile(trackId: Long): File? = null
}
