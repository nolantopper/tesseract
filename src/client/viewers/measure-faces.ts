import type { FaceMeasurement } from '../../shared/view';
import type { SurfaceGap } from './face-distance';
import DistanceWorker from './face-distance.worker?worker&inline';

export function measurementUnit(format: string): FaceMeasurement['unit'] {
  if (['step', 'iges'].includes(format)) return 'mm';
  if (['glb', 'gltf', 'sdf', 'urdf', 'dae'].includes(format)) return 'm';
  return 'model units';
}

export async function measureInWorker(
  first: Float64Array,
  second: Float64Array,
  signal: AbortSignal,
) {
  const active = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
  active.throwIfAborted();
  const worker = new DistanceWorker();
  let cancel: (() => void) | undefined;
  try {
    return await new Promise<SurfaceGap>((resolve, reject) => {
      cancel = () => reject(active.reason);
      active.addEventListener('abort', cancel, { once: true });
      worker.onerror = () => reject(new Error('The measurement worker could not run.'));
      worker.onmessage = ({ data }: MessageEvent<{ gap: SurfaceGap } | { error: string }>) => {
        if ('gap' in data) resolve(data.gap);
        else reject(new Error(data.error));
      };
      worker.postMessage([first, second], [first.buffer, second.buffer]);
    });
  } finally {
    if (cancel) active.removeEventListener('abort', cancel);
    worker.terminate();
  }
}
