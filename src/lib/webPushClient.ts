/**
 * Browser side of push notifications (#199): whether this device can turn them
 * on, and the subscribe/unsubscribe calls behind the dashboard toggle. The
 * service worker that shows them is public/sw.js; the Worker side is
 * src/lib/pushNotifications.ts.
 */

/** Running as the home-screen app rather than in a browser tab. */
export function isInstalledApp(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return window.matchMedia?.('(display-mode: standalone)').matches || nav.standalone === true;
}

/** iPhone, iPod or iPad, including iPads that report a desktop Mac user agent. */
export function isAppleMobile(nav: Pick<Navigator, 'userAgent' | 'maxTouchPoints'>): boolean {
  return /iphone|ipad|ipod/i.test(nav.userAgent) || (/macintosh/i.test(nav.userAgent) && nav.maxTouchPoints > 1);
}

/**
 * `ready`: the toggle can work. `install-first`: an iPhone or iPad in Safari,
 * where push exists only for home-screen apps (iOS 16.4+). `unsupported`: this
 * browser has no Web Push at all.
 */
export type PushSupport = 'ready' | 'install-first' | 'unsupported';

export function pushSupport(): PushSupport {
  if (typeof window === 'undefined') return 'unsupported';
  if (isAppleMobile(navigator) && !isInstalledApp()) return 'install-first';
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
  return 'ready';
}

/** The VAPID public key arrives as unpadded base64url; `pushManager.subscribe` wants bytes. */
export function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

/**
 * This device's current subscription. Uses `getRegistration` rather than
 * `ready`, which never settles when no worker is registered.
 */
export async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration('/');
  return (await registration?.pushManager?.getSubscription()) ?? null;
}

type Post = (path: string, body: unknown) => Promise<Response>;

/**
 * Subscribes this device with `publicKey` and stores it for the signed-in
 * client. Call only after permission is granted. If the server refuses or cannot
 * be reached, the browser subscription is undone so the toggle and the database agree.
 */
export async function subscribeDevice(publicKey: string, post: Post): Promise<void> {
  const registration = await navigator.serviceWorker.ready;
  const options = { userVisibleOnly: true, applicationServerKey: base64UrlToBytes(publicKey) };
  let subscription: PushSubscription;
  try {
    subscription = await registration.pushManager.subscribe(options);
  } catch (error) {
    // A subscription made with an earlier key pair blocks a new one; replace it.
    if (!(error instanceof DOMException && error.name === 'InvalidStateError')) throw error;
    await (await registration.pushManager.getSubscription())?.unsubscribe();
    subscription = await registration.pushManager.subscribe(options);
  }
  try {
    const response = await post('/api/push/subscribe', subscription.toJSON());
    if (!response.ok) throw new Error(`Subscribe answered ${response.status}`);
  } catch (error) {
    await subscription.unsubscribe().catch(() => {});
    throw error;
  }
}

/** Whether notices for the signed-in client reach this device. Throws if the server cannot say. */
export async function deviceIsOn(post: Post): Promise<boolean> {
  const subscription = await currentSubscription();
  if (!subscription) return false;
  const response = await post('/api/push/device', { endpoint: subscription.endpoint });
  if (!response.ok) throw new Error(`Device check answered ${response.status}`);
  return (await response.json() as { stored: boolean }).stored;
}

/**
 * Stops notices on this device at sign-out, even with an expired session or no
 * connection. A row the server could not remove goes at its next failed push.
 */
export async function forgetDevice(post: Post): Promise<void> {
  const subscription = await currentSubscription();
  if (!subscription) return;
  const removed = post('/api/push/unsubscribe', { endpoint: subscription.endpoint }).catch(() => {});
  await Promise.race([removed, new Promise((resolve) => setTimeout(resolve, 2000))]);
  await subscription.unsubscribe();
}

/** Removes this device's row, then its browser subscription. Throws, leaving both, if the server refuses. */
export async function unsubscribeDevice(subscription: PushSubscription, post: Post): Promise<void> {
  const response = await post('/api/push/unsubscribe', { endpoint: subscription.endpoint });
  if (!response.ok) throw new Error(`Unsubscribe answered ${response.status}`);
  await subscription.unsubscribe();
}
