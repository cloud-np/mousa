/**
 * Drawing the Rewind page (rewind.ts holds its data): an account's listening over a period —
 * the totals, its top artists, songs and genres, when in the day and week it listens, its
 * biggest day and longest streak. Charts are plain HTML bars in the accent colour, one hue,
 * each labelled, so they follow the theme and read on a phone.
 */
import { coverUrl, type Rewind, type RewindRange, type Track } from "./api.ts";
import type { AppState } from "./store.ts";
import { esc, icon } from "./ui.ts";

const RANGES: { id: RewindRange; label: string; phrase: string }[] = [
  { id: "4w", label: "Last 4 weeks", phrase: "in the last 4 weeks" },
  { id: "6m", label: "Last 6 months", phrase: "in the last 6 months" },
  { id: "year", label: "This year", phrase: "this year" },
  { id: "all", label: "All time", phrase: "since you started" },
];

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

const fmt = (n: number) => n.toLocaleString();
const plural = (n: number, one: string, many = `${one}s`) => `${fmt(n)} ${n === 1 ? one : many}`;

function img(url: string | null, title: string, cls: string): string {
  if (!url) return `<div class="${cls} art-fallback">${esc(title.slice(0, 1).toUpperCase())}</div>`;
  return `<img class="${cls}" src="${esc(url)}" alt="" loading="lazy" decoding="async" onerror="this.classList.add('art-broken');this.removeAttribute('src')">`;
}

function trackArt(track: Track, cls: string): string {
  return img(coverUrl(track), track.title, cls);
}

/** "2026-11-02" → "Sunday 2 November 2026". */
function longDate(day: string): string {
  const d = new Date(`${day}T12:00:00`);
  return Number.isNaN(d.getTime())
    ? day
    : d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}

function hourLabel(hour: number): string {
  const d = new Date(2000, 0, 1, hour);
  return d.toLocaleTimeString(undefined, { hour: "numeric" });
}

/** A one-line character sketch from when the account listens. */
function listenerType(r: Rewind): string | null {
  const total = r.byHour.reduce((a, b) => a + b, 0);
  if (total < 10) return null;
  const sum = (from: number, to: number) => r.byHour.slice(from, to).reduce((a, b) => a + b, 0);
  const night = sum(21, 24) + sum(0, 4);
  const morning = sum(5, 11);
  const peak = r.byHour.indexOf(Math.max(...r.byHour));
  const weekend = (r.byWeekday[5] ?? 0) + (r.byWeekday[6] ?? 0);
  const weekdayTotal = r.byWeekday.reduce((a, b) => a + b, 0);
  if (night / total > 0.35) return `A night owl: ${Math.round((night / total) * 100)}% of your listening is after 9 pm.`;
  if (morning / total > 0.4) return `An early bird: ${Math.round((morning / total) * 100)}% of your listening is before 11 am.`;
  if (weekdayTotal > 0 && weekend / weekdayTotal > 0.45) return "A weekend listener: Saturdays and Sundays are when the music gets loud.";
  return `You listen most around ${hourLabel(peak)}.`;
}

/** Labelled vertical bars; the tallest is marked. */
function bars(values: number[], labels: string[], options: { every?: number; title: string }): string {
  const max = Math.max(1, ...values);
  const top = values.indexOf(Math.max(...values));
  const every = options.every ?? 1;
  return `
    <div class="rw-bars" role="img" aria-label="${esc(options.title)}">
      ${values
        .map((v, i) => {
          const pct = v === 0 ? 0 : Math.max(4, Math.round((v / max) * 100));
          return `<div class="rw-bar${i === top && v > 0 ? " peak" : ""}" title="${esc(`${labels[i]}: ${plural(v, "play")}`)}">
            <span class="rw-bar-area"><span class="rw-bar-fill" style="height:${pct}%"></span></span>
            <span class="rw-bar-label small muted">${i % every === 0 ? esc(labels[i] ?? "") : ""}</span>
          </div>`;
        })
        .join("")}
    </div>`;
}

function timelineLabels(r: Rewind): string[] {
  return r.timeline.map((point) => {
    if (r.timelineUnit === "day") {
      const d = new Date(`${point.label}T12:00:00`);
      return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
    }
    const d = new Date(`${point.label}-15T12:00:00`);
    return d.toLocaleDateString(undefined, r.timeline.length > 12 ? { month: "short", year: "2-digit" } : { month: "short" });
  });
}

function totals(r: Rewind): string {
  const hours = Math.floor(r.totals.minutes / 60);
  const stat = (value: string, label: string, sub = "") => `
    <div class="rw-stat">
      <div class="rw-stat-value">${value}</div>
      <div class="rw-stat-label small muted">${esc(label)}${sub ? `<br>${esc(sub)}` : ""}</div>
    </div>`;
  return `
    <section class="rw-totals" aria-label="Totals">
      <div class="rw-minutes">
        <div class="small upper muted">Minutes listened</div>
        <div class="rw-minutes-value">${fmt(r.totals.minutes)}</div>
        <div class="small muted">${hours >= 1 ? `about ${plural(hours, "hour")} · ` : ""}counted at full song length</div>
      </div>
      <div class="rw-stat-grid">
        ${stat(fmt(r.totals.plays), "plays")}
        ${stat(fmt(r.totals.tracks), "different songs")}
        ${stat(fmt(r.totals.artists), "artists")}
        ${stat(fmt(r.totals.days), "days with music", r.longestStreak > 1 ? `longest streak ${plural(r.longestStreak, "day")}` : "")}
      </div>
    </section>`;
}

