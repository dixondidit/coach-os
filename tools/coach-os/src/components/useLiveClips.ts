import { useEffect, useRef, useState, type RefObject } from 'react';
import { useRealtimeKitMeeting, type RTKParticipant } from '@cloudflare/realtimekit-react';
import {
  CLIP_LEASE_MS, CLIP_PING_MS, CLIP_REQUEST_MS, readClipMessage, sendClipMessage,
} from '../../../../src/lib/liveClipConsent';
import { captureClips, emptyCapture, type Clip } from '../lib/liveClips';

export type ClipReview = { clips: Clip[]; note: string };
type Actions = {
  ask: () => void;
  erase: () => void;
  mark: () => void;
  record: (kind: 'set' | 'demo') => void;
  finish: () => Promise<ClipReview | null>;
};

export function useLiveClips(client: RTKParticipant | null, video: HTMLVideoElement | null, joinedAt: RefObject<number>) {
  const { meeting } = useRealtimeKitMeeting();
  const actions = useRef<Actions | null>(null);
  const [phase, setPhase] = useState<'off' | 'asking' | 'on' | 'finishing'>('off');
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
    let confirm: ((ok: boolean) => void) | null = null;

    const renew = (ms: number) => {
      expiry = Date.now() + ms;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => stop('Clip permission expired. Clips erased.'), ms);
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
      void sendClipMessage(participants, id, status);
    };
    const receive = (event: unknown) => {
      const message = readClipMessage(event, client.id);
      if (!message || message.id !== id) return;
      if (message.action === 'off' || !valid()) return stop(capture ? 'Permission withdrawn. Clips erased.' : 'Clips declined.');
      if (confirm) {
        if (message.action === 'review') confirm(true);
        return;
      }
      if (message.action !== 'allow') return;
      renew(CLIP_LEASE_MS);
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
        stop('Clips unavailable. Check the client camera and ask again.');
      }
    };
    actions.current = {
      ask() {
        if (id) return;
        id = crypto.randomUUID();
        setState(emptyCapture);
        setPhase('asking');
        renew(CLIP_REQUEST_MS);
        const request = id;
        void sendClipMessage(participants, id, 'ask').then(sent => {
          if (!sent && request === id) stop('Could not request permission. Try again.');
        });
      },
      erase,
      mark() { if (valid() && !confirm) capture?.mark(); },
      record(kind) { if (valid() && !confirm) capture?.record(kind); },
      async finish() {
        if (!capture || !valid()) {
          stop('');
          return null;
        }
        // Stop sampling immediately. Only hand off to review if the same
        // client confirms their grant before teardown. Bound the wait so a
        // missing peer or a broken encoder can never strand the live session.
        setPhase('finishing');
        window.clearInterval(ping);
        const request = id;
        const confirmed = new Promise<boolean>(resolve => { confirm = resolve; });
        const recording = capture.finish();
        renew(2500);
        void sendClipMessage(participants, id, 'finish');
        const [ok, clips] = await Promise.all([confirmed, recording]);
        const keep = ok && request === id;
        stop('');
        if (!keep) return { clips: [], note: 'Clip permission could not be confirmed at the end. Clips erased.' };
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
