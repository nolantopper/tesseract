import { archiveLimit, safeEntry } from '../../shared/archives.js';
import { decodeZipEntry, indexZip, readZipEntry, zipChecksum } from '../../shared/zip.js';

const localHeaderSize = 30;
const directoryHeaderSize = 46;
const endRecordSize = 22;
const alignment = 64;
const paddingField = 0x1986;
const utf8Flag = 0x800;
const storedFlags = utf8Flag | 8;
const dosEpochDate = 0x21;
const zipVersion = 20;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function checkRoot(path?: string) {
  if (!path || !/\.(usd|usda|usdc)$/i.test(path))
    throw new Error('The USDZ package must begin with a USD layer.');
}

function checkPath(path: string) {
  safeEntry(path);
  if (path.split('/').some((part) => !part || part === '.'))
    throw new Error('USDZ entries must use canonical file paths.');
}

export async function readUsdPackage(data: ArrayBuffer): Promise<Map<string, ArrayBuffer>> {
  if (data.byteLength > archiveLimit) throw new Error('USDZ package exceeds 64 MiB.');
  const read = async (offset: number, length: number) => data.slice(offset, offset + length);
  const { entries } = await indexZip(data.byteLength, read);
  const ordered = [...entries.values()].sort((a, b) => a.localOffset - b.localOffset);
  checkRoot(ordered[0]?.path);
  if (ordered[0] !== entries.values().next().value || ordered[0].localOffset !== 0)
    throw new Error('The USDZ package has an ambiguous root layer.');

  const files = new Map<string, ArrayBuffer>();
  let payloadSize = 0;
  for (const entry of ordered) {
    if (entry.directory || entry.method !== 0 || entry.flags & ~storedFlags)
      throw new Error('USDZ editing requires regular, uncompressed ZIP entries.');
    if (
      (!(entry.flags & utf8Flag) && entry.nameBytes.some((byte) => byte > 0x7f)) ||
      utf8.decode(entry.nameBytes) !== entry.path
    )
      throw new Error('USDZ entries must use canonical UTF-8 file paths.');
    checkPath(entry.path);
    if ((payloadSize += entry.size) > archiveLimit) throw new Error('USDZ package exceeds 64 MiB.');
    files.set(entry.path, decodeZipEntry(await readZipEntry(entry, read), entry));
  }
  return files;
}

export function writeUsdPackage(
  entries: ReadonlyMap<string, ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  checkRoot(entries.keys().next().value);
  if (entries.size > 2000) throw new Error('USDZ package exceeds 2,000 entries.');

  const encoder = new TextEncoder();
  let directoryOffset = 0;
  let directorySize = 0;
  const members = Array.from(entries, ([path, data]) => {
    checkPath(path);
    const name = encoder.encode(path);
    if (name.length > 4096 || utf8.decode(name) !== path)
      throw new Error('USDZ entry path cannot be stored as UTF-8.');

    const localOffset = directoryOffset;
    const headerEnd = localOffset + localHeaderSize + name.length;
    let padding = (alignment - (headerEnd % alignment)) % alignment;
    // A ZIP extra field uses four bytes for its own header.
    if (padding > 0 && padding < 4) padding += alignment;
    const dataOffset = headerEnd + padding;
    directoryOffset = dataOffset + data.byteLength;
    directorySize += directoryHeaderSize + name.length;
    if (directoryOffset + directorySize + endRecordSize > archiveLimit)
      throw new Error('USDZ package exceeds 64 MiB.');
    return { name, data, localOffset, headerEnd, padding, dataOffset };
  });

  const bytes = new Uint8Array(directoryOffset + directorySize + endRecordSize);
  const view = new DataView(bytes.buffer);
  let directory = directoryOffset;
  for (const { name, data, localOffset, headerEnd, padding, dataOffset } of members) {
    const content = new Uint8Array(data);
    const checksum = zipChecksum(content);
    view.setUint32(localOffset, 0x04034b50, true);
    view.setUint16(localOffset + 4, zipVersion, true);
    view.setUint16(localOffset + 6, utf8Flag, true);
    view.setUint16(localOffset + 12, dosEpochDate, true);
    view.setUint32(localOffset + 14, checksum, true);
    view.setUint32(localOffset + 18, content.length, true);
    view.setUint32(localOffset + 22, content.length, true);
    view.setUint16(localOffset + 26, name.length, true);
    view.setUint16(localOffset + 28, padding, true);
    bytes.set(name, localOffset + localHeaderSize);
    if (padding) {
      view.setUint16(headerEnd, paddingField, true);
      view.setUint16(headerEnd + 2, padding - 4, true);
    }
    bytes.set(content, dataOffset);

    view.setUint32(directory, 0x02014b50, true);
    view.setUint16(directory + 4, zipVersion, true);
    view.setUint16(directory + 6, zipVersion, true);
    view.setUint16(directory + 8, utf8Flag, true);
    view.setUint16(directory + 14, dosEpochDate, true);
    view.setUint32(directory + 16, checksum, true);
    view.setUint32(directory + 20, content.length, true);
    view.setUint32(directory + 24, content.length, true);
    view.setUint16(directory + 28, name.length, true);
    view.setUint32(directory + 42, localOffset, true);
    bytes.set(name, directory + directoryHeaderSize);
    directory += directoryHeaderSize + name.length;
  }
  view.setUint32(directory, 0x06054b50, true);
  view.setUint16(directory + 8, members.length, true);
  view.setUint16(directory + 10, members.length, true);
  view.setUint32(directory + 12, directorySize, true);
  view.setUint32(directory + 16, directoryOffset, true);
  return bytes;
}