function topArtists(r: Rewind): string {
  const [first, ...rest] = r.topArtists;
  if (!first) return "";
  return `
    <section class="rw-section" aria-label="Top artists">
      <h2>Your top artists</h2>
      <div class="rw-top-artist">
        <button class="rw-top-artist-hit" data-action="play-artist" data-artist="${esc(first.name)}" title="Play ${esc(first.name)}">
          ${img(coverUrl({ artUrl: first.artUrl, thumbnailUrl: first.thumbnailUrl } as Track), first.name, "rw-artist-art big")}
        </button>
        <div>
          <div class="small upper muted">#1</div>
          <div class="rw-top-artist-name">${esc(first.name)}</div>
          <div class="muted">${plural(first.plays, "play")} · ${plural(first.minutes, "minute")} · ${plural(first.tracks, "song")}</div>
        </div>
      </div>
      ${
        rest.length
          ? `<ol class="rw-rank" start="2">
              ${rest
                .slice(0, 9)
                .map(
                  (a, i) => `
                <li>
                  <span class="rw-rank-n">${i + 2}</span>
                  <button class="rw-rank-art" data-action="play-artist" data-artist="${esc(a.name)}" title="Play ${esc(a.name)}">${img(coverUrl({ artUrl: a.artUrl, thumbnailUrl: a.thumbnailUrl } as Track), a.name, "rw-artist-art")}</button>
                  <span class="rw-rank-main"><span class="rw-rank-title">${esc(a.name)}</span><span class="small muted">${plural(a.tracks, "song")}</span></span>
                  <span class="rw-rank-count small muted">${plural(a.plays, "play")}</span>
                </li>`,
                )
                .join("")}
            </ol>`
          : ""
      }
    </section>`;
}

function topTracks(r: Rewind): string {
  if (r.topTracks.length === 0) return "";
  return `
    <section class="rw-section" aria-label="Top songs">
      <div class="rw-section-head">
        <h2>Your top songs</h2>
        <button class="btn small primary" data-action="rw-play">${icon("play")}<span>Play them</span></button>
      </div>
      <ol class="rw-rank">
        ${r.topTracks
          .slice(0, 10)
          .map(
            ({ track, plays }, i) => `
          <li class="${track.missing ? "missing" : ""}">
            <span class="rw-rank-n">${i + 1}</span>
            <button class="rw-rank-art" data-action="rw-play" data-id="${track.id}" title="Play ${esc(track.title)}">${trackArt(track, "rw-track-art")}</button>
            <span class="rw-rank-main"><span class="rw-rank-title">${esc(track.title)}</span><span class="small muted">${esc(track.artist || "Unknown artist")}</span></span>
            <span class="rw-rank-count small muted">${plural(plays, "play")}</span>
          </li>`,
          )
          .join("")}
      </ol>
    </section>`;
}

