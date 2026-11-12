package dev.mousa.automotive.state

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/** A query another screen wants searched (an artist, a song): SearchScreen takes it and clears it. */
object SearchIntent {
    var query by mutableStateOf<String?>(null)
}
