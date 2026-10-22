/**
 * This device's identity for the player: a random id kept in localStorage (stable across
 * reloads and app restarts) and a readable name derived from the browser. The server uses it
 * to know which device plays the audio — exactly one at a time, Spotify Connect style — and
 * to list the devices playback can be moved to.
 */
import type { DeviceInfo } from "../../server/src/types.ts";

const KEY = "mousa.deviceId";
/** A name the user gave this device in the device list (else it is named after the browser). */
const NAME_KEY = "mousa.deviceName";
const MAX_NAME = 40;

function makeId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    // older Safari outside a secure context
    return `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  }
}

function loadId(): string {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored && /^[A-Za-z0-9_-]{8,64}$/.test(stored)) return stored;
    const id = makeId();
    localStorage.setItem(KEY, id);
    return id;
  } catch {
    // storage blocked: an id for this page's life
    return makeId();
  }
}

/** "iPhone", "Mac · Safari", "Linux · Firefox"… — what the device list and "Playing on" show. */
export function describeDevice(ua: string, standalone: boolean, touchMac = false): string {
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\/|FxiOS/.test(ua)
      ? "Firefox"
      : /OPR\/|Opera/.test(ua)
        ? "Opera"
        : /Chrome\/|CriOS/.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : "Browser";
  let os = "Computer";
  if (/iPhone/.test(ua)) os = "iPhone";
  else if (/iPad/.test(ua) || (touchMac && /Macintosh/.test(ua))) os = "iPad";
  else if (/Android/.test(ua)) os = /Mobile/.test(ua) ? "Android phone" : "Android tablet";
  else if (/CrOS/.test(ua)) os = "Chromebook";
  else if (/Macintosh|Mac OS X/.test(ua)) os = "Mac";
  else if (/Windows/.test(ua)) os = "Windows";
  else if (/Linux/.test(ua)) os = "Linux";
  const mobile = os === "iPhone" || os === "iPad" || os.startsWith("Android");
  // the installed app on a phone is just "iPhone"; a browser tab says which browser
  if (standalone && mobile) return os;
  return `${os} · ${standalone ? "app" : browser}`;
}

function isStandalone(): boolean {
  try {
    return (
      window.matchMedia?.("(display-mode: standalone)").matches === true ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true
    );
  } catch {
    return false;
  }
}

const touchMac = typeof navigator !== "undefined" && (navigator.maxTouchPoints ?? 0) > 1;

/** What the browser makes this device: "iPhone", "Linux · Chrome"… */
export const describedName =
  typeof navigator === "undefined" ? "Browser" : describeDevice(navigator.userAgent, isStandalone(), touchMac);

function loadName(): string | null {
  try {
    const stored = localStorage.getItem(NAME_KEY)?.trim();
    return stored ? stored.slice(0, MAX_NAME) : null;
  } catch {
    return null;
  }
}

export const thisDevice: DeviceInfo = {
  id: typeof window === "undefined" ? makeId() : loadId(),
  name: (typeof window === "undefined" ? null : loadName()) ?? describedName,
};

/**
 * A phone or tablet: iOS suspends it in the background unless it plays, so it lets its event
 * stream go there (live.ts) rather than stay listed as a device that could play.
 */
export const handheld =
  typeof navigator !== "undefined" && (/iPhone|iPad|iPod|Android/.test(navigator.userAgent) || (touchMac && /Macintosh/.test(navigator.userAgent)));

/**
 * Name this device (the device list's "Rename"); empty goes back to the browser's name. Kept in
 * localStorage, so it holds across reloads. Returns the name now in use.
 */
export function renameDevice(name: string): string {
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_NAME);
  try {
    if (clean && clean !== describedName) localStorage.setItem(NAME_KEY, clean);
    else localStorage.removeItem(NAME_KEY);
  } catch {
    /* storage blocked: the name holds for this page's life */
  }
  thisDevice.name = clean || describedName;
  return thisDevice.name;
}

/** The icon a device's name suggests: the list shows phones, tablets and computers apart. */
export function deviceKind(name: string): "phone" | "tablet" | "computer" {
  if (/iPad|tablet/i.test(name)) return "tablet";
  if (/iPhone|iPod|phone|Android|mobile/i.test(name)) return "phone";
  return "computer";
}

/** Whether this device is the one that plays, per `active` (a PlayerState's activeDevice). */
export function isThisDevice(active: DeviceInfo | null | undefined): boolean {
  return !!active && active.id === thisDevice.id;
}
