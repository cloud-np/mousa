package dev.mousa.automotive.data

import kotlinx.serialization.Serializable

// ---- friends & sharing ---- wire models of docs/API.md "Friends & sharing"

/** A person as other accounts see them: never an email. */
@Serializable
data class PersonRef(val id: String, val name: String = "", val image: String? = null)

/** Another account and how it relates to me: "none", "friend", "incoming" or "outgoing". */
@Serializable
data class Person(
    val id: String,
    val name: String = "",
    val image: String? = null,
    val relationship: String = "none",
    /** The friendship / pending request between us: accept, decline or cancel it by this id. */
    val requestId: Long? = null,
    /** Friends only. */
    val email: String? = null,
    val since: Long? = null,
    val createdAt: Long? = null,
)

@Serializable
data class PeopleResponse(val people: List<Person> = emptyList())

/** `GET /api/friends`. */
@Serializable
data class FriendsOverview(
    val friends: List<Person> = emptyList(),
    val incoming: List<Person> = emptyList(),
    val outgoing: List<Person> = emptyList(),
)

@Serializable
data class FriendRequestResult(val status: String = "pending", val person: Person? = null)

@Serializable
data class FollowResponse(val following: Boolean = false)
