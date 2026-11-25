package dev.mousa.automotive.state

import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.Gift
import dev.mousa.automotive.data.GiftEvent
import dev.mousa.automotive.data.GiftsOverview
import dev.mousa.automotive.ui.ToastKind
import dev.mousa.automotive.ui.Toasts
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

// ---- song gifts ---- (state.gifts on the web)

/**
 * What the Messages view shows and the badges count, plus the "someone sent you a song" banner.
 * Live `gifts` events come in through [event] (PlayerSync); AppContainer turns each into a
 * reload and the notice that goes with it ([handle]).
 */
object GiftsData {
    private val _overview = MutableStateFlow<GiftsOverview?>(null)
    val overview: StateFlow<GiftsOverview?> = _overview.asStateFlow()

    /** The gift the in-app banner announces right now, if any. */
    private val _banner = MutableStateFlow<Gift?>(null)
    val banner: StateFlow<Gift?> = _banner.asStateFlow()

    /** Sealed gifts sent to me (the badges). */
    val unopenedCount: Int get() = _overview.value?.unopened ?: 0

    private val _events = MutableSharedFlow<GiftEvent?>(extraBufferCapacity = 16)

    /** A live event, or null for "catch up" (the stream reconnected): AppContainer runs [handle] on each. */
    val events: SharedFlow<GiftEvent?> = _events

    fun event(event: GiftEvent) {
        _events.tryEmit(event)
    }

    /** The stream (re)opened: whatever happened meanwhile is caught up on. */
    fun changed() {
        _events.tryEmit(null)
    }

    /** Reload from the server; keeps what it has when the server can't be reached. */
    suspend fun refresh(container: AppContainer) {
        runCatching { container.api.gifts() }.onSuccess { _overview.value = it }
    }

    /**
     * Reload, then say what happened: a banner (and, with the app in the background, a system
     * notification) for a song that came in, a toast for an open or a reaction to one I sent.
     */
    suspend fun handle(container: AppContainer, event: GiftEvent?) {
        val before = _overview.value
        refresh(container)
        val now = _overview.value ?: return
        when (event?.type) {
            null -> {
                // a reconnect: announce the newest gift that arrived while the stream was down
                if (before == null) return
                val known = before.gifts.map { it.id }.toSet()
                now.gifts.filter { it.incoming && it.sealed && it.id !in known }
                    .maxByOrNull { it.createdAt }
                    ?.let(::announce)
            }
            "received" -> now.gifts.firstOrNull { it.id == event.giftId && it.sealed }?.let(::announce)
            "opened" -> Toasts.show("${event.by.name} opened your song", ToastKind.Ok)
            "reacted" -> {
                val gift = now.gifts.firstOrNull { it.id == event.giftId }
                val emoji = gift?.reaction
                if (gift != null && emoji != null) {
                    Toasts.show("${event.by.name} reacted $emoji to “${gift.track.title}”", ToastKind.Ok)
                }
            }
            "unsent" -> {
                if (_banner.value?.id == event.giftId) _banner.value = null
                GiftNotifications.cancel(event.giftId)
            }
        }
    }

    private fun announce(gift: Gift) {
        _banner.value = gift
        GiftNotifications.received(gift)
    }

    fun dismissBanner() {
        _banner.value = null
    }

    /** Put a gift the server just answered with into the list (an open, a reaction). */
    fun patch(gift: Gift) {
        _overview.update { current ->
            current ?: return@update null
            val gifts = current.gifts.map { if (it.id == gift.id) gift else it }
            current.copy(gifts = gifts, unopened = gifts.count { it.incoming && it.sealed })
        }
        if (!gift.sealed) {
            if (_banner.value?.id == gift.id) _banner.value = null
            GiftNotifications.cancel(gift.id)
        }
    }

    /** Take a gift out of the list (I unsent it). */
    fun remove(id: Long) {
        _overview.update { current ->
            current ?: return@update null
            val gifts = current.gifts.filter { it.id != id }
            current.copy(gifts = gifts, unopened = gifts.count { it.incoming && it.sealed })
        }
    }

    /** Another account (or sign-out): different gifts. */
    fun clear() {
        _overview.value = null
        _banner.value = null
        GiftNotifications.cancelAll()
    }
}
