package dev.mousa.automotive.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.QueueMusic
import androidx.compose.material.icons.filled.Explore
import androidx.compose.material.icons.filled.Group
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.LibraryMusic
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.shape.CircleShape
import dev.mousa.automotive.state.FriendsData
import dev.mousa.automotive.state.GiftsData
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.mousa.automotive.ui.nav.Route

/** The car layout's side menu; it switches the same routes the phone's tabs do. */
@Composable
fun NavRail(current: Route, onSelect: (Route) -> Unit) {
    Column(
        modifier = Modifier
            .width(Dims.navWidth)
            .fillMaxHeight()
            .background(MousaSurface)
            .padding(vertical = 22.dp, horizontal = 12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            "mousa",
            style = MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.Bold),
            color = MousaText,
            modifier = Modifier.padding(start = 12.dp, bottom = 18.dp),
        )
        NavItem("Home", Icons.Filled.Home, current == Route.Home) { onSelect(Route.Home) }
        NavItem("Discover", Icons.Filled.Explore, current == Route.Discover) { onSelect(Route.Discover) }
        NavItem("Search", Icons.Filled.Search, current == Route.Search) { onSelect(Route.Search) }
        NavItem("Library", Icons.Filled.LibraryMusic, current == Route.Library) { onSelect(Route.Library) }
        NavItem(
            "Playlists",
            Icons.AutoMirrored.Filled.QueueMusic,
            current == Route.Playlists || current is Route.Playlist,
        ) { onSelect(Route.Playlists) }
        // ---- friends & sharing ---- (the badge counts requests waiting for an answer)
        val friends by FriendsData.overview.collectAsState()
        NavItem("Friends", Icons.Filled.Group, current == Route.Friends, badge = friends?.incoming?.size ?: 0) { onSelect(Route.Friends) }
        // ---- song gifts ---- (the badge counts songs not opened yet)
        val gifts by GiftsData.overview.collectAsState()
        NavItem(
            "Messages",
            Icons.Filled.Favorite,
            current == Route.Messages || current is Route.MessageThread,
            badge = gifts?.unopened ?: 0,
        ) { onSelect(Route.Messages) }
        NavItem("Queue", Icons.AutoMirrored.Filled.QueueMusic, current == Route.Queue) { onSelect(Route.Queue) }
        NavItem("Account", Icons.Filled.Person, current == Route.Account) { onSelect(Route.Account) }
    }
}

@Composable
private fun NavItem(label: String, icon: ImageVector, selected: Boolean, badge: Int = 0, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(if (selected) MousaSurfaceHigh else MousaSurface)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            icon,
            contentDescription = null,
            tint = if (selected) MousaAccentBright else MousaTextDim,
            modifier = Modifier.size(24.dp),
        )
        Text(
            label,
            style = MaterialTheme.typography.bodyLarge.copy(
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            ),
            color = if (selected) MousaText else MousaTextDim,
            modifier = Modifier.padding(start = 14.dp),
        )
        if (badge > 0) {
            Spacer(Modifier.weight(1f))
            Text(
                "$badge",
                style = MaterialTheme.typography.labelSmall,
                color = MousaOnAccent,
                modifier = Modifier.clip(CircleShape).background(MousaAccent).padding(horizontal = 8.dp, vertical = 2.dp),
            )
        }
    }
}
