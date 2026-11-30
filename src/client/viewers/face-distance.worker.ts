import { minimumFaceGap } from './face-distance';

self.onmessage = ({ data }: MessageEvent<[Float64Array, Float64Array]>) => {
  try {
    self.postMessage({ gap: minimumFaceGap(...data) });
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : 'Could not measure these faces.',
    });
  }
};