function topGenres(r: Rewind): string {
  if (r.topGenres.length === 0) {
    return r.totals.plays > 0
      ? `<section class="rw-section"><h2>Your top genres</h2><p class="muted small">Still working out the genres of your artists — check back in a little while.</p></section>`
      : "";
  }
  const max = r.topGenres[0]?.share ?? 1;
  return `
    <section class="rw-section" aria-label="Top genres">
      <h2>Your top genres</h2>
      <ul class="rw-genres">
        ${r.topGenres
          .map(
            (g) => `
          <li>
            <span class="rw-genre-name">${esc(g.label)}</span>
            <span class="rw-genre-track"><span class="rw-genre-fill" style="width:${Math.max(3, Math.round((g.share / max) * 100))}%"></span></span>
            <span class="rw-genre-share small muted">${Math.round(g.share * 100)}%</span>
          </li>`,
          )
          .join("")}
      </ul>
      ${r.genreCoverage < 0.6 ? `<p class="small muted">From the ${Math.round(r.genreCoverage * 100)}% of your plays whose artist's genre is known so far.</p>` : ""}
    </section>`;
}

function whenYouListen(r: Rewind): string {
  if (r.totals.plays === 0) return "";
  const type = listenerType(r);
  const topWeekday = r.byWeekday.indexOf(Math.max(...r.byWeekday));
  return `
    <section class="rw-section" aria-label="When you listen">
      <h2>When you listen</h2>
      ${type ? `<p class="rw-callout">${esc(type)}</p>` : ""}
      <div class="rw-charts">
        <figure class="rw-chart">
          <figcaption class="small muted">By hour of the day</figcaption>
          ${bars(r.byHour, r.byHour.map((_, h) => hourLabel(h)), { every: 6, title: "Plays by hour of the day" })}
        </figure>
        <figure class="rw-chart">
          <figcaption class="small muted">By day of the week · most on ${esc(WEEKDAY_NAMES[topWeekday] ?? "")}s</figcaption>
          ${bars(r.byWeekday, WEEKDAYS, { title: "Plays by day of the week" })}
        </figure>
      </div>
    </section>`;
}

function highlights(r: Rewind): string {
  const items: string[] = [];
  if (r.topDay) {
    items.push(`
      <div class="rw-highlight">
        <div class="small upper muted">Your biggest day</div>
        <div class="rw-highlight-value">${esc(longDate(r.topDay.date))}</div>
        <div class="muted small">${plural(r.topDay.plays, "play")}</div>
      </div>`);
  }
  if (r.firstPlay) {
    const range = RANGES.find((x) => x.id === r.range);
    items.push(`
      <button class="rw-highlight rw-first" data-action="play-track" data-id="${r.firstPlay.track.id}" title="Play ${esc(r.firstPlay.track.title)}">
        ${trackArt(r.firstPlay.track, "rw-track-art")}
        <span>
          <span class="small upper muted">The first song ${esc(range?.phrase ?? "")}</span>
          <span class="rw-highlight-value">${esc(r.firstPlay.track.title)}</span>
          <span class="muted small">${esc(r.firstPlay.track.artist || "Unknown artist")} · ${esc(new Date(r.firstPlay.at).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" }))}</span>
        </span>
      </button>`);
  }
  return items.length ? `<section class="rw-highlights">${items.join("")}</section>` : "";
}

function timeline(r: Rewind): string {
  if (r.timeline.length < 2 || r.totals.plays === 0) return "";
  const labels = timelineLabels(r);
  const every = Math.max(1, Math.ceil(r.timeline.length / 7));
  return `
    <section class="rw-section" aria-label="Over time">
      <h2>${r.timelineUnit === "day" ? "Day by day" : "Month by month"}</h2>
      <figure class="rw-chart wide">
        ${bars(
          r.timeline.map((p) => p.plays),
          labels,
          { every, title: r.timelineUnit === "day" ? "Plays per day" : "Plays per month" },
        )}
      </figure>
    </section>`;
}

export function renderRewind(state: AppState): string {
  const { range, data, loading, error } = state.rewind;
  const r = data[range];
  const phrase = RANGES.find((x) => x.id === range)?.phrase ?? "";
  const head = `
    <header class="view-head rw-head">
      <div>
        <h1>Your Rewind</h1>
        <p class="muted">Your listening ${esc(phrase)} — only you can see this</p>
      </div>
      <div class="head-actions">
        <button class="btn" data-action="rw-refresh" title="Refresh">${icon("refresh")}<span>Refresh</span></button>
      </div>
    </header>
    <div class="dsc-filters rw-ranges" role="tablist" aria-label="Period">
      ${RANGES.map(
        (x) => `<button class="chip${x.id === range ? " active" : ""}" role="tab" aria-selected="${x.id === range}" data-action="rw-range" data-range="${x.id}">${esc(x.label)}</button>`,
      ).join("")}
    </div>`;
  if (!r) {
    return `${head}${
      error
        ? `<div class="empty"><h2>Rewind is not available</h2><p class="muted">${esc(error)}</p></div>`
        : `<div class="dsc-loading"><span class="spinner"></span><span class="muted">${loading ? "Adding it all up…" : ""}</span></div>`
    }`;
  }
  if (r.totals.plays === 0) {
    return `${head}
      <div class="empty">
        <h2>Nothing played ${esc(phrase)}</h2>
        <p class="muted">Play some music and your Rewind fills up: your top songs, artists and genres, and when you listen.</p>
        ${range !== "all" ? `<button class="btn" data-action="rw-range" data-range="all">See all time</button>` : ""}
      </div>`;
  }
  return `${head}
    ${totals(r)}
    ${topArtists(r)}
    ${topTracks(r)}
    ${topGenres(r)}
    ${highlights(r)}
    ${whenYouListen(r)}
    ${timeline(r)}`;
}

/** Discover's card: the last 4 weeks in a line, opening the page. Null while nothing is known. */
export function rewindTeaser(state: AppState): string {
  const r = state.rewind.data["4w"];
  if (!r || r.totals.plays === 0) return "";
  const artist = r.topArtists[0];
  const track = r.topTracks[0]?.track;
  return `
    <button class="rw-teaser" data-action="set-view" data-view="rewind" aria-label="Open your Rewind">
      <span class="rw-teaser-art">${track ? trackArt(track, "rw-track-art") : icon("insights")}</span>
      <span class="rw-teaser-text">
        <span class="small upper">Your Rewind · last 4 weeks</span>
        <span class="rw-teaser-title">${fmt(r.totals.minutes)} minutes, ${plural(r.totals.plays, "play")}</span>
        <span class="small">${artist ? `Top artist: ${esc(artist.name)}` : ""}${artist && track ? " · " : ""}${track ? `Top song: ${esc(track.title)}` : ""}</span>
      </span>
      <span class="rw-teaser-go">${icon("chevronRight")}</span>
    </button>`;
}
