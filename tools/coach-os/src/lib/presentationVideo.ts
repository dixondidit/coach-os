import type { RTKSelf } from '@cloudflare/realtimekit';

type Camera = Pick<RTKSelf, 'roomJoined' | 'videoEnabled' | 'rawVideoTrack' | 'getCurrentDevices' | 'setDevice' | 'enableVideo' | 'disableVideo'>;

/**
 * RealtimeKit ignores enableVideo(track) while video is already enabled. Keep
 * one queue for presenting and returning to camera, even if Hide arrives in
 * the middle of enableVideo. Never change the microphone or camera preference
 * to a canvas device.
 */
export function presentationVideo(camera: Camera) {
  let queue = Promise.resolve();
  let original: { on: boolean; device?: MediaDeviceInfo } | null = null;
  let request = 0;

  return (track: MediaStreamTrack | null, restore = true) => {
    const id = ++request;
    const change = queue.then(async () => {
      if (id !== request) return;
      if (track) {
        if (!camera.roomJoined || track.readyState !== 'live') throw new Error('Video is unavailable');
        if (camera.videoEnabled && camera.rawVideoTrack === track) return;
        original ??= { on: camera.videoEnabled, device: camera.getCurrentDevices().video };
      } else if (!original) return;

      if (camera.videoEnabled) await camera.disableVideo();
      if (id !== request) return;
      if (track) {
        if (!camera.roomJoined || track.readyState !== 'live') throw new Error('Video is unavailable');
        await camera.enableVideo(track);
        // A permission or publish failure can resolve with video still off.
        if (id === request && (!camera.videoEnabled || camera.rawVideoTrack !== track)) {
          throw new Error('The call could not send the demo');
        }
      } else if (original) {
        try {
          if (!restore || !camera.roomJoined) return;
          // A canvas can clear the SDK's current device. Restore the choice
          // even for a muted camera, without opening it.
          if (original.device) await camera.setDevice(original.device);
          if (!original.on || !camera.roomJoined || id !== request) return;
          await camera.enableVideo();
          if (!camera.videoEnabled) throw new Error('Camera did not restart');
        } finally {
          // If hangup occurred mid-restart, let the queued stop turn it off.
          if (id === request) original = null;
        }
      }
    });
    queue = change.catch(() => {});
    return change;
  };
}

/** Copy only the rig and the transparent drawing layer. In particular, the
 * client tile, other call controls and coach notes never enter this canvas. */
export function composeDemo(
  output: HTMLCanvasElement,
  rig: HTMLCanvasElement,
  ink: () => HTMLCanvasElement | null,
  ready: () => void,
  failed: () => void,
) {
  const context = output.getContext('2d', { alpha: false });
  let frame = 0;
  let last = -Infinity;

  // The viewer schedules its next animation frame before this loop starts.
  // Copy immediately after its WebGL draw, before the browser clears the buffer.
  const paint = (now: number) => {
    if (now - last >= 1000 / 30 - 1 && rig.width && rig.height && rig.offsetWidth && !document.hidden) {
      try {
        if (!context) throw new Error('Canvas unavailable');
        const scale = Math.min(1, 1280 / Math.max(rig.width, rig.height));
        const width = 2 * Math.ceil(rig.width * scale / 2);
        const height = 2 * Math.ceil(rig.height * scale / 2);
        if (output.width !== width) output.width = width;
        if (output.height !== height) output.height = height;
        context.drawImage(rig, 0, 0, width, height);
        const layer = ink();
        if (layer?.width && layer.height) context.drawImage(layer, 0, 0, width, height);
        if (last === -Infinity) ready();
        last = now;
      } catch {
        failed();
        return;
      }
    }
    frame = requestAnimationFrame(paint);
  };
  frame = requestAnimationFrame(paint);
  return () => cancelAnimationFrame(frame);
}
