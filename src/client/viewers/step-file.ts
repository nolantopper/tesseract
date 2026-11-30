import type { Artifact } from '../../shared/types';
import { cadDecoder, embeddedParserWorker, readBytes } from '../backend';
import type { StepEdit } from './step-edits';
import cadWorkerUrl from './cad.worker?worker&url';

export async function editStepFile(
  artifact: Artifact,
  stepEdit: StepEdit,
  signal: AbortSignal,
  source?: ArrayBuffer,
): Promise<ArrayBuffer> {
  const [data, wasm] = await Promise.all([
    source?.slice(0) ?? readBytes(artifact, 8 * 1024 * 1024, false, signal),
    cadDecoder(signal, 'cad'),
  ]);
  const worker = await embeddedParserWorker(cadWorkerUrl, signal);
  try {
    return await new Promise<ArrayBuffer>((resolve, reject) => {
      const request = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
      const abort = () => reject(request.reason);
      if (request.aborted) return abort();
      request.addEventListener('abort', abort, { once: true });
      worker.onmessage = ({ data }) => {
        request.removeEventListener('abort', abort);
        if (data.bytes instanceof ArrayBuffer) resolve(data.bytes);
        else reject(new Error(data.error || 'Could not edit STEP file.'));
      };
      worker.onerror = () => {
        request.removeEventListener('abort', abort);
        reject(new Error('STEP editing worker failed.'));
      };
      worker.postMessage({ data, wasm, format: 'step', stepEdit }, [data, wasm]);
    });
  } finally {
    worker.terminate();
  }
}
