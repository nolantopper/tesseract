import { ALL_FORMATS, BlobSource, EncodedPacketSink, Input } from 'mediabunny';

export async function readVideoFrameTimes(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  const blob = await response.blob();
  signal.throwIfAborted();
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('No video track is available.');
    const times = new Set<number>();
    let packets = 0;
    for await (const packet of new EncodedPacketSink(track).packets(undefined, undefined, {
      metadataOnly: true,
    })) {
      signal.throwIfAborted();
      if (++packets > 200_000) throw new Error('Video frame index exceeds the preview limit.');
      if (Number.isFinite(packet.timestamp) && packet.timestamp >= 0) times.add(packet.timestamp);
    }
    return [...times].sort((a, b) => a - b);
  } finally {
    input.dispose();
  }
}
