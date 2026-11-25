/**
 * The Friends page (drawn from state.friends, loaded by friends.ts): requests to answer,
 * my friends, "Add a friend", and what others share with me — grouped by who shared it.
 * Also the Share dialog of a playlist of mine.
 *
 * The search box and its results live outside the state: typing must not redraw the page
 * the input is in, so the results are written into #friends-results on their own
 * (renderSearchResults) and survive a redraw through the two variables below.
 */
import type { Person, Playlist, Visibility } from "../../server/src/types.ts";
import type { AppState } from "./store.ts";
import { esc, icon } from "./ui.ts";

let searchText = "";
let searchResults: Person[] | null = null;

export function setSearch(text: string, results: Person[] | null): void {
  searchText = text;
  searchResults = results;
}

export function currentSearch(): string {
  return searchText;
}

/** A small round picture of someone: their image, or their initial (the Messages view uses it too). */
export function avatar(person: { name: string; image: string | null }): string {
  return person.image
    ? `<img class="fr-avatar" src="${esc(person.image)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
    : `<span class="fr-avatar fr-avatar-fallback" aria-hidden="true">${esc((person.name.trim()[0] ?? "?").toUpperCase())}</span>`;
}

function personRow(person: { id: string; name: string; image: string | null }, sub: string, actions: string): string {
  return `
    <li class="fr-row">
      ${avatar(person)}
      <span class="fr-text"><span class="fr-name">${esc(person.name)}</span>${sub ? `<span class="small muted">${esc(sub)}</span>` : ""}</span>
      <span class="fr-actions">${actions}</span>
    </li>`;
}

/** The "Add a friend" results: each person with the button their relationship allows. */
export function renderSearchResults(): string {
  if (searchResults === null) return "";
  if (searchResults.length === 0) return `<p class="small muted">Nobody on this server matches “${esc(searchText)}”.</p>`;
  return `<ul class="fr-list">${searchResults
    .map((p) => {
      const action =
        p.relationship === "none"
          ? `<button class="btn small primary" data-action="fr-add" data-user="${esc(p.id)}">${icon("plus")}<span>Add</span></button>`
          : p.relationship === "friend"
            ? `<span class="small muted">Friends</span>`
            : p.relationship === "outgoing"
              ? `<span class="small muted">Request sent</span>`
              : `<button class="btn small primary" data-action="fr-accept" data-request="${p.requestId}">${icon("check")}<span>Accept</span></button>`;
      return personRow(p, "", action);
    })
    .join("")}</ul>`;
}

function sharedCard(p: Playlist): string {
  const tracks = `${p.trackCount} track${p.trackCount === 1 ? "" : "s"}`;
  const cover = p.coverUrl
    ? `<img class="art" src="${esc(p.coverUrl)}" alt="" loading="lazy">`
    : `<div class="art art-fallback">${esc(p.name.slice(0, 1).toUpperCase())}</div>`;
  return `
    <button class="card" data-action="open-playlist" data-id="${p.id}">
      ${cover}
      <div class="card-title">${esc(p.name)}</div>
      <div class="card-sub small muted">${tracks}${p.following ? " · Following" : ""}</div>
    </button>`;
}

function sharedGroups(shared: Playlist[], friendIds: Set<string>): string {
  const groups = new Map<string, { name: string; image: string | null; playlists: Playlist[] }>();
  for (const p of shared) {
    if (!p.owner) continue;
    const group = groups.get(p.owner.id) ?? { name: p.owner.name, image: p.owner.image, playlists: [] };
    group.playlists.push(p);
    groups.set(p.owner.id, group);
  }
  // friends' playlists first, then people who share with everyone
  const ordered = [...groups].sort(([a, x], [b, y]) => Number(friendIds.has(b)) - Number(friendIds.has(a)) || x.name.localeCompare(y.name));
  return ordered
    .map(
      ([id, group]) => `
      <div class="fr-group">
        <h3 class="fr-group-head">${avatar(group)}<span>${esc(group.name)}</span>${friendIds.has(id) ? "" : `<span class="small muted">shares with everyone</span>`}</h3>
        <div class="card-grid playlist-grid">${group.playlists.map(sharedCard).join("")}</div>
      </div>`,
    )
    .join("");
}

export function renderFriendsView(state: AppState): string {
  const { overview, shared, loaded } = state.friends;
  if (!overview) {
    return `
      <header class="view-head"><div><h1>Friends</h1><p class="muted">${loaded ? "Could not load your friends." : "Loading…"}</p></div></header>`;
  }
  const { friends, incoming, outgoing } = overview;
  const friendIds = new Set(friends.map((f) => f.id));
  const requests =
    incoming.length + outgoing.length === 0
      ? ""
      : `<section class="fr-section">
           <h2>Requests</h2>
           <ul class="fr-list">
             ${incoming
               .map((p) =>
                 personRow(
                   p,
                   "wants to be friends",
                   `<button class="btn small primary" data-action="fr-accept" data-request="${p.requestId}">${icon("check")}<span>Accept</span></button>
                    <button class="btn small" data-action="fr-decline" data-request="${p.requestId}">Decline</button>`,
                 ),
               )
               .join("")}
             ${outgoing
               .map((p) =>
                 personRow(p, "request sent", `<button class="btn small" data-action="fr-decline" data-request="${p.requestId}">Cancel</button>`),
               )
               .join("")}
           </ul>
         </section>`;

  return `
    <header class="view-head">
      <div>
        <h1>Friends</h1>
        <p class="muted">${friends.length} friend${friends.length === 1 ? "" : "s"} · share a playlist from its Share button</p>
      </div>
    </header>

    ${requests}

    <section class="fr-section">
      <h2>Add a friend</h2>
      <div class="search-bar compact">
        ${icon("search")}
        <input id="friends-search" type="search" placeholder="Find someone by name or exact email" aria-label="Find someone by name or exact email"
               value="${esc(searchText)}" autocomplete="off" spellcheck="false" />
      </div>
      <div id="friends-results" class="fr-results">${renderSearchResults()}</div>
    </section>

    <section class="fr-section">
      <h2>Your friends</h2>
      ${
        friends.length === 0
          ? `<p class="muted">No friends yet. Search for someone above to send a request.</p>`
          : `<ul class="fr-list">${friends
              .map((p) =>
                personRow(
                  p,
                  p.email ?? "",
                  `<button class="btn small primary" data-action="msg-compose" data-user="${esc(p.id)}">${icon("heart")}<span>Send a song</span></button>
                   <button class="btn small danger" data-action="fr-unfriend" data-user="${esc(p.id)}" data-name="${esc(p.name)}">Unfriend</button>`,
                ),
              )
              .join("")}</ul>`
      }
    </section>

    <section class="fr-section">
      <h2>Shared with you</h2>
      ${shared.length === 0 ? `<p class="muted">Nothing yet. Playlists your friends share (or anyone shares with the whole server) show up here.</p>` : sharedGroups(shared, friendIds)}
    </section>`;
}

// ---------------------------------------------------------------- share dialog

const CHOICES: { value: Visibility; title: string; sub: string; icon: string }[] = [
  { value: "private", title: "Private", sub: "Only you", icon: "close" },
  { value: "friends", title: "Friends", sub: "Your friends can open, follow and copy it", icon: "person" },
  { value: "network", title: "Everyone on this server", sub: "Anyone with an account here", icon: "playlists" },
];

export function visibilityLabel(visibility: Visibility): string {
  return visibility === "network" ? "Everyone" : visibility === "friends" ? "Friends" : "Private";
}

/** Who may see one of my playlists: three choices, the current one ticked. */
export function renderShareModal(playlist: Playlist): void {
  const host = document.getElementById("modal");
  if (!host) return;
  host.classList.add("open");
  host.innerHTML = `
    <div class="modal-card" role="dialog" aria-label="Share ${esc(playlist.name)}">
      <h2>Share “${esc(playlist.name)}”</h2>
      <p class="small muted">Sharing is read-only: others can play it, follow it and save a copy, never change yours.</p>
      <ul class="modal-list">
        ${CHOICES.map(
          (c) => `<li><button class="modal-item${c.value === playlist.visibility ? " checked" : ""}" data-action="fr-set-visibility"
                           data-id="${playlist.id}" data-vis="${c.value}" aria-pressed="${c.value === playlist.visibility}">
                    ${icon(c.value === playlist.visibility ? "check" : c.icon)}
                    <span class="modal-item-name">${esc(c.title)}<span class="small muted fr-choice-sub">${esc(c.sub)}</span></span>
                  </button></li>`,
        ).join("")}
      </ul>
      <button class="btn ghost" data-action="close-modal">Close</button>
    </div>`;
}
