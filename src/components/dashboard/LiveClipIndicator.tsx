import { useEffect, useRef, useState } from 'react';
import { useRealtimeKitMeeting, type RTKParticipant } from '@cloudflare/realtimekit-react';
import {
  CLIP_LEASE_MS, CLIP_REVIEW_MINUTES, readClipMessage, sendClipMessage,
} from '../../lib/liveClipProtocol';

const labels = {
  enable: 'Starting video buffer',
  buffer: 'Silent video buffer on',
  set: 'Recording your set without sound',
  demo: 'Recording coach video and voice · Silent buffer on',
};
type Indicator = { status: keyof typeof labels; acknowledge: () => void; stop: () => void };

export default function LiveClipIndicator({ peer, besidePreview }: { peer: RTKParticipant | null; besidePreview: boolean }) {
  const { meeting } = useRealtimeKitMeeting();
  const [indicator, setIndicator] = useState<Indicator | null>(null);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const dot = useRef<HTMLSpanElement>(null);
  // A duplicate enable must not reopen clips after a stop or reconnect.
  const closed = useRef(new Set<string>());

  useEffect(() => {
    if (!peer) return;
    const { participants, self } = meeting;
    let id = '';
    let expiry = 0;
    let timeout = 0;
    let lastPing = 0;
    let displayed = false;
    const clear = () => {
      window.clearTimeout(timeout);
      if (id) closed.current.add(id);
      id = '';
      expiry = 0;
      lastPing = 0;
      displayed = false;
      setOpen(false);
      setIndicator(null);
    };
    const stop = () => {
      if (id) void sendClipMessage(participants, id, 'off');
      clear();
    };
    const connected = () => {
      const peers = participants.joined.toArray();
      return self.roomJoined && peers.length === 1 && peers[0] === peer && self.videoEnabled && !document.hidden;
    };
    const visible = () => {
      const light = dot.current;
      if (!light || light.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return false;
      const rect = light.getBoundingClientRect();
      return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === light;
    };
    const receive = (event: unknown) => {
      const message = readClipMessage(event, peer.id);
      if (!message) return;
      const { action, sentAt } = message;
      if (action === 'indicator-on' || action === 'review') return;
      if (action === 'off') {
        closed.current.add(message.id);
        if (message.id === id) clear();
        return;
      }
      if (action === 'enable' && !id && !closed.current.has(message.id)) id = message.id;
      if (message.id !== id) {
        // Repeat a lost stop, including when the coach is about to end the call.
        void sendClipMessage(participants, message.id, 'off');
        return;
      }
      if (!connected() || (expiry && Date.now() >= expiry)) return stop();
      if (action === 'finish') {
        if (!displayed || !visible()) return stop();
        void sendClipMessage(participants, id, 'review');
        clear();
        return;
      }
      if (sentAt < lastPing) return;
      lastPing = sentAt;
      window.clearTimeout(timeout);
      expiry = Date.now() + CLIP_LEASE_MS;
      timeout = window.setTimeout(stop, CLIP_LEASE_MS);
      setIndicator({
        status: action, stop,
        acknowledge() {
          if (id !== message.id || sentAt !== lastPing) return;
          if (!connected() || Date.now() >= expiry || !visible()) return stop();
          displayed = true;
          void sendClipMessage(participants, id, 'indicator-on', sentAt);
        },
      });
    };
    const check = () => { if (id && !connected()) stop(); };
    participants.on('broadcastedMessage', receive);
    self.on('roomLeft', stop);
    self.on('videoUpdate', check);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pagehide', stop);
    return () => {
      participants.off('broadcastedMessage', receive);
      self.off('roomLeft', stop);
      self.off('videoUpdate', check);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('pagehide', stop);
      stop();
    };
  }, [meeting, peer]);

  useEffect(() => {
    if (!indicator) return;
    // Allow a paint after React commits the dot before reporting its presence.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(indicator.acknowledge); });
    return () => cancelAnimationFrame(frame);
  }, [indicator]);

  if (!indicator) return null;
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  return (
    <div
      className="pointer-events-none absolute inset-0 z-40 flex flex-col items-end gap-1 p-2"
      style={{ margin: 'env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)' }}
      onKeyDown={event => { if (open && event.key === 'Escape') close(); }}
    >
      <button
        ref={button}
        type="button"
        aria-label={`Private clips · ${labels[indicator.status]} · Details`}
        aria-expanded={open}
        className={`pointer-events-auto grid size-12 shrink-0 place-items-center rounded-full focus-visible:outline-2 focus-visible:outline-white ${besidePreview ? 'mr-12 landscape:mr-22' : ''}`}
        onClick={() => setOpen(!open)}
      >
        <span ref={dot} aria-hidden className="size-3.5 rounded-full bg-red-500 shadow-[0_0_0_4px_#0009] ring-2 ring-white" />
      </button>
      <span role="status" className="sr-only">{labels[indicator.status]}</span>
      {open && (
        <section aria-label="Private clip details" className="pointer-events-auto max-w-sm overflow-y-auto rounded-2xl bg-zinc-950 p-4 text-sm text-white shadow-lg ring-1 ring-white/40">
          <h2 className="font-semibold">{labels[indicator.status]}</h2>
          <p className="mt-2">Your coach can save moments from a 3-second silent buffer or record a silent set. Demos use only your coach’s camera and mic. Call audio settings stay separate.</p>
          <p className="mt-2">Clips stay in your coach’s tab for up to {CLIP_REVIEW_MINUTES} minutes after the call. They never appear in your recap.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className="min-h-11 rounded-full bg-zinc-50 px-4 font-semibold text-black" onClick={indicator.stop}>Stop and erase clips</button>
            <button type="button" className="min-h-11 rounded-full border border-white/50 px-4" onClick={close}>Close</button>
          </div>
        </section>
      )}
    </div>
  );
}
