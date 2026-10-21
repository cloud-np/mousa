/**
 * Installable app: register the service worker that keeps the app shell available.
 *
 * Service workers only exist in secure contexts (https, or localhost). Over plain
 * http://100.x… the app simply runs without one — nothing here may fail loudly.
 */
export function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  const register = () => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => undefined);
  };
  // after the first load, so it never competes with the app's own requests
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
}
