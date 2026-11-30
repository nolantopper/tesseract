import { safeEntry } from '../../shared/archives';
import { zipChecksum } from '../../shared/zip';
import { sevenZipDirectory } from './seven-zip-header';

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const ascii = /^[\x20-\x7e]+$/;

export function setIsoLabel(source: ArrayBuffer, label: string) {
  if (!/^[A-Z0-9_]{1,32}$/.test(label))
    throw new Error('Use 1–32 uppercase letters, numbers, or underscores for an ISO label.');
  const input = new Uint8Array(source);
  const offsets: { start: number; joliet: boolean }[] = [];
  let ended = false;
  for (let pos = 16 * 2048; pos + 2048 <= input.length; pos += 2048) {
    const type = input[pos];
    if (decoder.decode(input.subarray(pos + 1, pos + 6)) !== 'CD001' || input[pos + 6] !== 1)
      throw new Error('Invalid ISO9660 descriptor.');
    if (type === 255) {
      ended = true;
      break;
    }
    if (type === 1) offsets.push({ start: pos + 40, joliet: false });
    if (type === 2) {
      const escape = decoder.decode(input.subarray(pos + 88, pos + 91));
      if (!['%/@', '%/C', '%/E'].includes(escape))
        throw new Error('Unsupported supplementary ISO descriptor.');
      if (label.length > 16) throw new Error('Joliet labels support up to 16 characters.');
      offsets.push({ start: pos + 40, joliet: true });
    }
  }
  if (!ended || !offsets.some(({ joliet }) => !joliet))
    throw new Error('ISO9660 volume descriptor is missing.');
  const output = new Uint8Array(source.slice(0));
  const view = new DataView(output.buffer);
  for (const { start, joliet } of offsets) {
    if (joliet) {
      const padded = label.padEnd(16);
      for (let i = 0; i < padded.length; i++) view.setUint16(start + i * 2, padded.charCodeAt(i));
    } else output.set(encoder.encode(label.padEnd(32)), start);
  }
  return output;
}

type ArchiveName = { start: number; end: number; header?: number; headerEnd?: number };

function cabNames(input: Uint8Array, view: DataView): ArchiveName[] {
  if (
    input.length < 36 ||
    decoder.decode(input.subarray(0, 4)) !== 'MSCF' ||
    view.getUint32(8, true) !== input.length ||
    view.getUint16(30, true) !== 0
  )
    throw new Error('Only standalone unsigned CAB archives can be edited.');
  const folders = view.getUint16(26, true);
  const files = view.getUint16(28, true);
  let offset = view.getUint32(16, true);
  if (!folders || folders * 8 + 36 > offset || offset > input.length)
    throw new Error('Invalid CAB folder directory.');
  let end = input.length;
  for (let i = 0; i < folders; i++) end = Math.min(end, view.getUint32(36 + i * 8, true));
  const names: ArchiveName[] = [];
  for (let i = 0; i < files; i++) {
    const start = offset + 16;
    if (start >= end || view.getUint16(offset + 8, true) >= folders)
      throw new Error('Invalid CAB file directory.');
    const nul = input.subarray(start, end).indexOf(0);
    if (nul < 1) throw new Error('Invalid CAB file name.');
    names.push({ start, end: start + nul });
    offset = start + nul + 1;
  }
  return names;
}

