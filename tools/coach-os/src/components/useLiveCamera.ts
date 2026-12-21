import type { RTKSelf } from '@cloudflare/realtimekit';
import { useEffect, useRef, useState } from 'react';

// A requested input can fall back to a different device. Prefer the actual
// capture track. With video off, RealtimeKit reports the next selected source.
function cameraState(self: RTKSelf) {
  const current = self.getCurrentDevices().video;
  const track = self.videoEnabled ? self.rawVideoTrack : undefined;
  return {
    on: self.videoEnabled,
    id: track?.getSettings().deviceId || current?.deviceId || '',
    label: track?.label || current?.label || '',
  };
}

function cameraOptions(devices: MediaDeviceInfo[]) {
  return devices.map((device, index) => {
    const matches = devices.filter(other => other.label === device.label);
    // Keep the distinguishing part visible even when a long USB label clips.
    const name = device.label && matches.length > 1
      ? `${matches.indexOf(device) + 1} · ${device.label}`
      : device.label || `Camera ${index + 1}`;
    return { device, name };
  });
}

export function useLiveCamera(self: RTKSelf) {
  const [current, setCurrent] = useState(() => cameraState(self));
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [listFailed, setListFailed] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const changing = useRef(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let generation = 0;
    const update = () => setCurrent(cameraState(self));
    const refresh = async () => {
      const request = ++generation;
      update();
      try {
        const inputs = await self.getVideoDevices();
        if (request !== generation) return;
        const available = inputs.filter(input => input.deviceId);
        setDevices(available);
        // RealtimeKit can also return an empty list on enumeration failure.
        setListFailed(!available.length);
        update();
      } catch {
        if (request === generation) setListFailed(true);
      }
    };
    void refresh();
    self.on('deviceListUpdate', refresh);
    self.on('deviceUpdate', update);
    self.on('videoUpdate', refresh);
    return () => {
      generation++;
      self.off('deviceListUpdate', refresh);
      self.off('deviceUpdate', update);
      self.off('videoUpdate', refresh);
    };
  }, [self, retry]);

  // Serialize the button, C shortcut and picker. Changing the source while
  // muted must never start video. setDevice remembers the choice across calls.
  const change = async (device?: MediaDeviceInfo) => {
    if (changing.current) return;
    changing.current = true;
    setPending(true);
    setError('');
    const wasOn = self.videoEnabled;
    const previous = self.getCurrentDevices().video;
    try {
      if (device) {
        await self.setDevice(device);
        // The SDK can resolve even when the new track failed to open.
        if (self.videoEnabled !== wasOn || cameraState(self).id !== device.deviceId) {
          throw new Error('Camera unavailable');
        }
      } else {
        await (wasOn ? self.disableVideo() : self.enableVideo());
        if (self.videoEnabled === wasOn) throw new Error('Camera did not change');
      }
    } catch {
      // A failed capture can leave the camera off and the unusable ID saved.
      // Restore the prior selection without turning the camera back on.
      if (device && previous && wasOn && !self.videoEnabled && self.roomJoined) {
        await self.setDevice(previous).catch(() => {});
      }
      setError(device
        ? `Could not switch to ${device.label || 'that camera'}.${self.videoEnabled ? '' : ' Camera is off.'}`
        : `Could not turn the camera ${wasOn ? 'off' : 'on'}.`);
    } finally {
      setCurrent(cameraState(self));
      changing.current = false;
      setPending(false);
    }
  };

  const options = cameraOptions(devices);
  const selected = options.find(option => option.device.deviceId === current.id);
  return {
    on: current.on, options, selected, pending, error, listFailed,
    label: selected?.name || current.label || (listFailed ? 'No cameras found' : 'Choose camera'),
    retry: () => setRetry(count => count + 1),
    toggle: () => change(),
    select: (id: string) => {
      const device = devices.find(input => input.deviceId === id);
      if (device) void change(device);
    },
  };
}
