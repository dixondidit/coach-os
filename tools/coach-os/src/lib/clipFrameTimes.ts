import { BlobSource, EncodedPacketSink, Input, MATROSKA, MP4, QTFF, WEBM } from 'mediabunny';

// MediaRecorder can vary frame spacing. Read presentation times without
// decoding another copy of the video or assuming a camera frame rate.
export async function clipFrameTimes(blob: Blob, signal: AbortSignal) {
  signal.throwIfAborted();
  const input = new Input({ source: new BlobSource(blob), formats: [WEBM, MATROSKA, MP4, QTFF] });
  const dispose = () => input.dispose();
  signal.addEventListener('abort', dispose);
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) return [];
    const sink = new EncodedPacketSink(track);
    // Packets sharing a timestamp are one seekable position.
    const times = new Set<number>();
    for await (const packet of sink.packets(undefined, undefined, { metadataOnly: true })) {
      times.add(packet.timestamp);
    }
    return [...times].sort((a, b) => a - b);
  } finally {
    signal.removeEventListener('abort', dispose);
    input.dispose();
  }
}
