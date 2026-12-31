/**
 * Fills a touch screen when a client taps Join, so a call on an iPad opens
 * without Safari's tabs and toolbar. A computer keeps its window, and iPhone
 * Safari has no page fullscreen, so both join as before.
 */

/** Whether a call still wants the screen when a slow request settles. */
let wanted = false;

/**
 * Call it straight from the Join tap: browsers refuse fullscreen without one. A
 * refusal never affects the call. For a call in a dialog, pass an element
 * inside the open dialog, or the page is painted over it.
 */
export function enterCallFullscreen(screen: HTMLElement = document.documentElement): void {
  if (!document.fullscreenEnabled || document.fullscreenElement || navigator.maxTouchPoints < 1) return;
  wanted = true;
  void screen.requestFullscreen({ navigationUI: 'hide' })
    .then(() => { if (!wanted) exitCallFullscreen(); })
    .catch(() => {});
}

/** Gives the browser back when the call, or the attempt to join it, is over. */
export function exitCallFullscreen(): void {
  wanted = false;
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
}
