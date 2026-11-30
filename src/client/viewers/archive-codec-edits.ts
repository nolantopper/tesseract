import { archiveLimit } from '../../shared/archives';

export type CompressedTextEdit = { find: string; replacement: string; all?: boolean };

export function replaceCompressedText(data: Uint8Array, action: CompressedTextEdit) {
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  if (!action.find || source.includes('\0') || action.replacement.includes('\0'))
    throw new Error('Use a nonempty match and a UTF-8 text payload.');
  const first = source.indexOf(action.find);
  if (first < 0) throw new Error('The text to replace was not found.');
  const after = first + action.find.length;
  if (!action.all && source.indexOf(action.find, after) >= 0)
    throw new Error('Several matches were found. Use a unique match or set all to true.');
  let edited: string;
  if (action.all) {
    const delta = action.replacement.length - action.find.length;
    if (delta > 0) {
      let length = source.length;
      for (
        let index = first;
        index >= 0;
        index = source.indexOf(action.find, index + action.find.length)
      ) {
        length += delta;
        if (length > archiveLimit) throw new Error('Edited text exceeds 64 MiB.');
      }
    }
    edited = source.replaceAll(action.find, () => action.replacement);
  } else edited = source.slice(0, first) + action.replacement + source.slice(after);
  const result = new TextEncoder().encode(edited);
  if (result.length > archiveLimit) throw new Error('Edited text exceeds 64 MiB.');
  return result;
}

export function encodeZstdRaw(data: Uint8Array) {
  const blockSize = 128 * 1024;
  const blocks = Math.max(1, Math.ceil(data.length / blockSize));
  const size = 9 + blocks * 3 + data.length;
  if (size > archiveLimit) throw new Error('Edited archive exceeds 64 MiB.');
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0xfd2fb528, true);
  bytes[4] = 0xa0; // Single segment and 32-bit decompressed size.
  view.setUint32(5, data.length, true);
  let target = 9;
  for (let block = 0; block < blocks; block++) {
    const start = block * blockSize;
    const length = Math.min(blockSize, data.length - start);
    const header = (length << 3) | Number(block === blocks - 1);
    bytes[target++] = header & 255;
    bytes[target++] = (header >> 8) & 255;
    bytes[target++] = header >> 16;
    bytes.set(data.subarray(start, start + length), target);
    target += length;
  }
  return bytes;
}

type WriterModule = Awaited<
  ReturnType<(typeof import('libarchive.js/src/webworker/wasm-gen/libarchive.js'))['default']>
>;

export function encodeLibarchiveRaw(module: WriterModule, data: Uint8Array, kind: 'xz' | 'bz2') {
  // Bzip2 worst-case overhead is about one percent. Include room for the format
  // envelope, the final write buffer, and incompressible short input.
  const capacity = Math.ceil(data.length * 1.02) + 65536;
  const result = module._malloc(capacity);
  const size = module._malloc(4);
  const payload = module._malloc(Math.max(data.length, 1));
  try {
    if (!result || !size || !payload) throw new Error('Cannot allocate archive encoder.');
    module.HEAPU8.set(data, payload);
    const begin = module.cwrap('start_archive_write', 'number', [
      'string',
      'string',
      'number',
      'number',
      'number',
      'string',
    ]);
    const write = module.cwrap('write_archive_file', 'number', [
      'number',
      'string',
      'number',
      'number',
    ]);
    const finish = module.cwrap('finish_archive_write', 'number', ['number', 'number']);
    const archive = begin(kind === 'bz2' ? 'bzip2' : 'xz', 'raw', result, capacity, size, null);
    if (!archive) throw new Error('Couldn’t initialize archive encoder.');
    write(archive, 'data', data.length, payload);
    const written = finish(archive, size);
    if (written <= 0 || written > archiveLimit || written > capacity)
      throw new Error('Couldn’t write an archive within the 64 MiB limit.');
    return module.HEAPU8.slice(result, result + written);
  } finally {
    if (payload) module._free(payload);
    if (size) module._free(size);
    if (result) module._free(result);
  }
}
