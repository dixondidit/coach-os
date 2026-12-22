import { useEffect, useRef, useState } from 'react';
import { useRealtimeKitMeeting } from '@cloudflare/realtimekit-react';
import {
  CLIP_LEASE_MS, CLIP_REQUEST_MS, CLIP_REVIEW_MINUTES, readClipMessage, sendClipMessage,
} from '../../lib/liveClipConsent';

const indicators = {
  allow: 'Enabling clips…',
  buffer: 'Silent video buffer on',
  set: 'Recording your set without sound',
  demo: 'Recording coach video and voice · Silent buffer on',
};
type Status = 'ask' | keyof typeof indicators;

/** Stays visible even when the call controls fade or the stage goes fullscreen. */
export default function LiveClipConsent({ peerId }: { peerId: string }) {
  const { meeting } = useRealtimeKitMeeting();
  const [status, setStatus] = useState<Status | null>(null);
  const respond = useRef((_allow: boolean) => {});

  useEffect(() => {
    const { participants, self } = meeting;
    let id = '';
    let allowed = false;
    let expiry = 0;
    let timeout = 0;
    const clear = () => {
      window.clearTimeout(timeout);
      id = '';
      allowed = false;
      setStatus(null);
    };
    const stop = () => {
      if (id) void sendClipMessage(participants, id, 'off');
      clear();
    };
    const renew = (ms: number) => {
      window.clearTimeout(timeout);
      expiry = Date.now() + ms;
      timeout = window.setTimeout(stop, ms);
    };
    const acknowledge = () => {
      renew(CLIP_LEASE_MS);
      void sendClipMessage(participants, id, 'allow');
    };
    respond.current = (allow) => {
      if (!id || !allow || Date.now() >= expiry || !self.roomJoined) return stop();
      allowed = true;
      setStatus('allow');
      acknowledge();
    };
    const receive = (event: unknown) => {
      const message = readClipMessage(event, peerId);
      if (!message || !self.roomJoined) return;
      if (message.action === 'ask' && !id) {
        id = message.id;
        setStatus('ask');
        renew(CLIP_REQUEST_MS);
        return;
      }
      if (message.id !== id) {
        // A lost stop must be repeated if the coach still believes we opted in.
        if (['buffer', 'set', 'demo', 'finish'].includes(message.action)) {
          void sendClipMessage(participants, message.id, 'off');
        }
        return;
      }
      if (message.action === 'off') return clear();
      if (Date.now() >= expiry) return stop();
      if (!allowed) return;
      if (message.action === 'finish') {
        // Confirm the grant one last time before the coach leaves. A dropped
        // revoke, expired request or rejoin must never turn into a review.
        void sendClipMessage(participants, id, 'review');
        clear();
      } else if (message.action === 'buffer' || message.action === 'set' || message.action === 'demo') {
        setStatus(message.action);
        acknowledge();
      }
    };
    participants.on('broadcastedMessage', receive);
    self.on('roomLeft', stop);
    window.addEventListener('pagehide', stop);
    return () => {
      participants.off('broadcastedMessage', receive);
      self.off('roomLeft', stop);
      window.removeEventListener('pagehide', stop);
      stop();
    };
  }, [meeting, peerId]);

  if (!status) return null;
  if (status === 'ask') return (
    <section aria-label="Video clip permission" className="pointer-events-auto max-h-[65dvh] max-w-sm overflow-auto rounded-2xl bg-zinc-950 p-4 text-sm text-white shadow-lg ring-1 ring-white/40">
      <h2 className="mb-1 font-semibold">Allow private video clips this call?</h2>
      <p>Your coach can buffer 3 seconds of your video, save silent moments and sets, and record their own demos with voice. Clips exclude your mic. Call audio settings stay separate.</p>
      <p className="mt-2">Only your coach can review clips, in their browser for {CLIP_REVIEW_MINUTES} minutes after they end the call. You can stop and erase clips during the call.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className="min-h-11 rounded-full border border-white/50 px-4" onClick={() => respond.current(false)}>Decline</button>
        <button type="button" className="min-h-11 rounded-full bg-white px-4 font-semibold text-black" onClick={() => respond.current(true)}>Allow clips</button>
      </div>
    </section>
  );
  return (
    <div className="pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-2 rounded-xl bg-zinc-950/95 px-3 py-1 text-sm font-medium text-white ring-1 ring-white/40">
      <span role="status"><span className="text-red-400" aria-hidden>● </span>{indicators[status]}</span>
      <button type="button" className="min-h-11 rounded-full bg-white px-3 font-semibold text-black" onClick={() => respond.current(false)}>Stop and erase clips</button>
    </div>
  );
}
