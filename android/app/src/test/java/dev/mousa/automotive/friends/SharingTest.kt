package dev.mousa.automotive.friends

import dev.mousa.automotive.data.FriendsOverview
import dev.mousa.automotive.data.PeopleResponse
import dev.mousa.automotive.data.Playlist
import dev.mousa.automotive.data.PlaylistDetail
import dev.mousa.automotive.data.PlaylistsResponse
import dev.mousa.automotive.feature.friends.byOwner
import dev.mousa.automotive.feature.friends.editable
import dev.mousa.automotive.feature.friends.editablePlaylists
import dev.mousa.automotive.feature.friends.visibilityHint
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Parsing of the friends & sharing fields (the same Json as MousaApi) and the "editable?" rule. */
class SharingTest {
    private val json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        encodeDefaults = true
    }

    @Test
    fun ownPlaylistDefaultsToPrivateAndEditable() {
        val p = json.decodeFromString<Playlist>("""{"id":1,"name":"Mine","trackCount":2}""")
        assertEquals("private", p.visibility)
        assertFalse(p.readOnly)
        assertNull(p.owner)
        assertFalse(p.following)
        assertTrue(p.editable)
        assertNull(p.byOwner())
    }

    @Test
    fun followedPlaylistParsesOwnerAndIsReadOnly() {
        val p = json.decodeFromString<Playlist>(
            """{"id":9,"name":"Road trip","visibility":"friends","readOnly":true,"following":true,
               "owner":{"id":"u2","name":"Sam","image":null},"someFutureField":1}""",
        )
        assertEquals("friends", p.visibility)
        assertTrue(p.readOnly)
        assertTrue(p.following)
        assertEquals("Sam", p.owner?.name)
        assertFalse(p.editable)
        assertEquals("by Sam", p.byOwner())
    }

    @Test
    fun pickersOfferOnlyEditablePlaylists() {
        val list = json.decodeFromString<PlaylistsResponse>(
            """{"playlists":[{"id":1,"name":"Mine"},{"id":2,"name":"Theirs","readOnly":true,"owner":{"id":"u","name":"A"}},
               {"id":3,"name":"Shared by me","visibility":"network"}]}""",
        ).playlists
        assertEquals(listOf(1L, 3L), list.editablePlaylists().map { it.id })
    }

    @Test
    fun sharedPlaylistDetailKeepsReadOnlyFlag() {
        val d = json.decodeFromString<PlaylistDetail>(
            """{"playlist":{"id":4,"name":"X","readOnly":true,"owner":{"id":"u","name":"A"}},"tracks":[],"addedAt":[]}""",
        )
        assertFalse(d.playlist.editable)
    }

    @Test
    fun friendsOverviewParses() {
        val o = json.decodeFromString<FriendsOverview>(
            """{"friends":[{"id":"a","name":"Ann","image":null,"relationship":"friend","requestId":3,"email":"a@x.io","since":5}],
               "incoming":[{"id":"b","name":"Bo","relationship":"incoming","requestId":4,"createdAt":9}],
               "outgoing":[{"id":"c","name":"Cy","relationship":"outgoing","requestId":5,"createdAt":8}]}""",
        )
        assertEquals("a@x.io", o.friends.single().email)
        assertEquals(4L, o.incoming.single().requestId)
        assertEquals("outgoing", o.outgoing.single().relationship)
    }

    @Test
    fun peopleHaveNoEmail() {
        val r = json.decodeFromString<PeopleResponse>("""{"people":[{"id":"z","name":"Zed","image":null,"relationship":"none","requestId":null}]}""")
        assertNull(r.people.single().email)
        assertNull(r.people.single().requestId)
    }

    @Test
    fun visibilityHints() {
        assertNull(visibilityHint("private"))
        assertEquals("Friends", visibilityHint("friends"))
        assertEquals("Everyone", visibilityHint("network"))
    }
}
