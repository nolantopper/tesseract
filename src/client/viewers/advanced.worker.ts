import { decodeAdditionalModel } from './additional-models';
import { renameRhinoObjectBytes } from './rhino-edits';
import type { RhinoRenameAction } from '../rhino-format-actions';

self.onmessage = async ({
  data,
}: MessageEvent<{
  format: string;
  data: ArrayBuffer;
  wasm?: ArrayBuffer;
  rhinoEdit?: RhinoRenameAction;
}>) => {
  try {
    if (data.format === '3dm' && data.rhinoEdit && data.wasm) {
      const bytes = await renameRhinoObjectBytes(data.data, data.wasm, data.rhinoEdit);
      self.postMessage({ bytes }, { transfer: [bytes] });
      return;
    }
    const { parts } = await decodeAdditionalModel(data.format, data.data, data.wasm);
    const transfer = parts.flatMap((part) => {
      const buffers = Object.values(part.attributes).map(
        (attribute) => attribute.array.buffer as ArrayBuffer,
      );
      if (part.index) buffers.push(part.index.buffer as ArrayBuffer);
      return buffers;
    });
    self.postMessage({ parts }, { transfer });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'Malformed model.' });
  }
};
