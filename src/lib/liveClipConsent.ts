// Only control messages cross the 1:1 call. Every request has a fresh id.
// An "allow" also answers a periodic status ping. A lost stop message
// therefore expires the grant, and a lost connection can't enable review.
export const CLIP_MESSAGE = 'private-clips';
export const CLIP_REQUEST_MS = 45_000;
export const CLIP_PING_MS = 2_000;
export const CLIP_LEASE_MS = 7_000;
export const CLIP_REVIEW_MINUTES = 10;

const actions = ['ask', 'allow', 'buffer', 'set', 'demo', 'off', 'finish', 'review'] as const;
export type ClipAction = typeof actions[number];
export type ClipMessage = { id: string; action: ClipAction };

export function readClipMessage(event: unknown, peerId: string): ClipMessage | null {
  if (!event || typeof event !== 'object') return null;
  const message = event as { type?: unknown; peerId?: unknown; payload?: Partial<ClipMessage> };
  if (message.type !== CLIP_MESSAGE || !peerId || message.peerId !== peerId) return null;
  const { id, action } = message.payload ?? {};
  if (typeof id !== 'string' || !id || id.length > 64 || !action || !actions.includes(action)) return null;
  return { id, action };
}

// RealtimeKit can throw synchronously at the broadcast rate limit.
export async function sendClipMessage(
  participants: { broadcastMessage(type: string, payload: ClipMessage): Promise<void> },
  id: string, action: ClipAction,
) {
  try {
    await participants.broadcastMessage(CLIP_MESSAGE, { id, action });
    return true;
  } catch {
    // Call controls share a five-per-second limit. A burst of rep counts
    // just before End should not cost the coach the entire review.
    if (action === 'finish' || action === 'review') {
      await new Promise(resolve => window.setTimeout(resolve, 1100));
      try {
        await participants.broadcastMessage(CLIP_MESSAGE, { id, action });
        return true;
      } catch { /* no confirmation means no review */ }
    }
    return false;
  }
}
