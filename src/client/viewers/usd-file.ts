import type { Artifact } from '../../shared/types';
import { readAsset } from '../backend';
import type { UsdEdit } from './usd-edits';
import ModelWorker from './model.worker?worker&inline';

type EditResult =
  | { type: 'asset'; path: string; requestId: number }
  | { type?: undefined; bytes?: ArrayBuffer; error?: string };

export async function editUsdFile(
  original: Artifact,
  source: ArrayBuffer,
  usdEdit: UsdEdit,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const worker = new ModelWorker();
  let abort: () => void;
  try {
    return await new Promise<ArrayBuffer>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      worker.onerror = () => reject(new Error('The USD edit worker stopped.'));
      worker.onmessage = async ({ data }: MessageEvent<EditResult>) => {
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
        } else if (data.bytes instanceof ArrayBuffer) resolve(data.bytes);
        else reject(new Error(data.error ?? 'Couldn’t edit the USD layer.'));
      };
      const data = source.slice(0);
      worker.postMessage({ format: original.format.id, name: original.name, data, usdEdit }, [
        data,
      ]);
    });
  } finally {
    signal.removeEventListener('abort', abort!);
    worker.terminate();
  }
}
