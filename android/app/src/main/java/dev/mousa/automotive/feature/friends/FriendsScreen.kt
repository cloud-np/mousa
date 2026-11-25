package dev.mousa.automotive.feature.friends

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.mousa.automotive.data.Person
import dev.mousa.automotive.data.PersonRef
import dev.mousa.automotive.feature.gifts.GiftUi
import dev.mousa.automotive.ui.MousaAccentBright
import androidx.compose.material.icons.filled.FavoriteBorder
import androidx.compose.material3.IconButton
import dev.mousa.automotive.data.Playlist
import dev.mousa.automotive.feature.playlists.LetterCover
import dev.mousa.automotive.state.FriendsData
import dev.mousa.automotive.ui.Artwork
import dev.mousa.automotive.ui.Dims
import dev.mousa.automotive.ui.MousaAccent
import dev.mousa.automotive.ui.MousaDanger
import dev.mousa.automotive.ui.MousaOnAccent
import dev.mousa.automotive.ui.MousaSurface
import dev.mousa.automotive.ui.MousaSurfaceHigh
import dev.mousa.automotive.ui.MousaText
import dev.mousa.automotive.ui.MousaTextDim
import dev.mousa.automotive.ui.nav.LocalContainer
import dev.mousa.automotive.ui.nav.LocalNavigator
import dev.mousa.automotive.ui.nav.Route
import kotlinx.coroutines.delay

// ---- friends & sharing ---- the Friends page (friends-view.ts)

