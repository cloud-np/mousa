/**
 * Moving songs in a list, as in Spotify: the queue drawer's upcoming ones and a playlist's. A
 * finger drags by the grip (anywhere else on the row it scrolls the list, and a long press opens
 * the song's menu); a mouse drags the whole row, once it has moved a few pixels — a click still
 * plays the song. A line shows where it will land.
 *
 * Letting go moves the row there at once and sends the move; the server's answer then redraws
 * the list. While a row is held the caller is told (`hold`), so that it does not redraw: that
 * would pull the row from under the pointer.
 */
export interface RowDragOptions {
  /** the element the rows are in, which outlives every redraw of them */
  host: HTMLElement;
  /** the rows that move among themselves */
  rows: string;
  /** what scrolls when a row is held near its edge */
  scroller: () => HTMLElement | null;
  /** a row is held, or the move is still on its way: keep the list as it is */
  hold?: (held: boolean) => void;
  /** Send the move: `row` goes in front of `before` (null: to the end). */
  send: (row: HTMLElement, before: HTMLElement | null) => Promise<unknown>;
}

/** How far a mouse press on a row travels before it is a drag, not a click. */
const THRESHOLD_PX = 6;
/** Near the top or bottom of the list, it scrolls by itself, this much per frame. */
const EDGE_PX = 48;
const SCROLL_STEP_PX = 14;

export function installRowDrag({ host, rows: selector, scroller, hold = () => undefined, send }: RowDragOptions): void {
  let press: { row: HTMLElement; pointerId: number; x: number; y: number; dragging: boolean } | null = null;
  let lastY = 0;
  let scrolling = 0;
  let swallowClick = false;

  const rows = () => [...host.querySelectorAll<HTMLElement>(selector)];

  /**
   * Where a drop at `y` goes: in front of the first row whose middle is below it, else after
   * the last. Null when the row would stay where it is.
   */
  const dropAt = (y: number, held: HTMLElement) => {
    const all = rows();
    const from = all.indexOf(held);
    let to = all.findIndex((row) => {
      const rect = row.getBoundingClientRect();
      return y < rect.top + rect.height / 2;
    });
    if (to === -1) to = all.length;
    if (from === -1 || to === from || to === from + 1) return null;
    const anchor = (to < all.length ? all[to] : all.at(-1)) as HTMLElement;
    return { anchor, after: to === all.length, before: to < all.length ? anchor : null };
  };

  const clearMarks = () => host.querySelectorAll(".drop-before, .drop-after").forEach((el) => el.classList.remove("drop-before", "drop-after"));

  const mark = () => {
    clearMarks();
    if (!press?.dragging) return;
    const spot = dropAt(lastY, press.row);
    spot?.anchor.classList.add(spot.after ? "drop-after" : "drop-before");
  };

  const stopScrolling = () => {
    if (scrolling) cancelAnimationFrame(scrolling);
    scrolling = 0;
  };

  /** Held near an edge of the list: it scrolls that way (and the line follows) until moved off it. */
  const followEdge = () => {
    const body = scroller();
    if (!body || !press?.dragging) return stopScrolling();
    const rect = body.getBoundingClientRect();
    const step = lastY < rect.top + EDGE_PX ? -SCROLL_STEP_PX : lastY > rect.bottom - EDGE_PX ? SCROLL_STEP_PX : 0;
    if (step === 0) return stopScrolling();
    if (scrolling) return;
    const tick = () => {
      body.scrollTop += step;
      mark();
      scrolling = requestAnimationFrame(tick);
    };
    scrolling = requestAnimationFrame(tick);
  };

  const begin = () => {
    if (!press) return;
    press.dragging = true;
    hold(true);
    press.row.classList.add("dragging");
    document.body.classList.add("queue-dragging");
    // the moves go on arriving off the list; the click it ends in lands on the host, not the row
    try {
      host.setPointerCapture(press.pointerId);
    } catch {
      /* the pointer is already gone: pointerup / cancel ends it */
    }
  };

  const finish = (drop: boolean) => {
    if (!press) return;
    const { row, dragging } = press;
    const spot = drop && dragging ? dropAt(lastY, row) : null;
    press = null;
    stopScrolling();
    clearMarks();
    if (!dragging) return;
    swallowClick = true;
    window.setTimeout(() => (swallowClick = false), 0);
    row.classList.remove("dragging");
    document.body.classList.remove("queue-dragging");
    if (!spot) {
      hold(false);
      return;
    }
    // in its new place at once; the lists are drawn from the server's answer once it is in
    if (spot.after) spot.anchor.after(row);
    else spot.anchor.before(row);
    void send(row, spot.before).finally(() => hold(false));
  };

  host.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || press) return;
    const target = event.target as Element;
    const row = target.closest<HTMLElement>(selector);
    if (!row) return;
    const grip = !!target.closest(".queue-grip");
    // a finger only by the grip; the row's own buttons (remove) are not handles
    if (!grip && (event.pointerType !== "mouse" || target.closest("button:not(.row-play)"))) return;
    press = { row, pointerId: event.pointerId, x: event.clientX, y: event.clientY, dragging: false };
    lastY = event.clientY;
    if (grip) {
      event.preventDefault();
      begin();
      mark();
    }
  });

  document.addEventListener("pointermove", (event) => {
    if (!press || event.pointerId !== press.pointerId) return;
    lastY = event.clientY;
    if (!press.dragging) {
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < THRESHOLD_PX) return;
      begin();
    }
    mark();
    followEdge();
  });
  document.addEventListener("pointerup", (event) => {
    if (press && event.pointerId === press.pointerId) finish(true);
  });
  document.addEventListener("pointercancel", (event) => {
    if (press && event.pointerId === press.pointerId) finish(false);
  });
  // Escape puts it back
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !press?.dragging) return;
      event.stopImmediatePropagation();
      finish(false);
    },
    true,
  );
  // a dragged row's cover is not an image to drag out of the page
  host.addEventListener("dragstart", (event) => event.preventDefault());
  host.addEventListener(
    "click",
    (event) => {
      if (!swallowClick) return;
      swallowClick = false;
      event.stopPropagation();
      event.preventDefault();
    },
    true,
  );
}
