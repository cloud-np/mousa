/**
 * Where a floating panel goes (the context menus, menu.ts): the spot asked for, flipped to the
 * other side where there is no room, and always MARGIN px inside the viewport.
 */

export interface Size {
  width: number;
  height: number;
}

export interface Box extends Size {
  left: number;
  top: number;
}

export interface Spot {
  left: number;
  top: number;
}

const MARGIN = 8;

function clamp(left: number, top: number, size: Size, viewport: Size): Spot {
  return {
    left: Math.max(MARGIN, Math.min(left, viewport.width - size.width - MARGIN)),
    top: Math.max(MARGIN, Math.min(top, viewport.height - size.height - MARGIN)),
  };
}

/** At a point (a right-click): down and to the right of it, or up / to the left where it would not fit. */
export function placeAtPoint(x: number, y: number, size: Size, viewport: Size): Spot {
  const left = x + size.width + MARGIN > viewport.width ? x - size.width : x;
  const top = y + size.height + MARGIN > viewport.height ? y - size.height : y;
  return clamp(left, top, size, viewport);
}

/** Under a button (a "⋯"), right edges lined up; above it when there is no room below. */
export function placeUnder(anchor: Box, size: Size, viewport: Size): Spot {
  const below = anchor.top + anchor.height + 4;
  const top = below + size.height + MARGIN > viewport.height ? anchor.top - 4 - size.height : below;
  return clamp(anchor.left + anchor.width - size.width, top, size, viewport);
}

/**
 * Beside an item of a menu (a submenu): to the right of that menu, overlapping it a little,
 * or to its left when there is no room; level with the item (`inset`: the panel's padding,
 * so the first entries line up).
 */
export function placeBeside(item: Box, menu: Box, size: Size, viewport: Size, inset = 4): Spot {
  const right = menu.left + menu.width - 2;
  const left = right + size.width + MARGIN > viewport.width ? menu.left - size.width + 2 : right;
  return clamp(left, item.top - inset, size, viewport);
}