@Composable
fun FriendsScreen() {
    val container = LocalContainer.current
    val nav = LocalNavigator.current
    val actions = remember(container) { FriendsActions(container) }
    val overview by FriendsData.overview.collectAsStateWithLifecycle()
    val shared by FriendsData.shared.collectAsStateWithLifecycle()
    var query by remember { mutableStateOf("") }
    var results by remember { mutableStateOf<List<Person>?>(null) }
    var unfriending by remember { mutableStateOf<Person?>(null) }
    // bumped after a request changed someone's status, so the shown results are asked for again
    var searchTick by remember { mutableIntStateOf(0) }

    LaunchedEffect(Unit) { FriendsData.refresh(container) }

    // the "Add a friend" box: results follow the text after a short pause (a newer keystroke cancels this one)
    LaunchedEffect(query, searchTick) {
        if (query.isBlank()) {
            results = null
            return@LaunchedEffect
        }
        delay(250)
        runCatching { container.api.people(query.trim()).people }.onSuccess { results = it }
    }
    val refreshSearch: suspend () -> Unit = { searchTick++ }

    val data = overview
    if (data == null) {
        Box(Modifier.fillMaxWidth().padding(Dims.gutter)) {
            Text("Loading…", color = MousaTextDim)
        }
        return
    }
    val friendIds = data.friends.map { it.id }.toSet()

    LazyColumn(
        modifier = Modifier.fillMaxWidth(),
        contentPadding = PaddingValues(horizontal = Dims.gutter, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        item {
            Text(
                "${data.friends.size} friend${if (data.friends.size == 1) "" else "s"} · share a playlist from its Share button",
                style = MaterialTheme.typography.bodyMedium,
                color = MousaTextDim,
                modifier = Modifier.padding(bottom = 8.dp),
            )
        }
        if (data.incoming.isNotEmpty() || data.outgoing.isNotEmpty()) {
            item { SectionTitle("Requests") }
            items(data.incoming, key = { "in-${it.id}" }) { p ->
                PersonRow(p, "wants to be friends") {
                    Button(
                        onClick = { p.requestId?.let { actions.accept(it, refreshSearch) } },
                        colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                    ) { Text("Accept") }
                    TextButton(onClick = { p.requestId?.let { actions.decline(it, refreshSearch) } }) { Text("Decline", color = MousaTextDim) }
                }
            }
            items(data.outgoing, key = { "out-${it.id}" }) { p ->
                PersonRow(p, "request sent") {
                    TextButton(onClick = { p.requestId?.let { actions.decline(it, refreshSearch) } }) { Text("Cancel", color = MousaTextDim) }
                }
            }
        }

        item { SectionTitle("Add a friend") }
        item {
            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                singleLine = true,
                placeholder = { Text("Find someone by name or exact email") },
                leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
                modifier = Modifier.fillMaxWidth(),
            )
        }
        results?.let { found ->
            if (found.isEmpty()) {
                item { Text("Nobody on this server matches “${query.trim()}”.", color = MousaTextDim, style = MaterialTheme.typography.bodySmall) }
            }
            items(found, key = { "find-${it.id}" }) { p ->
                PersonRow(p, "") {
                    when (p.relationship) {
                        "none" -> Button(
                            onClick = { actions.add(p.id, refreshSearch) },
                            colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                        ) {
                            Icon(Icons.Filled.Add, contentDescription = null)
                            Text("Add", modifier = Modifier.padding(start = 4.dp))
                        }
                        "friend" -> Text("Friends", color = MousaTextDim, style = MaterialTheme.typography.bodySmall)
                        "outgoing" -> Text("Request sent", color = MousaTextDim, style = MaterialTheme.typography.bodySmall)
                        else -> Button(
                            onClick = { p.requestId?.let { actions.accept(it, refreshSearch) } },
                            colors = ButtonDefaults.buttonColors(containerColor = MousaAccent, contentColor = MousaOnAccent),
                        ) {
                            Icon(Icons.Filled.Check, contentDescription = null)
                            Text("Accept", modifier = Modifier.padding(start = 4.dp))
                        }
                    }
                }
            }
        }

        item { SectionTitle("Your friends") }
        if (data.friends.isEmpty()) {
            item { Text("No friends yet. Search for someone above to send a request.", color = MousaTextDim) }
        }
        items(data.friends, key = { "friend-${it.id}" }) { p ->
            PersonRow(p, p.email.orEmpty()) {
                // ---- song gifts ----
                IconButton(onClick = { GiftUi.compose(to = PersonRef(p.id, p.name, p.image)) }) {
                    Icon(Icons.Filled.FavoriteBorder, contentDescription = "Send ${p.name} a song", tint = MousaAccentBright)
                }
                OutlinedButton(onClick = { unfriending = p }) { Text("Unfriend", color = MousaDanger) }
            }
        }

        item { SectionTitle("Shared with you") }
        if (shared.isEmpty()) {
            item {
                Text(
                    "Nothing yet. Playlists your friends share (or anyone shares with the whole server) show up here.",
                    color = MousaTextDim,
                )
            }
        }
        // friends' playlists first, then people who share with everyone
        val groups = shared.filter { it.owner != null }.groupBy { it.owner!!.id }
            .toList()
            .sortedWith(
                compareByDescending<Pair<String, List<Playlist>>> { it.first in friendIds }
                    .thenBy { it.second.first().owner!!.name.lowercase() },
            )
        groups.forEach { (ownerId, playlists) ->
            val owner = playlists.first().owner!!
            item(key = "group-$ownerId") {
                Row(Modifier.padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Avatar(owner.name, owner.image, 28.dp)
                    Text(owner.name, color = MousaText, style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(start = 10.dp))
                    if (ownerId !in friendIds) {
                        Text("shares with everyone", color = MousaTextDim, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(start = 8.dp))
                    }
                }
            }
            items(playlists, key = { "shared-${it.id}" }) { p ->
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(MousaSurface)
                        .clickable { nav.open(Route.Playlist(p.id)) }
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    val cover = container.api.mediaUrl(p.coverUrl)
                    if (cover != null) Artwork(cover, Dims.artSmall) else LetterCover(p.name, Dims.artSmall)
                    Column(Modifier.weight(1f).padding(start = 12.dp)) {
                        Text(p.name, color = MousaText, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(
                            "${p.trackCount} track${if (p.trackCount == 1) "" else "s"}${if (p.following) " · Following" else ""}",
                            color = MousaTextDim,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
            }
        }
        item { Spacer(Modifier.height(16.dp)) }
    }

    unfriending?.let { p ->
        AlertDialog(
            onDismissRequest = { unfriending = null },
            containerColor = MousaSurface,
            text = { Text("Unfriend ${p.name}? Playlists they shared only with friends leave your list.", color = MousaText) },
            confirmButton = {
                TextButton(onClick = {
                    unfriending = null
                    actions.unfriend(p.id, refreshSearch)
                }) { Text("Unfriend", color = MousaDanger) }
            },
            dismissButton = { TextButton(onClick = { unfriending = null }) { Text("Cancel", color = MousaTextDim) } },
        )
    }
}

@Composable
private fun SectionTitle(text: String) {
    Text(text, style = MaterialTheme.typography.titleMedium, color = MousaText, modifier = Modifier.padding(top = 14.dp, bottom = 4.dp))
}

/** A round picture of someone: their image, or their initial. */
@Composable
internal fun Avatar(name: String, image: String?, size: Dp) {
    val url = LocalContainer.current.api.mediaUrl(image)
    if (url != null) {
        Artwork(url, size, Modifier.clip(CircleShape))
    } else {
        Box(Modifier.size(size).clip(CircleShape).background(MousaSurfaceHigh), contentAlignment = Alignment.Center) {
            Text((name.trim().firstOrNull() ?: '?').uppercase(), color = MousaTextDim, style = MaterialTheme.typography.labelLarge)
        }
    }
}

@Composable
private fun PersonRow(person: Person, sub: String, actions: @Composable () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(MousaSurface)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Avatar(person.name, person.image, 40.dp)
        Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
            Text(person.name, color = MousaText, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (sub.isNotBlank()) Text(sub, color = MousaTextDim, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        actions()
    }
}
