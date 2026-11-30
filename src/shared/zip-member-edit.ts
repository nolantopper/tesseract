import { checkZipExtras } from './archive-edits.js';
import { zipSync } from 'fflate';
import { archiveLimit, safeEntry } from './archives.js';
import { indexZip, readZipEntry, zipChecksum } from './zip.js';

export async function editZipMember(
  source: ArrayBuffer,
  path: string,
  operation: 'add' | 'replace' | 'remove',
  payload?: Uint8Array,
) {
  safeEntry(path);
  if (path.split('/').some((part) => !part || part === '.') || /[\x00-\x1f]/.test(path))
    throw new Error('Use a canonical archive member path.');
  const bytes = new Uint8Array(source);
  const read = async (offset: number, length: number) => source.slice(offset, offset + length);
  const directory = await indexZip(source.byteLength, read);
  const { entries, directoryOffset, endOffset } = directory;
  const list = [...entries.values()];
  const entry = entries.get(path);
  const view = new DataView(source);
  if (
    !directory.simpleDirectory ||
    list.some((e) => e.flags & 1 || /^META-INF\/[^/]+\.(sf|rsa|dsa|ec)$/i.test(e.path)) ||
    new TextDecoder().decode(bytes.subarray(Math.max(0, directoryOffset - 16), directoryOffset)) ===
      'APK Sig Block 42'
  )
    throw new Error('Signed, encrypted, or extended ZIP archives cannot be edited.');
  for (const item of list) {
    const dir = item.directoryRecordOffset;
    const local = item.localOffset;
    checkZipExtras(view, dir + 46 + item.nameBytes.length, view.getUint16(dir + 30, true));
    checkZipExtras(view, local + 30 + item.nameBytes.length, view.getUint16(local + 28, true));
    if ([20, 24, 42].some((offset) => view.getUint32(dir + offset, true) === 0xffffffff))
      throw new Error('ZIP64 directory entries cannot be edited.');
  }
  if (
    operation === 'add' &&
    list.some(
      (e) => (path.startsWith(e.path + '/') && !e.directory) || e.path.startsWith(path + '/'),
    )
  )
    throw new Error('This path conflicts with an existing archive member.');
  if (operation === 'add' ? !!entry : !entry || entry.directory)
    throw new Error('Choose an existing file to replace or remove, or a new path to add.');
  if (operation !== 'remove' && !payload) throw new Error('Provide the new member contents.');
  if (operation === 'remove' && list.length === 1)
    throw new Error('Keep at least one archive member.');
  if (operation === 'add' && list.length >= 2000) throw new Error('Archive member limit reached.');
  const start = entry?.localOffset ?? directoryOffset;
  const end = entry?.endOffset ?? directoryOffset;
  let local = new Uint8Array(0);
  let record = new Uint8Array(0);
  const centralStart = entry?.directoryRecordOffset ?? endOffset;
  const centralEnd = entry
    ? centralStart +
      46 +
      view.getUint16(centralStart + 28, true) +
      view.getUint16(centralStart + 30, true) +
      view.getUint16(centralStart + 32, true)
    : endOffset;
  if (entry) await readZipEntry(entry, read);
  if (operation === 'add') {
    const single = zipSync({ [path]: payload! }, { level: 0 });
    const singleEnd = single.length - 22;
    const offset = new DataView(single.buffer).getUint32(singleEnd + 16, true);
    local = single.slice(0, offset);
    record = single.slice(offset, singleEnd);
    new DataView(record.buffer).setUint32(42, start, true);
  } else if (operation === 'replace' && entry && payload) {
    if (entry.flags & 8 || (entry.method !== 0 && entry.method !== 8))
      throw new Error('This ZIP member uses an unsupported encoding.');
    const headerSize = 30 + entry.nameBytes.length + view.getUint16(start + 28, true);
    if (start + headerSize + entry.compressedSize !== end)
      throw new Error('Unsupported ZIP member layout.');
    local = new Uint8Array(headerSize + payload.length);
    local.set(bytes.subarray(start, start + headerSize));
    local.set(payload, headerSize);
    record = bytes.slice(centralStart, centralEnd);
    const checksum = zipChecksum(payload);
    for (const [part, flags, method, crc] of [
      [local, 6, 8, 14],
      [record, 8, 10, 16],
    ] as const) {
      const header = new DataView(part.buffer);
      header.setUint16(flags, entry.flags & ~6, true);
      header.setUint16(method, 0, true);
      header.setUint32(crc, checksum, true);
      header.setUint32(crc + 4, payload.length, true);
      header.setUint32(crc + 8, payload.length, true);
    }
  }
  const shift = local.length - (end - start);
  const centralShift = record.length - (centralEnd - centralStart);
  const length = bytes.length + shift + centralShift;
  if (length > archiveLimit) throw new Error('Edited archive exceeds 64 MiB.');
  const result = new Uint8Array(length);
  let index = 0;
  for (const chunk of [
    bytes.subarray(0, start),
    local,
    bytes.subarray(end, centralStart),
    record,
    bytes.subarray(centralEnd),
  ]) {
    result.set(chunk, index);
    index += chunk.length;
  }
  const edited = new DataView(result.buffer);
  for (const other of list) {
    if (other === entry) continue;
    const at =
      other.directoryRecordOffset +
      shift +
      (other.directoryRecordOffset >= centralEnd ? centralShift : 0);
    edited.setUint32(at + 42, other.localOffset + (other.localOffset >= end ? shift : 0), true);
  }
  const newEnd = endOffset + shift + centralShift;
  const count = list.length + (operation === 'add' ? 1 : operation === 'remove' ? -1 : 0);
  edited.setUint16(newEnd + 8, count, true);
  edited.setUint16(newEnd + 10, count, true);
  edited.setUint32(newEnd + 12, directory.directorySize + centralShift, true);
  edited.setUint32(newEnd + 16, directoryOffset + shift, true);
  return result;
}
