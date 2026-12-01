import type { Artifact } from '../../shared/types';
import { readAsset } from '../backend';
import type { UsdEdit } from './usd-edits';
import type { StlEdit } from './stl-geometry-edits';
import type { usdSolidInput } from './usd-solid';
import ModelWorker from './model.worker?worker&inline';

type Materials = { paths: string[]; total: number };
type Solid = ReturnType<typeof usdSolidInput>;
type WorkerResult =
  | { type: 'asset'; path: string; requestId: number }
  | { type?: undefined; bytes?: ArrayBuffer; materials?: Materials; solid?: Solid; error?: string };

export function editUsdFile(
  original: Artifact,
  source: ArrayBuffer,
  usdEdit: UsdEdit,
  signal: AbortSignal,
) {
  return requestUsdFile(original, source, { usdEdit }, signal, (data) => data.bytes);
}

export function inspectUsdMaterials(original: Artifact, source: ArrayBuffer, signal: AbortSignal) {
  return requestUsdFile(original, source, { usdMaterials: true }, signal, (data) => data.materials);
}

export function readUsdSolidFile(
  original: Artifact,
  source: ArrayBuffer,
  primPath: string,
  signal: AbortSignal,
) {
  return requestUsdFile(original, source, { usdSolidPath: primPath }, signal, (data) => data.solid);
}

export async function editUsdSolidFile(
  original: Artifact,
  source: ArrayBuffer,
  primPath: string,
  edit: StlEdit,
  signal: AbortSignal,
) {
  const { runGeometryTask } = await import('./geometry-worker');
  const solid = await readUsdSolidFile(original, source, primPath, signal);
  const { bytes } = await runGeometryTask(solid.bytes, { kind: 'stl-edit', edit }, signal).catch(
    (error: unknown) => {
      if (error instanceof Error && error.message.startsWith('STL editing requires a closed'))
        throw new Error('Choose a closed, outward-facing USD triangle mesh.', { cause: error });
      throw error;
    },
  );
  if (!bytes) throw new Error('The geometry worker returned no mesh data.');
  return editUsdFile(original, source, { kind: 'replace_usd_solid', primPath, bytes }, signal);
}

async function requestUsdFile<T>(
  original: Artifact,
  source: ArrayBuffer,
  command: { usdEdit: UsdEdit } | { usdMaterials: true } | { usdSolidPath: string },
  signal: AbortSignal,
  result: (data: Extract<WorkerResult, { type?: undefined }>) => T | undefined,
): Promise<T> {
  signal.throwIfAborted();
  const worker = new ModelWorker();
  let abort: () => void;
  try {
    return await new Promise<T>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      worker.onerror = () => reject(new Error('The USD worker stopped.'));
      worker.onmessage = async ({ data }: MessageEvent<WorkerResult>) => {
        if (data.type === 'asset') {
          const { path, requestId } = data;
          try {
            const bytes = await readAsset(original, path, signal);
            if (!signal.aborted) worker.postMessage({ requestId, data: bytes }, [bytes]);
          } catch (error) {
            if (!signal.aborted)
              worker.postMessage({
                requestId,
                error: error instanceof Error ? error.message : 'Couldn’t load USD layer.',
              });
          }
        } else {
          const value = result(data);
          if (value !== undefined) resolve(value);
          else reject(new Error(data.error ?? 'Couldn’t process the USD layer.'));
        }
      };
      const data = source.slice(0);
      const transfer = [data];
      if ('usdEdit' in command && 'kind' in command.usdEdit) {
        if (command.usdEdit.kind === 'replace_usd_solid') transfer.push(command.usdEdit.bytes);
        if (command.usdEdit.kind === 'import_usd_asset')
          transfer.push(command.usdEdit.source.bytes);
      }
      worker.postMessage(
        { format: original.format.id, name: original.name, data, ...command },
        transfer,
      );
    });
  } finally {
    signal.removeEventListener('abort', abort!);
    worker.terminate();
  }
}
