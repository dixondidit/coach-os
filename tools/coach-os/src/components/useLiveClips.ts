import { useEffect, useRef, useState, type RefObject } from 'react';
import { useRealtimeKitMeeting, type RTKParticipant } from '@cloudflare/realtimekit-react';
import {
  CLIP_LEASE_MS, CLIP_PING_MS, readClipMessage, sendClipMessage,
} from '../../../../src/lib/liveClipProtocol';
import { captureClips, emptyCapture, type Clip } from '../lib/liveClips';

export type ClipReview = { clips: Clip[]; note: string };
type Actions = {
  enable: () => void;
  erase: () => void;
  mark: () => void;
  record: (kind: 'set' | 'demo') => void;
  finish: () => Promise<ClipReview | null>;
};

export function useLiveClips(client: RTKParticipant | null, video: HTMLVideoElement | null, joinedAt: RefObject<number>) {
  const { meeting } = useRealtimeKitMeeting();
  const actions = useRef<Actions | null>(null);
  const [phase, setPhase] = useState<'off' | 'enabling' | 'on' | 'finishing'>('off');
  const [state, setState] = useState(emptyCapture);

  useEffect(() => {
    if (!client || !video) return;
    const { participants, self } = meeting;
    let id = '';
    let capture: ReturnType<typeof captureClips> | null = null;
    let status: 'buffer' | 'set' | 'demo' = 'buffer';
    let expiry = 0;
    let timer = 0;
    let ping = 0;
    let lastPing = 0;
    let confirm: ((ok: boolean) => void) | null = null;
    const unavailable = 'Could not confirm the client indicator. Clips off.';

    const renew = (until: number) => {
      expiry = until;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => stop(capture
        ? 'Lost contact with the clip indicator. Clips erased.'
        : unavailable), expiry - Date.now());
    };
    const stop = (note: string) => {
      if (id) void sendClipMessage(participants, id, 'off');
      id = '';
      window.clearInterval(ping);
      window.clearTimeout(timer);
      confirm?.(false);
      confirm = null;
      capture?.discard();
      capture = null;
      status = 'buffer';
      setPhase('off');
      setState({ ...emptyCapture, note });
    };
    const erase = () => stop('Clips off. All clips erased.');
    const valid = () => {
      const peers = participants.joined.toArray();
      return id && self.roomJoined && peers.length === 1 && peers[0] === client && Date.now() < expiry;
    };
    const sendStatus = () => {
      if (!valid()) return erase();
      lastPing = Date.now();
      void sendClipMessage(participants, id, status, lastPing);
    };
    const receive = (event: unknown) => {
      const message = readClipMessage(event, client.id);
      if (!message || message.id !== id) return;
      if (message.action === 'off' || !valid()) return capture ? erase() : stop(unavailable);
      if (confirm) {
        if (message.action === 'review') confirm(true);
        return;
      }
      if (message.action !== 'indicator-on' || message.sentAt !== lastPing) return;
      renew(lastPing + CLIP_LEASE_MS);
      if (capture) return;
      try {
        capture = captureClips(video, client, self, joinedAt.current, next => {
          setState(next);
          if ((next.recording ?? 'buffer') !== status) {
            status = next.recording ?? 'buffer';
            sendStatus();
          }
        }, stop);
        setPhase('on');
        sendStatus();
        ping = window.setInterval(sendStatus, CLIP_PING_MS);
      } catch {
        stop('Clips unavailable. Check the client camera and try again.');
      }
    };
    actions.current = {
      enable() {
        if (id) return;
        id = crypto.randomUUID();
        setState(emptyCapture);
        setPhase('enabling');
        lastPing = Date.now();
        renew(lastPing + CLIP_LEASE_MS);
        if (!valid()) return erase();
        const request = id;
        void sendClipMessage(participants, id, 'enable', lastPing).then(sent => {
          if (!sent && request === id) stop('Could not start the client indicator. Try again.');
        });
      },
      erase,
      mark() { if (valid() && !confirm) capture?.mark(); },
      record(kind) { if (valid() && !confirm) capture?.record(kind); },
      async finish() {
        if (!capture || !valid() || !capture.hasClientVideo()) {
          stop('');
          return null;
        }
        // Stop sampling immediately. Require a final reply from the same
        // active indicator so a lost stop or disconnect cannot enable review.
        setPhase('finishing');
        window.clearInterval(ping);
        const request = id;
        const confirmed = new Promise<boolean>(resolve => { confirm = resolve; });
        const recording = capture.finish();
        renew(Math.min(expiry, Date.now() + 2500));
        void sendClipMessage(participants, id, 'finish');
        const [ok, clips] = await Promise.all([confirmed, recording]);
        // Sampling no longer watches for a camera change while the encoder drains.
        const keep = ok && request === id && valid() && capture?.hasClientVideo();
        stop('');
        if (!keep) return { clips: [], note: 'Clip status could not be confirmed at the end. Clips erased.' };
        return clips.length ? { clips, note: '' } : null;
      },
    };
    participants.on('broadcastedMessage', receive);
    self.on('roomLeft', erase);
    window.addEventListener('pagehide', erase);
    return () => {
      participants.off('broadcastedMessage', receive);
      self.off('roomLeft', erase);
      window.removeEventListener('pagehide', erase);
      actions.current = null;
      stop('');
    };
  }, [client, video, meeting, joinedAt]);

  return { phase, state, actions };
}

export type LiveClips = ReturnType<typeof useLiveClips>;
