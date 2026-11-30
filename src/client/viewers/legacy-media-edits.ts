import { fourCC, readChunks, writeFourCC } from './chunked-media';

function setAviTitle(data: ArrayBuffer, title: string) {
  if (!/^[ -~]+$/.test(title)) throw new Error('AVI RIFF titles require ASCII characters.');
  const view = new DataView(data);
  const original = new Uint8Array(data);
  if (
    original.length < 12 ||
    fourCC(view, 0) !== 'RIFF' ||
    fourCC(view, 8) !== 'AVI ' ||
    view.getUint32(4, true) + 8 !== original.length
  )
    throw new Error('Title editing requires single-segment RIFF AVI.');
  const chunks = [...readChunks(view, 12, original.length, true)];
  const lists = chunks.filter(({ id, size }) => id === 'LIST' && size >= 4);
  if (!lists.some(({ content }) => fourCC(view, content) === 'movi'))
    throw new Error('The AVI has no media data.');
  const info = lists.filter(({ content }) => fourCC(view, content) === 'INFO');
  if (info.length > 1) throw new Error('The AVI has multiple INFO lists.');
  const length = title.length + 1;
  const chunkSize = 8 + length + (length % 2);
  const target = info[0];
  const items = target
    ? [...readChunks(view, target.content + 4, target.content + target.size, true)]
    : [];
  const preserved = items.filter(({ id }) => id !== 'INAM');
  const listSize =
    12 + chunkSize + preserved.reduce((size, item) => size + item.next - item.offset, 0);
  const list = target?.next === original.length ? target.offset : original.length;
  const bytes = new Uint8Array(list + listSize);
  bytes.set(original.subarray(0, list));
  const output = new DataView(bytes.buffer);
  output.setUint32(4, bytes.length - 8, true);
  // Keep all existing AVI index offsets valid when the metadata list grows.
  if (target && target.offset !== list) writeFourCC(bytes, target.offset, 'JUNK');
  writeFourCC(bytes, list, 'LIST');
  output.setUint32(list + 4, listSize - 8, true);
  writeFourCC(bytes, list + 8, 'INFO');
  let offset = list + 12;
  for (const item of preserved) {
    bytes.set(original.subarray(item.offset, item.next), offset);
    offset += item.next - item.offset;
  }
  writeFourCC(bytes, offset, 'INAM');
  output.setUint32(offset + 4, length, true);
  bytes.set(new TextEncoder().encode(title), offset + 8);
  return bytes;
}

const asfHeader = '3026b2758e66cf11a6d900aa0062ce6c';
const asfProperties = 'a1dcab8c47a9cf118ee400c00c205365';
const asfDescription = '3326b2758e66cf11a6d900aa0062ce6c';
const asfData = '3626b2758e66cf11a6d900aa0062ce6c';
const asfSimpleIndex = '90080033b1e5cf1189f400a0c90349cb';
const guidBytes = (guid: string) =>
  Uint8Array.from(guid.match(/../g)!, (pair) => parseInt(pair, 16));