function rar4Names(input: Uint8Array, view: DataView): ArchiveName[] {
  const signature = [82, 97, 114, 33, 26, 7, 0];
  if (!signature.every((value, index) => input[index] === value))
    throw new Error('Only RAR 4 archives can rename files.');
  const names: ArchiveName[] = [];
  let ended = false;
  for (let offset = 7; offset + 7 <= input.length;) {
    const kind = input[offset + 2];
    const flags = view.getUint16(offset + 3, true);
    const end = offset + view.getUint16(offset + 5, true);
    if (
      end < offset + 7 ||
      end > input.length ||
      (zipChecksum(input.subarray(offset + 2, end)) & 0xffff) !== view.getUint16(offset, true)
    )
      throw new Error('Invalid RAR header checksum or length.');
    if (kind === 0x73 && offset === 7 && (flags & ~8) === 0) {
      offset = end;
      continue;
    }
    if (kind === 0x7b && flags === 0 && end === input.length) {
      ended = true;
      break;
    }
    if (kind !== 0x74 || offset === 7 || !(flags & 0x8000) || (flags & ~0x91f0) !== 0)
      throw new Error('This RAR layout cannot rename files safely.');
    const large = Boolean(flags & 0x100);
    const start = offset + (large ? 40 : 32);
    if (start > end) throw new Error('Invalid RAR file header.');
    const length = view.getUint16(offset + 26, true);
    if (!length || start + length > end) throw new Error('Invalid RAR file name.');
    const packed =
      view.getUint32(offset + 7, true) + (large ? view.getUint32(offset + 32, true) * 2 ** 32 : 0);
    if (!Number.isSafeInteger(packed) || end + packed > input.length)
      throw new Error('Invalid RAR compressed size.');
    if ((flags & 0xe0) !== 0xe0)
      names.push({ start, end: start + length, header: offset, headerEnd: end });
    offset = end + packed;
  }
  if (!ended) throw new Error('The RAR archive is incomplete.');
  return names;
}

export function renameExtendedArchiveEntry(
  source: ArrayBuffer,
  format: string,
  path: string,
  name: string,
) {
  safeEntry(path);
  if (
    !ascii.test(path) ||
    !ascii.test(name) ||
    /[\\/]/.test(name) ||
    !name.trim() ||
    name === '.' ||
    name === '..'
  )
    throw new Error('Enter an ASCII archive file name without a directory.');
  const input = new Uint8Array(source);
  const view = new DataView(source);
  const sevenZip = format === '7z' ? sevenZipDirectory(input) : undefined;
  const list: ArchiveName[] =
    sevenZip?.names ?? (format === 'cab' ? cabNames(input, view) : rar4Names(input, view));
  const pathDecoder = sevenZip ? new TextDecoder('utf-16le', { fatal: true }) : decoder;
  const readPath = (entry: ArchiveName) =>
    pathDecoder.decode(input.subarray(entry.start, entry.end)).replaceAll('\\', '/');
  const normalized = path.replaceAll('\\', '/');
  const matches = list.filter((entry) => readPath(entry) === normalized);
  if (matches.length !== 1) throw new Error('Choose an existing, unique archive file.');
  const entry = matches[0];
  if (list.some((other) => readPath(other).startsWith(normalized + '/')))
    throw new Error('Select a file rather than an archive directory.');
  const unit = sevenZip ? 2 : 1;
  const start = entry.end - unit * (normalized.length - normalized.lastIndexOf('/') - 1);
  if (entry.end - start !== unit * name.length)
    throw new Error('This archive rename requires the same number of filename bytes.');
  const next = normalized.slice(0, normalized.lastIndexOf('/') + 1) + name;
  safeEntry(next);
  if (list.some((other) => other !== entry && readPath(other).toLowerCase() === next.toLowerCase()))
    throw new Error('An archive entry already has that path.');
  const output = new Uint8Array(source.slice(0));
  if (sevenZip) {
    const view = new DataView(output.buffer);
    for (let i = 0; i < name.length; i++) view.setUint16(start + i * 2, name.charCodeAt(i), true);
    view.setUint32(28, zipChecksum(output.subarray(sevenZip.start)), true);
    view.setUint32(8, zipChecksum(output.subarray(12, 32)), true);
  } else output.set(encoder.encode(name), start);
  if (entry.header !== undefined) {
    const crc = zipChecksum(output.subarray(entry.header + 2, entry.headerEnd)) & 0xffff;
    new DataView(output.buffer).setUint16(entry.header, crc, true);
  }
  return output;
}
