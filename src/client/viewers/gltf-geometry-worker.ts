import geometryWorkerUrl from './geometry.worker?worker&url';
import { embeddedParserWorker } from '../backend';
import type { GlbDrill, GlbDrillTarget } from './gltf-geometry-edits';

export async function drillGlbInWorker(
  source: ArrayBuffer,
  target: GlbDrillTarget,
  drill: GlbDrill,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const timeout = AbortSignal.timeout(20_000);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  active.throwIfAborted();
  const worker = await embeddedParserWorker(geometryWorkerUrl, active);
  let cancel: (() => void) | undefined;
  try {
    active.throwIfAborted();
    return await new Promise<ArrayBuffer>((resolve, reject) => {
      cancel = () => reject(active.reason);
      active.addEventListener('abort', cancel, { once: true });
      worker.onmessage = ({ data }: MessageEvent<{ bytes?: ArrayBuffer; error?: string }>) => {
        if (data.bytes) resolve(data.bytes);
        else reject(new Error(data.error ?? 'Geometry editing failed.'));
      };
      worker.onerror = () => reject(new Error('Geometry worker could not run.'));
      worker.postMessage({ source, target, drill });
    });
  } finally {
    if (cancel) active.removeEventListener('abort', cancel);
    worker.terminate();
  }
}
