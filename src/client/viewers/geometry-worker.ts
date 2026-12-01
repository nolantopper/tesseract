import geometryWorkerUrl from './geometry.worker?worker&url';
import { embeddedParserWorker } from '../backend';
import type { GeometryTask, GeometryResponse } from './geometry.worker';
import type { GlbDrill, GlbDrillTarget } from './gltf-geometry-edits';

export async function drillGlbInWorker(
  source: ArrayBuffer,
  target: GlbDrillTarget,
  drill: GlbDrill,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const { bytes } = await runGeometryTask(source, { kind: 'glb-drill', target, drill }, signal);
  if (!bytes) throw new Error('Geometry worker returned no GLB data.');
  return bytes;
}

export async function runGeometryTask(
  source: ArrayBuffer,
  task: GeometryTask,
  signal?: AbortSignal,
): Promise<GeometryResponse> {
  const timeout = AbortSignal.timeout(20_000);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  active.throwIfAborted();
  const worker = await embeddedParserWorker(geometryWorkerUrl, active);
  let cancel: (() => void) | undefined;
  try {
    active.throwIfAborted();
    return await new Promise<GeometryResponse>((resolve, reject) => {
      cancel = () => reject(active.reason);
      active.addEventListener('abort', cancel, { once: true });
      worker.onmessage = ({ data }: MessageEvent<GeometryResponse>) => {
        if (data.error) reject(new Error(data.error));
        else if (data.bytes || data.report) resolve(data);
        else reject(new Error('Geometry editing failed.'));
      };
      worker.onerror = () => reject(new Error('Geometry worker could not run.'));
      worker.postMessage(
        { source, task },
        task.kind === 'stl-boolean' ? [source, task.operand] : [source],
      );
    });
  } finally {
    if (cancel) active.removeEventListener('abort', cancel);
    worker.terminate();
  }
}
