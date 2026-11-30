import { z } from 'zod';

export const renameRhinoObject = z.strictObject({
  kind: z.literal('rename_rhino_object'),
  objectId: z
    .string()
    .regex(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i)
    .describe('Rhino object UUID from the model context.'),
  name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\u0000-\u001f\u007f]+$/),
});

export type RhinoRenameAction = z.infer<typeof renameRhinoObject>;

export async function applyRhinoFormatAction(
  source: ArrayBuffer,
  action: RhinoRenameAction,
  signal: AbortSignal,
): Promise<ArrayBuffer> {
  const [{ cadDecoder, embeddedParserWorker }, { default: url }] = await Promise.all([
    import('./backend'),
    import('./viewers/advanced.worker?worker&url'),
  ]);
  const wasm = await cadDecoder(signal, 'rhino');
  const worker = await embeddedParserWorker(url, signal);
  try {
    return await new Promise<ArrayBuffer>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      if (signal.aborted) return abort();
      signal.addEventListener('abort', abort, { once: true });
      worker.onmessage = ({ data }) => {
        signal.removeEventListener('abort', abort);
        if (data.bytes instanceof ArrayBuffer) resolve(data.bytes);
        else reject(new Error(data.error || 'Could not edit the Rhino model.'));
      };
      worker.onerror = () => {
        signal.removeEventListener('abort', abort);
        reject(new Error('Rhino editing worker failed.'));
      };
      const data = source.slice(0);
      worker.postMessage({ data, wasm, format: '3dm', rhinoEdit: action }, [data, wasm]);
    });
  } finally {
    worker.terminate();
  }
}
