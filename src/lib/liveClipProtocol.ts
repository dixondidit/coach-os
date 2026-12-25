// Only control messages cross the 1:1 call. Each coach activation has a new id.
// The client echoes the coach's send time when the indicator is visible.
// This bounds the lease even for delayed replies, without comparing clocks.
// Verbal consent happens outside the app.
export const CLIP_MESSAGE = 'private-clips';
export const CLIP_PING_MS = 2_000;
export const CLIP_LEASE_MS = 7_000;
export const CLIP_REVIEW_MINUTES = 10;

const actions = ['enable', 'indicator-on', 'buffer', 'set', 'demo', 'off', 'finish', 'review'] as const;
export type ClipAction = typeof actions[number];
export type ClipMessage = { id: string; action: ClipAction; sentAt: number };

export function readClipMessage(event: unknown, peerId: string): ClipMessage | null {
  if (!event || typeof event !== 'object') return null;
  const message = event as { type?: unknown; peerId?: unknown; payload?: Partial<ClipMessage> };
  if (message.type !== CLIP_MESSAGE || !peerId || message.peerId !== peerId) return null;
  const { id, action, sentAt } = message.payload ?? {};
  if (typeof id !== 'string' || !id || id.length > 64 || !action || !actions.includes(action)) return null;
  if (typeof sentAt !== 'number' || !Number.isSafeInteger(sentAt)) return null;
  return { id, action, sentAt };
}

// RealtimeKit can throw synchronously at the broadcast rate limit.
export async function sendClipMessage(
  participants: { broadcastMessage(type: string, payload: ClipMessage): Promise<void> },
  id: string, action: ClipAction, sentAt = Date.now(),
) {
  const payload = { id, action, sentAt };
  try {
    await participants.broadcastMessage(CLIP_MESSAGE, payload);
    return true;
  } catch {
    // Call controls share a five-per-second limit. A burst of rep counts
    // just before End should not cost the coach the entire review, or hide
    // from the client that a set started or clips stopped. The client drops
    // a late repeat by its send time.
    if (action !== 'enable' && action !== 'indicator-on' && action !== 'buffer') {
      await new Promise(resolve => window.setTimeout(resolve, 1100));
      try {
        await participants.broadcastMessage(CLIP_MESSAGE, payload);
        return true;
      } catch { /* no confirmation means no review */ }
    }
    return false;
  }
}
