/**
 * The keyboard and screen readers in dialogs: focus moves into an open one, Tab stays inside
 * it, and closing it puts focus back on what opened it. Every dialog is written into #modal by
 * whoever opens it (ui.ts, menu.ts, gifts.ts, …), so this watches #modal rather than each of them.
 */
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** The element had focus last while no dialog was open: a dialog's opener. */
let opener: HTMLElement | null = null;
/** What had focus inside the dialog, for one that redraws itself. */
let inside: string | null = null;
let wasOpen = false;
/** The last thing pressed was a key that moves focus (Tab, arrows, Enter), not the pointer. */
let byKeyboard = false;
let focusedByKeyboard = false;

/** Whether the focused control got there with the keyboard — a mouse click leaves focus behind on a button too. */
export function keyboardFocus(target: EventTarget | null): boolean {
  return focusedByKeyboard && target instanceof HTMLElement && target.closest("button, a[href], summary, [role='button'], [role='menuitem'], [role='tab']") !== null;
}

/** Something to find an element by after its place was drawn again. */
function keyOf(el: HTMLElement): string | null {
  if (el.id) return `#${CSS.escape(el.id)}`;
  const { action, id } = el.dataset;
  if (!action) return null;
  return `[data-action="${CSS.escape(action)}"]${id ? `[data-id="${CSS.escape(id)}"]` : ""}`;
}

function focusables(host: HTMLElement): HTMLElement[] {
  return [...host.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);
}

export function installDialogFocus(): void {
  const host = document.getElementById("modal");
  if (!host) return;
  const isOpen = () => host.classList.contains("open") && host.childElementCount > 0;

  document.addEventListener("pointerdown", () => (byKeyboard = false), true);
  document.addEventListener("keydown", (event) => (byKeyboard = event.key !== "Shift"), true);
  document.addEventListener("focusin", (event) => {
    const target = event.target as HTMLElement;
    focusedByKeyboard = byKeyboard;
    if (host.contains(target)) inside = keyOf(target);
    else if (!isOpen()) opener = target;
  });

  new MutationObserver(() => {
    const open = isOpen();
    if (open) {
      const card = host.querySelector<HTMLElement>('[role="dialog"]') ?? (host.firstElementChild as HTMLElement);
      card.setAttribute("aria-modal", "true");
      if (!host.contains(document.activeElement)) {
        // drawn again under the user: the same control; else the dialog itself, which reads out
        // its name (never a field: on a phone that would bring the keyboard up)
        const again = wasOpen && inside ? host.querySelector<HTMLElement>(inside) : null;
        if (!again) card.tabIndex = -1;
        (again ?? card).focus({ preventScroll: true });
      }
    } else if (wasOpen) {
      inside = null;
      const lost = !document.activeElement || document.activeElement === document.body;
      const key = opener && !opener.isConnected ? keyOf(opener) : null;
      const back = opener?.isConnected ? opener : key ? document.querySelector<HTMLElement>(key) : null;
      if (lost) back?.focus({ preventScroll: true });
    }
    wasOpen = open;
  }).observe(host, { childList: true, attributes: true, attributeFilter: ["class"] });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Tab" || event.defaultPrevented || !isOpen()) return;
    const items = focusables(host);
    const first = items[0];
    const last = items.at(-1);
    if (!first || !last) return;
    const at = document.activeElement;
    const outside = !host.contains(at);
    if (event.shiftKey ? outside || at === first || !items.includes(at as HTMLElement) : outside || at === last) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  });
}
