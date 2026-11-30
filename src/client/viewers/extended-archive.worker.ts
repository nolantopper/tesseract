import { openArchiveModule, unpackExtended } from './extended-archive';
import { renameTarEntry } from '../../shared/archive-edits';
import {
  encodeLibarchiveRaw,
  encodeZstdRaw,
  replaceCompressedText,
  type CompressedTextEdit,
} from './archive-codec-edits';

self.onmessage = async ({
  data,
}: MessageEvent<
  { data: ArrayBuffer; kind: string } & (
    { name: string } | { edit: CompressedTextEdit | { path: string; name: string } }
  )
>) => {
  try {
    if ('edit' in data) {
      const { kind, edit } = data;
      if (kind !== 'xz' && kind !== 'bz2' && kind !== 'zst')
        throw new Error('Unsupported compressed archive format.');
      const name = `payload.${kind}`;
      const { payload } = await unpackExtended(data.data, kind, name);
      const edited =
        'find' in edit
          ? replaceCompressedText(payload, edit)
          : renameTarEntry(payload.buffer as ArrayBuffer, edit.path, edit.name);
      const bytes =
        kind === 'zst'
          ? encodeZstdRaw(edited)
          : encodeLibarchiveRaw(await openArchiveModule(), edited, kind);
      const decoded = await unpackExtended(bytes.buffer, kind, name);
      if (
        decoded.payload.length !== edited.length ||
        decoded.payload.some((byte, i) => byte !== edited[i])
      )
        throw new Error('The edited compressed payload could not be verified.');
      self.postMessage({ bytes }, { transfer: [bytes.buffer] });
      return;
    }
    const entries = await unpackExtended(data.data, data.kind, data.name);
    self.postMessage(
      { entries },
      { transfer: Object.values(entries).map((entry) => entry.buffer) },
    );
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'Couldn’t read archive.' });
  }
};