function setAsfTitle(data: ArrayBuffer, title: string) {
  const source = new Uint8Array(data);
  const view = new DataView(data);
  const guid = (offset: number) =>
    Array.from(source.subarray(offset, offset + 16), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
  const object = (offset: number, limit: number) => {
    if (offset + 24 > limit) throw new Error('Truncated ASF object.');
    const size = Number(view.getBigUint64(offset + 16, true));
    if (size < 24 || size > limit - offset) throw new Error('Invalid ASF object size.');
    return { id: guid(offset), offset, size, end: offset + size };
  };
  if (source.length < 30 || guid(0) !== asfHeader) throw new Error('Invalid ASF header.');
  const header = object(0, source.length);
  const count = view.getUint32(24, true);
  if (header.size < 30 || count > 2000) throw new Error('Invalid ASF header size.');
  let offset = 30;
  const children: ReturnType<typeof object>[] = [];
  for (let i = 0; i < count; i++) {
    const item = object(offset, header.size);
    children.push(item);
    offset = item.end;
  }
  if (offset !== header.size) throw new Error('Invalid ASF header object count.');
  const properties = children.filter(({ id }) => id === asfProperties);
  const descriptions = children.filter(({ id }) => id === asfDescription);
  if (properties.length !== 1 || properties[0].size < 104 || descriptions.length > 1)
    throw new Error('Unsupported ASF header layout.');
  const file = properties[0];
  if (view.getBigUint64(file.offset + 40, true) !== BigInt(source.length))
    throw new Error('Title editing requires a complete ASF file.');
  const media = object(offset, source.length);
  if (media.id !== asfData) throw new Error('The ASF has no media data.');
  for (offset = media.end; offset < source.length;) {
    const item = object(offset, source.length);
    if (item.id !== asfSimpleIndex) throw new Error('Unsupported ASF indexing layout.');
    offset = item.end;
  }
  const old = descriptions[0];
  let fields = new Uint8Array(0);
  let oldTitleLength = 0;
  if (old) {
    if (old.size < 34) throw new Error('Truncated ASF content description.');
    const sizes = Array.from({ length: 5 }, (_, i) =>
      view.getUint16(old.offset + 24 + i * 2, true),
    );
    if (
      sizes.some((size) => size % 2) ||
      sizes.reduce((total, size) => total + size, 34) !== old.size
    )
      throw new Error('Invalid ASF content description.');
    [oldTitleLength] = sizes;
    fields = source.subarray(old.offset + 34 + oldTitleLength, old.end);
  }
  if ([...title].some((character) => character.length === 1 && /[\ud800-\udfff]/u.test(character)))
    throw new Error('Invalid Unicode in ASF title.');
  const fieldLength = 2 * (title.length + 1);
  const descriptionSize = 34 + fieldLength + fields.length;
  const delta = descriptionSize - (old?.size ?? 0);
  const start = old?.offset ?? header.size;
  const bytes = new Uint8Array(source.length + delta);
  bytes.set(source.subarray(0, start));
  bytes.set(source.subarray(old?.end ?? header.size), start + descriptionSize);
  const output = new DataView(bytes.buffer);
  output.setBigUint64(16, BigInt(header.size + delta), true);
  if (!old) output.setUint32(24, count + 1, true);
  output.setBigUint64(
    file.offset + (file.offset > start ? delta : 0) + 40,
    BigInt(bytes.length),
    true,
  );
  bytes.set(guidBytes(asfDescription), start);
  output.setBigUint64(start + 16, BigInt(descriptionSize), true);
  if (old) bytes.set(source.subarray(old.offset + 24, old.offset + 34), start + 24);
  output.setUint16(start + 24, fieldLength, true);
  for (let i = 0; i < title.length; i++)
    output.setUint16(start + 34 + 2 * i, title.charCodeAt(i), true);
  bytes.set(fields, start + 34 + fieldLength);
  return bytes;
}

export function setLegacyMediaTitle(data: ArrayBuffer, format: string, title: string) {
  return format === 'avi' ? setAviTitle(data, title) : setAsfTitle(data, title);
}

const aspects = { square: 1, '4:3': 2, '16:9': 3, '2.21:1': 4 };
type MpegPayload = { start: number; end: number };

function programVideoPayloads(view: DataView) {
  const streams = new Map<number, MpegPayload[]>();
  for (let offset = 0; offset < view.byteLength;) {
    if (offset + 4 > view.byteLength || view.getUint32(offset) >>> 8 !== 1)
      throw new Error('Invalid MPEG program stream packet.');
    const id = view.getUint8(offset + 3);
    offset += 4;
    if (id === 0xb9 && offset === view.byteLength) break;
    if (id === 0xba) {
      const type = view.getUint8(offset);
      if ((type & 0xc0) === 0x40) offset += 10 + (view.getUint8(offset + 9) & 7);
      else if ((type & 0xf0) === 0x20) offset += 8;
      else throw new Error('Unrecognized MPEG pack header.');
      if (offset > view.byteLength) throw new Error('Truncated MPEG pack header.');
      continue;
    }
    if (id < 0xbb || offset + 2 > view.byteLength)
      throw new Error('Invalid MPEG program stream packet.');
    const size = view.getUint16(offset);
    const end = offset + 2 + size;
    if (!size || end > view.byteLength) throw new Error('Invalid MPEG packet length.');
    if (id >= 0xe0 && id <= 0xef) {
      let start = offset + 2;
      if ((view.getUint8(start) & 0xc0) === 0x80 && start + 3 <= end) {
        start += 3 + view.getUint8(start + 2);
      } else {
        while (start < end && view.getUint8(start) === 0xff) start++;
        if (start < end && (view.getUint8(start) & 0xc0) === 0x40) start += 2;
        const header = start < end ? view.getUint8(start) : 0;
        if ((header & 0xf0) === 0x20) start += 5;
        else if ((header & 0xf0) === 0x30) start += 10;
        else if (header === 0x0f) start += 1;
        else throw new Error('Invalid MPEG video packet header.');
      }
      if (start > end) throw new Error('Truncated MPEG video packet header.');
      if (start < end) {
        const packets = streams.get(id) ?? [];
        if (packets.length === 100000) throw new Error('Too many MPEG video packets.');
        packets.push({ start, end });
        streams.set(id, packets);
      }
    }
    offset = end;
  }
  if (!streams.size) throw new Error('No MPEG video stream found.');
  return streams.values();
}

function editMpegSequence(
  bytes: Uint8Array,
  ratio: number,
  update: (offset: number, value: number) => void,
) {
  if (bytes.length < 12 || new DataView(bytes.buffer, bytes.byteOffset).getUint32(0) !== 0x000001b3)
    throw new Error('Aspect editing requires MPEG-2 video.');
  let sequence = -1;
  let count = 0;
  for (let offset = 0; offset + 4 <= bytes.length; offset++) {
    if (bytes[offset] !== 0 || bytes[offset + 1] !== 0 || bytes[offset + 2] !== 1) continue;
    const type = bytes[offset + 3];
    if (sequence >= 0) {
      if (type !== 0xb5 || offset + 10 > bytes.length || bytes[offset + 4] >> 4 !== 1)
        throw new Error('Expected an MPEG-2 sequence extension.');
      update(sequence + 7, (ratio << 4) | (bytes[sequence + 7] & 0x0f));
      sequence = -1;
      count++;
    }
    if (type === 0xb3) {
      if (offset + 12 > bytes.length) throw new Error('Truncated MPEG sequence header.');
      sequence = offset;
      offset += 11;
    } else {
      if (type >= 0xb9) throw new Error('Unexpected start code in MPEG-2 video.');
      offset += 3;
    }
  }
  if (!count || sequence >= 0) throw new Error('Missing MPEG-2 sequence extension.');
}

export function setMpegAspectRatio(data: ArrayBuffer, ratio: keyof typeof aspects) {
  const view = new DataView(data);
  if (data.byteLength < 12) throw new Error('Truncated MPEG stream.');
  const bytes = new Uint8Array(data.slice(0));
  if (view.getUint32(0) === 0x000001ba) {
    for (const packets of programVideoPayloads(view)) {
      const video = new Uint8Array(
        packets.reduce((size, packet) => size + packet.end - packet.start, 0),
      );
      let offset = 0;
      const ranges = packets.map(({ start, end }) => {
        video.set(bytes.subarray(start, end), offset);
        offset += end - start;
        return offset;
      });
      let packet = 0;
      editMpegSequence(video, aspects[ratio], (position, value) => {
        while (position >= ranges[packet]) packet++;
        bytes[packets[packet].start + position - (ranges[packet - 1] ?? 0)] = value;
      });
    }
  } else {
    editMpegSequence(bytes, aspects[ratio], (offset, value) => {
      bytes[offset] = value;
    });
  }
  return bytes;
}
