/**
 * Friends & sharing on the client: the Friends page's data (friends-view.ts draws it) and the
 * actions behind its buttons, the Share dialog and a shared playlist's Follow / Save a copy.
 *
 * Everything here needs the server (there is no offline friends list); a followed playlist is
 * an ordinary entry of the playlists list from then on, so it plays offline like the rest.
 */
import { onAccountChange } from "./account.ts";
import type { FriendsOverview, Playlist } from "../../server/src/types.ts";
import { api } from "./api.ts";
import { renderSearchResults, renderShareModal, setSearch } from "./friends-view.ts";
import { getState, guard, openPlaylist, refreshPlaylistData, setState, toast } from "./store.ts";
import { setHtml } from "./ui.ts";

export interface FriendsState {
  /** a load has finished (successfully or not) */
  loaded: boolean;
  overview: FriendsOverview | null;
  /** everything shared with me by others */
  shared: Playlist[];
}

export const EMPTY_FRIENDS: FriendsState = { loaded: false, overview: null, shared: [] };

export async function loadFriends(): Promise<void> {
  try {
    const [overview, { playlists }] = await Promise.all([api.friends(), api.sharedPlaylists()]);
    setState({ friends: { loaded: true, overview, shared: playlists } });
  } catch (err) {
    setState({ friends: { ...getState().friends, loaded: true } });
    throw err;
  }
}

/**
 * The server said my friends or requests changed (live.ts): reload, and say so when someone
 * new is asking — the nav badge alone is easy to miss.
 */
export async function friendsChanged(): Promise<void> {
  const before = getState().friends.overview;
  const known = new Set(before?.incoming.map((p) => p.id) ?? []);
  await loadFriends();
  if (!before) return; // nothing to compare with (the first load is still on its way)
  const fresh = (getState().friends.overview?.incoming ?? []).filter((p) => !known.has(p.id));
  if (fresh.length === 1) toast(`${fresh[0]!.name} wants to be friends`);
  else if (fresh.length > 1) toast(`${fresh.length} new friend requests`);
  // the "Add a friend" results show each person's relationship: keep them true
  await refreshSearch();
}

let searchTimer = 0;
let searchSeq = 0;

/** The "Add a friend" box: results are written in place, never by redrawing the page. */
export function handleFriendsInput(input: HTMLInputElement): void {
  const text = input.value;
  window.clearTimeout(searchTimer);
  if (!text.trim()) {
    searchSeq++;
    setSearch("", null);
    writeResults();
    return;
  }
  searchTimer = window.setTimeout(() => void guard("search people", () => search(text)), 250);
}

async function search(text: string): Promise<void> {
  const seq = ++searchSeq;
  const { people } = await api.people(text.trim());
  if (seq !== searchSeq) return; // a later keystroke already asked
  setSearch(text, people);
  writeResults();
}

function writeResults(): void {
  setHtml(document.getElementById("friends-results"), renderSearchResults());
}

/** Search again for what is typed (after a request changed someone's status). */
async function refreshSearch(): Promise<void> {
  const field = document.getElementById("friends-search") as HTMLInputElement | null;
  if (field?.value.trim()) await search(field.value);
}

function findPlaylist(id: number): Playlist | undefined {
  const state = getState();
  const open = state.currentPlaylist?.playlist;
  return open?.id === id ? open : (state.playlists.find((p) => p.id === id) ?? state.friends.shared.find((p) => p.id === id));
}

/** Actions named `fr-…`. Returns void; failures surface as toasts through guard(). */
export function handleFriendsAction(action: string, target: HTMLElement): void {
  const user = target.dataset.user ?? "";
  const request = Number(target.dataset.request);
  const id = Number(target.dataset.id);
  const run = (label: string, fn: () => Promise<void>) => void guard(label, fn);

  switch (action) {
    case "fr-add":
      run("friend request", async () => {
        const { status, person } = await api.requestFriend(user);
        toast(status === "accepted" ? `You and ${person.name} are friends` : `Request sent to ${person.name}`, "ok");
        await Promise.all([loadFriends(), refreshSearch()]);
      });
      break;
    case "fr-accept":
      run("accept", async () => {
        await api.acceptFriend(request);
        toast("Friend added", "ok");
        await Promise.all([loadFriends(), refreshSearch()]);
      });
      break;
    case "fr-decline":
      run("decline", async () => {
        await api.declineFriend(request);
        await Promise.all([loadFriends(), refreshSearch()]);
      });
      break;
    case "fr-unfriend":
      run("unfriend", async () => {
        if (!window.confirm(`Unfriend ${target.dataset.name ?? "this person"}? Playlists they shared only with friends leave your list.`)) return;
        await api.unfriend(user);
        await Promise.all([loadFriends(), refreshSearch(), refreshPlaylistData()]);
      });
      break;
    case "fr-share": {
      const playlist = findPlaylist(id);
      if (playlist && !playlist.readOnly) renderShareModal(playlist);
      break;
    }
    case "fr-set-visibility":
      run("share", async () => {
        const playlist = await api.setVisibility(id, target.dataset.vis as never);
        // the dialog stays open with the new choice ticked: its own header says it took
        renderShareModal(playlist);
        await refreshPlaylistData();
      });
      break;
    case "fr-follow":
    case "fr-unfollow":
      run("follow", async () => {
        if (action === "fr-follow") await api.followPlaylist(id);
        else await api.unfollowPlaylist(id);
        await refreshPlaylistData();
        const open = getState().currentPlaylist;
        // the open page is the playlist itself: re-read it so its Follow button flips
        if (open?.playlist.id === id) await openPlaylist(id);
        toast(action === "fr-follow" ? "Following — it is in your playlists now" : "Unfollowed", "ok");
        void loadFriends().catch(() => undefined);
      });
      break;
    case "fr-copy":
      run("save a copy", async () => {
        const copy = await api.copyPlaylist(id);
        await refreshPlaylistData();
        toast(`Saved “${copy.name}” to your playlists`, "ok");
        await openPlaylist(copy.id);
      });
      break;
  }
}

/** A new account (or sign-out) means a different set of friends. */
export function watchFriendsAccount(): void {
  onAccountChange(() => {
    setSearch("", null);
    setState({ friends: { ...EMPTY_FRIENDS } });
    if (getState().view === "friends") void guard("friends", loadFriends);
  });
}
