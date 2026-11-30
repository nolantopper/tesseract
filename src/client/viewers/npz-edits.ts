import { deflateSync } from 'fflate';
import { archiveLimit } from '../../shared/archives';
import { editNpyValue } from '../../shared/numpy';
import { decodeZipEntry, indexZip, readZipEntry, zipChecksum } from '../../shared/zip';

const missingSize = 0xffffffff;

export async function editNpzValue(
  source: ArrayBuffer,
  array: string,
  index: number,
  value: string,
) {
  const read = async (offset: number, length: number) => source.slice(offset, offset + length);
  const { entries, directoryOffset, endOffset, simpleDirectory } = await indexZip(
    source.byteLength,
    read,
  );
  const input = new Uint8Array(source);
  const view = new DataView(source);
  if (
    !simpleDirectory ||
    new TextDecoder().decode(input.subarray(Math.max(0, directoryOffset - 16), directoryOffset)) ===
      'APK Sig Block 42' ||
    [...entries.values()].some(
      ({ path, directoryRecordOffset }) =>
        /^META-INF\/[^/]+\.(SF|RSA|DSA|EC)$/i.test(path) ||
        [20, 24, 42].some(
          (field) => view.getUint32(directoryRecordOffset + field, true) === missingSize,
        ),
    )
  )
    throw new Error('This NPZ directory layout cannot be edited safely.');
  const entry = entries.get(array);
  if (!entry || entry.directory || !entry.path.endsWith('.npy'))
    throw new Error('Select an NPZ array by its .npy entry path.');
  if (entry.flags & 8) throw new Error('This NPZ array uses a streaming ZIP header.');
  const local = entry.localOffset;
  const extra = local + 30 + entry.nameBytes.length;
  const start = extra + view.getUint16(local + 28, true);
  const oldEnd = start + entry.compressedSize;
  const data = decodeZipEntry(await readZipEntry(entry, read), entry);
  const updated = new Uint8Array(editNpyValue(data, index, value));
  const payload = entry.method === 0 ? updated : deflateSync(updated, { level: 3 });
  const checksum = zipChecksum(updated);
  const shift = payload.length - entry.compressedSize;
  if (input.length + shift > archiveLimit) throw new Error('Edited NPZ exceeds 64 MiB.');

  const bytes = new Uint8Array(input.length + shift);
  bytes.set(input.subarray(0, start));
  bytes.set(payload, start);
  bytes.set(input.subarray(oldEnd), start + payload.length);
  const output = new DataView(bytes.buffer);

  // NumPy can emit 64-bit sizes in local entries even when its central directory is 32-bit.
  const zip64Plain = view.getUint32(local + 22, true) === missingSize;
  const zip64Packed = view.getUint32(local + 18, true) === missingSize;
  if (zip64Plain || zip64Packed) {
    let found = false;
    for (let pos = extra; pos + 4 <= start;) {
      const id = view.getUint16(pos, true);
      const length = view.getUint16(pos + 2, true);
      const next = pos + 4 + length;
      if (next > start) throw new Error('Invalid NPZ local extra metadata.');
      if (id === 1) {
        if (found || length < (Number(zip64Plain) + Number(zip64Packed)) * 8)
          throw new Error('Invalid NPZ ZIP64 size metadata.');
        const plainOffset = pos + 4;
        const packedOffset = plainOffset + (zip64Plain ? 8 : 0);
        if (
          (zip64Plain && view.getBigUint64(plainOffset, true) !== BigInt(entry.size)) ||
          (zip64Packed && view.getBigUint64(packedOffset, true) !== BigInt(entry.compressedSize))
        )
          throw new Error('NPZ ZIP64 sizes do not match the directory.');
        if (zip64Packed) output.setBigUint64(packedOffset, BigInt(payload.length), true);
        found = true;
      }
      pos = next;
    }
    if (!found) throw new Error('NPZ ZIP64 sizes are missing.');
  }
  output.setUint32(local + 14, checksum, true);
  if (!zip64Packed) output.setUint32(local + 18, payload.length, true);
  const target = entry.directoryRecordOffset + shift;
  output.setUint32(target + 16, checksum, true);
  output.setUint32(target + 20, payload.length, true);
  for (const current of entries.values()) {
    if (current.localOffset > local)
      output.setUint32(
        current.directoryRecordOffset + shift + 42,
        current.localOffset + shift,
        true,
      );
  }
  output.setUint32(endOffset + shift + 16, directoryOffset + shift, true);
  return bytes;
}
