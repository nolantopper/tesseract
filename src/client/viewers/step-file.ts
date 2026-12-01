import type { Artifact } from '../../shared/types';
import { cadDecoder, embeddedParserWorker, readBytes } from '../backend';
import type { StepEdit } from './step-edits';
import type { StepMeshExport } from './step-mesh';
import cadWorkerUrl from './cad.worker?worker&url';

export function editStepFile(
  artifact: Artifact,
  stepEdit: StepEdit,
  signal: AbortSignal,
  source?: ArrayBuffer,
): Promise<ArrayBuffer> {
  return requestStepFile(artifact, { stepEdit }, signal, source);
}

export function exportStepFile(
  artifact: Artifact,
  stepExport: StepMeshExport,
  signal?: AbortSignal,
) {
  return requestStepFile(artifact, { stepExport }, signal);
}

async function requestStepFile(
  artifact: Artifact,
  operation: { stepEdit: StepEdit } | { stepExport: StepMeshExport },
  externalSignal?: AbortSignal,
  source?: ArrayBuffer,
): Promise<ArrayBuffer> {
  const timeout = AbortSignal.timeout(20_000);
  const signal = externalSignal ? AbortSignal.any([externalSignal, timeout]) : timeout;
  signal.throwIfAborted();
  const [data, wasm] = await Promise.all([
    source?.slice(0) ?? readBytes(artifact, 8 * 1024 * 1024, false, signal),
    cadDecoder(signal, 'cad'),
  ]);
  const worker = await embeddedParserWorker(cadWorkerUrl, signal);
  try {
    return await new Promise<ArrayBuffer>((resolve, reject) => {
      const request = signal;
      const abort = () => reject(request.reason);
      if (request.aborted) return abort();
      request.addEventListener('abort', abort, { once: true });
      worker.onmessage = ({ data }) => {
        request.removeEventListener('abort', abort);
        if (data.bytes instanceof ArrayBuffer) resolve(data.bytes);
        else reject(new Error(data.error || 'Could not process STEP file.'));
      };
      worker.onerror = () => {
        request.removeEventListener('abort', abort);
        reject(new Error('The STEP worker stopped.'));
      };
      worker.postMessage({ data, wasm, format: 'step', ...operation }, [data, wasm]);
    });
  } finally {
    worker.terminate();
  }
}
