package dev.mousa.automotive.feature.gifts

import android.content.Context
import android.provider.Settings
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.mousa.automotive.AppContainer
import dev.mousa.automotive.data.Gift
import dev.mousa.automotive.data.PersonRef
import dev.mousa.automotive.data.Track
import dev.mousa.automotive.feature.menu.MenuActions
import dev.mousa.automotive.state.GiftsData
import dev.mousa.automotive.ui.ToastKind
import dev.mousa.automotive.ui.Toasts
import dev.mousa.automotive.ui.nav.Route
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

// ---- song gifts ---- the full-screen layers (reveal, composer) and the actions behind them

/** open: a gift sent to me (reactions live); replay: one already opened; preview: the composer's. */
enum class RevealMode { Open, Replay, Preview }

/** What the reveal shows: a gift, or a draft from the composer (web RevealGift). */
data class RevealGift(
    val from: PersonRef,
    val to: PersonRef,
    val track: Track,
    val theme: String,
    val emojis: List<String>,
    val note: String,
    val startMs: Long?,
    val endMs: Long?,
    /** The current reaction, shown selected (or, on a gift I sent, theirs). */
    val reaction: String? = null,
)

fun Gift.toReveal() = RevealGift(from, to, track, theme, emojis, note, startMs, endMs, reaction)

/** One opening of the reveal (web RevealOptions). */
class RevealRequest(
    val gift: RevealGift,
    val mode: RevealMode,
    /** Start on the sealed card (open and preview do; a replay skips it). */
    val sealed: Boolean = mode != RevealMode.Replay,
    /** The sealed card was tapped open (open mode: mark it opened on the server). */
    val onOpened: (() -> Unit)? = null,
    /** A reaction was picked (null = taken back); the row shows only when this is set. */
    val onReact: ((String?) -> Unit)? = null,
    /** "Play the whole song" (hand it to the player). */
    val onPlayFull: (() -> Unit)? = null,
    /** The layer closed, any way. */
    val onClose: (() -> Unit)? = null,
)

/** What the composer starts with: a song (from a track's menu), a person (from Friends or a thread). */
data class ComposerRequest(val track: Track? = null, val to: PersonRef? = null)

/** The open gift layers; `GiftHost` draws them over everything (like `Menus` / `MenuHost`). */
object GiftUi {
    var reveal by mutableStateOf<RevealRequest?>(null)
        private set
    var composer by mutableStateOf<ComposerRequest?>(null)
        private set

    fun showReveal(request: RevealRequest) {
        reveal = request
    }

    fun closeReveal() {
        val closing = reveal ?: return
        reveal = null
        GiftAudio.stop()
        closing.onClose?.invoke()
    }

    /** The composer ("Send a song"), with what is already known preset. */
    fun compose(track: Track? = null, to: PersonRef? = null) {
        composer = ComposerRequest(track, to)
    }

    fun closeComposer() {
        composer = null
        GiftAudio.stop()
    }
}

/** The system "Remove animations" setting: the reveal then cross-fades, nothing flies. */
fun reducedMotion(context: Context): Boolean =
    Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f

/** Fire-and-forget on the app scope; failures surface as toasts. */
class GiftActions(private val container: AppContainer) {
    private val api get() = container.api

    private fun run(label: String, block: suspend () -> Unit) {
        container.appScope.launch {
            runCatching { block() }.onFailure { Toasts.show("$label failed: ${it.message}", ToastKind.Error) }
        }
    }

    /**
     * Open a gift: one sent to me starts sealed (the tap marks it opened) and takes reactions;
     * one I sent replays as they saw it, with their reaction.
     */
    fun open(gift: Gift) {
        if (!gift.incoming) {
            GiftUi.showReveal(RevealRequest(gift.toReveal(), RevealMode.Replay, onPlayFull = { playWhole(gift.track.id) }))
            return
        }
        GiftUi.showReveal(
            RevealRequest(
                gift.toReveal(),
                if (gift.sealed) RevealMode.Open else RevealMode.Replay,
                onOpened = { if (gift.sealed) markOpened(gift.id) },
                onReact = { emoji -> react(gift.id, emoji) },
                onPlayFull = { playWhole(gift.track.id) },
            ),
        )
    }

    private fun markOpened(id: Long) = run("Open") { GiftsData.patch(api.openGift(id)) }

    fun react(id: Long, emoji: String?) = run("Reaction") { GiftsData.patch(api.reactToGift(id, emoji)) }

    fun unsend(gift: Gift) = run("Unsend") {
        api.unsendGift(gift.id)
        GiftsData.remove(gift.id)
        Toasts.show("Unsent “${gift.track.title}”", ToastKind.Ok)
        GiftsData.refresh(container)
    }

    /** "Play the whole song": the clip stops and the player takes it from the start. */
    fun playWhole(trackId: Long) {
        GiftAudio.stop()
        MenuActions(container).playTrack(trackId)
        GiftUi.closeReveal()
    }

    /** The system notification was tapped: its thread, with the gift opening on top. */
    fun openFromNotification(giftId: Long) {
        container.appScope.launch {
            var gift = GiftsData.overview.value?.gifts?.firstOrNull { it.id == giftId }
            if (gift == null) {
                GiftsData.refresh(container)
                gift = GiftsData.overview.value?.gifts?.firstOrNull { it.id == giftId }
            }
            withContext(Dispatchers.Main) {
                val nav = container.navigator
                nav.tab(Route.Playlists)
                nav.open(Route.Messages)
                if (gift == null) {
                    // unsent meanwhile: the list says the rest
                    Toasts.show("That song was taken back")
                    return@withContext
                }
                nav.open(Route.MessageThread(gift.other.id, gift.other.name))
                GiftsData.dismissBanner()
                open(gift)
            }
        }
    }
}
