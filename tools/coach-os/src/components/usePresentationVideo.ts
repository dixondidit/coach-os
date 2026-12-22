import type { RTKSelf } from '@cloudflare/realtimekit';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ShownMedia } from '../../../../src/lib/realtimeProtocol';
import { presentationVideo } from '../lib/presentationVideo';

export type Presentation = Extract<ShownMedia, { kind: 'anatomy' }>;

/** One outgoing track across motion changes. A selection is safe to announce
 * only when the first frame has been drawn and the SDK has accepted the track. */
export function usePresentationVideo(self: RTKSelf, ending: boolean) {
  const change = useMemo(() => presentationVideo(self), [self]);
  const pending = useRef<{ media: Presentation; ready: Promise<boolean>; finish: (ok: boolean) => void } | null>(null);
  const track = useRef<MediaStreamTrack | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState('');

  const select = useCallback((media: ShownMedia) => {
    pending.current?.finish(false);
    if (media) setError('');
    if (media?.kind === 'anatomy') {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      pending.current = { media, ready: promise, finish: resolve };
      return promise;
    }
    pending.current = null;
    const previous = track.current;
    track.current = null;
    if (previous) {
      setRestoring(true);
      void change(null).catch(() => setError('Could not restore your camera. Check the camera source.')).finally(() => {
        previous.stop();
        setRestoring(false);
      });
    }
    return null;
  }, [change]);

  const publish = useCallback(async (media: Presentation, output: HTMLCanvasElement) => {
    const selection = pending.current;
    if (selection?.media !== media) return;
    if (!track.current) track.current = output.captureStream(30).getVideoTracks()[0];
    if (!track.current) throw new Error('Canvas video is unavailable');
    await change(track.current);
    selection.finish(true);
  }, [change]);

  useEffect(() => {
    const end = () => {
      pending.current?.finish(false);
      pending.current = null;
      const previous = track.current;
      track.current = null;
      void change(null, false).catch(() => {}).finally(() => previous?.stop());
    };
    if (ending) end();
    return end;
  }, [change, ending]);

  return { pending, select, publish, restoring, error, setError };
}
