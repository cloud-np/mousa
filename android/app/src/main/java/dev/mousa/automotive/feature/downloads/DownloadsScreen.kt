package dev.mousa.automotive.feature.downloads

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.mousa.automotive.data.DownloadJob
import dev.mousa.automotive.ui.Artwork
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaDanger
import dev.mousa.automotive.ui.MousaLine
import dev.mousa.automotive.ui.MousaOnAccent
import dev.mousa.automotive.state.LibraryEvents
import dev.mousa.automotive.ui.MousaSurface
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.ScreenHeader
import dev.mousa.automotive.ui.SectionHeader
import dev.mousa.automotive.ui.Toasts
import dev.mousa.automotive.ui.nav.LocalContainer
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private fun isActive(job: DownloadJob) = job.status == "queued" || job.status == "running"

@Composable
fun DownloadsScreen() {
    val container = LocalContainer.current
    val api = container.api
    val scope = rememberCoroutineScope()
    var jobs by remember { mutableStateOf<List<DownloadJob>>(emptyList()) }
    var loaded by remember { mutableStateOf(false) }
    var active by remember { mutableStateOf(0) }

    suspend fun refresh() {
        runCatching { api.downloads() }.onSuccess {
            // a job that was running and no longer is: a song may have joined the library
            val wasRunning = jobs.filter(::isActive).map { job -> job.id }.toSet()
            if (it.jobs.any { job -> job.id in wasRunning && !isActive(job) } || (wasRunning.isNotEmpty() && it.jobs.none { job -> job.id in wasRunning })) {
                LibraryEvents.emit()
            }
            jobs = it.jobs
            active = it.active
        }
        loaded = true
    }

    // the web polls every 1.2 s while something downloads, every 5 s otherwise
    LaunchedEffect(Unit) {
        while (true) {
            refresh()
            delay(if (active > 0) 1200 else 5000)
        }
    }

    val running = jobs.filter(::isActive)
    val finished = jobs.filterNot(::isActive)

    LazyColumn(
        Modifier.fillMaxSize().padding(horizontal = Dims.gutter),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        item {
            ScreenHeader(title = "Downloads", subtitle = "${running.size} active · ${finished.size} finished") {
                OutlinedButton(onClick = {
                    scope.launch {
                        runCatching { api.clearDownloads("all") }
                            .onSuccess { Toasts.show("Cleared ${it.cleared} finished downloads") }
                            .onFailure { Toasts.show("Downloads: ${it.message}") }
                        refresh()
                    }
                }) {
                    Icon(Icons.Filled.Delete, null)
                    Text("Clear finished")
                }
            }
        }
        if (loaded && jobs.isEmpty()) {
            item {
                Column(Modifier.padding(vertical = 24.dp)) {
                    Text("No downloads", style = MaterialTheme.typography.titleLarge)
                    Text("Search for music and hit Download, or import a playlist.", color = MousaTextDim)
                }
            }
        } else if (jobs.isNotEmpty()) {
            item { SectionHeader("Active") }
            if (running.isEmpty()) item { Text("Nothing downloading right now", color = MousaTextDim) }
            items(running, key = { it.id }) { job ->
                JobRow(job, onAction = {
                    scope.launch {
                        runCatching { api.cancelDownload(job.id) }
                            .onSuccess { Toasts.show("Download cancelled") }
                            .onFailure { Toasts.show("Downloads: ${it.message}") }
                        refresh()
                    }
                })
            }
            item { SectionHeader("Finished") }
            if (finished.isEmpty()) item { Text("—", color = MousaTextDim) }
            items(finished, key = { it.id }) { job ->
                JobRow(job, onAction = {
                    scope.launch {
                        runCatching { api.cancelDownload(job.id) }
                            .onFailure { Toasts.show("Downloads: ${it.message}") }
                        refresh()
                    }
                })
            }
        }
    }
}

@Composable
private fun JobRow(job: DownloadJob, onAction: () -> Unit) {
    val container = LocalContainer.current
    val activeJob = isActive(job)
    Column(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 2.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Artwork(container.api.coverUrl(null, job.thumbnailUrl), Dims.artSmall)
            Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                Text(
                    job.title,
                    style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.SemiBold),
                    color = MousaText,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val detail = buildString {
                    append(job.artist)
                    when (job.status) {
                        "running" -> {
                            append(" · ${(job.progress * 100).toInt()}%")
                            if (!job.speed.isNullOrBlank()) append(" · ${job.speed}")
                            if (!job.eta.isNullOrBlank()) append(" · ETA ${job.eta}")
                        }
                        "done" -> append(" · done")
                        "error" -> append(" · ${(job.error ?: "failed").take(80)}")
                        else -> append(" · ${job.status}")
                    }
                }
                Text(
                    detail,
                    style = MaterialTheme.typography.bodyMedium,
                    color = if (job.status == "error") MousaDanger else MousaTextDim,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            val trackId = job.trackId
            if (trackId != null) {
                Button(
                    onClick = { container.playerSync.command("Play download") { playTrack(trackId) } },
                    colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                    modifier = Modifier.padding(end = 4.dp),
                ) { Text("Play") }
            }
            if (activeJob) OutlinedButton(onClick = onAction) { Text("Cancel") }
            else TextButton(onClick = onAction) { Text("Dismiss") }
        }
        if (activeJob) {
            LinearProgressIndicator(
                progress = { job.progress.coerceIn(0.02f, 1f) },
                modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                color = MousaAccent,
                trackColor = MousaLine,
            )
        }
    }
}
