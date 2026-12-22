import assert from 'node:assert/strict';
import test from 'node:test';
import { presentationVideo } from '../tools/coach-os/src/lib/presentationVideo';

const track = () => ({ readyState: 'live' }) as MediaStreamTrack;

function setup(on: boolean) {
  const webcam = track();
  const selected = { deviceId: 'preferred' } as MediaDeviceInfo;
  const calls: string[] = [];
  const self = {
    roomJoined: true,
    videoEnabled: on,
    rawVideoTrack: webcam,
    getCurrentDevices: () => ({ video: selected } as ReturnType<import('@cloudflare/realtimekit').RTKSelf['getCurrentDevices']>),
    async setDevice(device: MediaDeviceInfo) { calls.push(device.deviceId); },
    async disableVideo() { calls.push('off'); self.videoEnabled = false; },
    async enableVideo(source?: MediaStreamTrack) {
      assert.equal(self.videoEnabled, false);
      calls.push(source ? 'demo' : 'camera');
      self.videoEnabled = true;
      self.rawVideoTrack = source ?? webcam;
    },
  };
  return { change: presentationVideo(self), self, calls, webcam };
}

test('presenting restores the camera source but only restarts a camera that was on', async () => {
  for (const on of [true, false]) {
    const { change, self, calls } = setup(on);
    const demo = track();
    await change(demo);
    await change(demo); // rejoin with the same live track
    assert.equal(self.rawVideoTrack, demo);
    await change(null);
    assert.equal(self.videoEnabled, on);
    assert.deepEqual(calls, on ? ['off', 'demo', 'off', 'preferred', 'camera'] : ['demo', 'off', 'preferred']);
  }
});

test('Hide during a slow publish waits for the custom track before restoring the camera', async () => {
  const { change, self, webcam } = setup(true);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const enable = self.enableVideo;
  self.enableVideo = async source => {
    if (source) { started.resolve(); await release.promise; }
    await enable(source);
  };
  const publishing = change(track());
  await started.promise;
  const hiding = change(null);
  release.resolve();
  await Promise.all([publishing, hiding]);
  assert.equal(self.rawVideoTrack, webcam);
});

test('a silent SDK failure is caught and ending a session skips camera recovery', async () => {
  const { change, self, calls } = setup(true);
  self.enableVideo = async () => {};
  await assert.rejects(change(track()), /could not send/);
  await change(null, false);
  assert.deepEqual(calls, ['off']);
});

test('ending during a slow restore turns off the camera that just restarted', async () => {
  const { change, self } = setup(true);
  await change(track());
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const enable = self.enableVideo;
  self.enableVideo = async () => {
    started.resolve();
    await release.promise;
    await enable();
  };
  const hiding = change(null);
  await started.promise;
  const ending = change(null, false);
  release.resolve();
  await Promise.all([hiding, ending]);
  assert.equal(self.videoEnabled, false);
});
