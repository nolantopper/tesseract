import { fourCC, writeFourCC } from './chunked-media';

type Box = { type: string; offset: number; body: number; end: number; extendsToEnd: boolean };

function boxes(view: DataView, start: number, end: number): Box[] {
  const result: Box[] = [];
  for (let offset = start; offset < end;) {
    if (end - offset < 8 || result.length === 10000) throw new Error('Invalid media box sequence.');
    let size = view.getUint32(offset);
    const type = fourCC(view, offset + 4);
    const extendsToEnd = size === 0;
    let header = 8;
    if (size === 1) {
      if (end - offset < 16) throw new Error('Truncated extended media box.');
      size = Number(view.getBigUint64(offset + 8));
      header = 16;
    } else if (extendsToEnd) size = end - offset;
    if (size < header || size > end - offset) throw new Error('Invalid media box size.');
    result.push({ type, offset, body: offset + header, end: offset + size, extendsToEnd });
    offset += size;
  }
  return result;
}

function one(items: Box[], type: string) {
  const matches = items.filter((item) => item.type === type);
  if (matches.length !== 1) throw new Error(`Expected one ${type} media box.`);
  return matches[0];
}

export function rotateVideo(data: ArrayBuffer, turns: number) {
  const view = new DataView(data);
  const movie = one(boxes(view, 0, data.byteLength), 'moov');
  const videos = boxes(view, movie.body, movie.end)
    .filter((box) => box.type === 'trak')
    .map((track) => boxes(view, track.body, track.end))
    .filter((children) => {
      const media = one(children, 'mdia');
      const handler = one(boxes(view, media.body, media.end), 'hdlr');
      return handler.end - handler.body >= 12 && fourCC(view, handler.body + 8) === 'vide';
    });
  if (videos.length !== 1) throw new Error('Rotation requires one video track.');
  const trackHeader = one(videos[0], 'tkhd');
  const version = view.getUint8(trackHeader.body);
  const matrix = trackHeader.body + (version === 1 ? 52 : 40);
  if (
    (version !== 0 && version !== 1) ||
    matrix + 44 > trackHeader.end ||
    view.getInt32(matrix + 8) ||
    view.getInt32(matrix + 20) ||
    view.getInt32(matrix + 32) !== 0x40000000
  )
    throw new Error('This track has an unsupported display matrix.');
  const [a, b, c, d, tx, ty] = [0, 4, 12, 16, 24, 28].map((offset) =>
    view.getInt32(matrix + offset),
  );
  const width = view.getUint32(matrix + 36) / 65536;
  const height = view.getUint32(matrix + 40) / 65536;
  if (!width || !height || a * d === b * c)
    throw new Error('The video track has invalid display dimensions.');
  const [cos, sin] = [
    [1, 0],
    [0, 1],
    [-1, 0],
    [0, -1],
  ][turns];
  const rotated = [a * cos - b * sin, a * sin + b * cos, c * cos - d * sin, c * sin + d * cos];
  const minAxis = (u: number, v: number) => Math.min(0, u * width) + Math.min(0, v * height);
  rotated.push(
    Math.round(tx + minAxis(a, c) - minAxis(rotated[0], rotated[2])),
    Math.round(ty + minAxis(b, d) - minAxis(rotated[1], rotated[3])),
  );
  if (rotated.some((value) => value < -2147483648 || value > 2147483647))
    throw new Error('The rotated display matrix exceeds the format range.');
  const result = data.slice(0);
  const output = new DataView(result);
  [0, 4, 12, 16, 24, 28].forEach((offset, i) => output.setInt32(matrix + offset, rotated[i]));
  return result;
}

function packedBox(type: string, ...parts: Uint8Array[]) {
  const bytes = new Uint8Array(8 + parts.reduce((total, part) => total + part.length, 0));
  new DataView(bytes.buffer).setUint32(0, bytes.length);
  writeFourCC(bytes, 4, type);
  let offset = 8;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function shiftAvifLocations(source: Uint8Array, location: Box, metadata: Box, delta: number) {
  const result = source.slice(location.offset, location.end);
  const view = new DataView(result.buffer);
  let offset = location.body - location.offset;
  if (view.byteLength - offset < 8) throw new Error('Truncated AVIF item locations.');
  const version = view.getUint8(offset);
  if (version > 2) throw new Error('Unsupported AVIF item location version.');
  const sizes = view.getUint16(offset + 4);
  const offsetSize = sizes >> 12;
  const lengthSize = (sizes >> 8) & 15;
  const baseSize = (sizes >> 4) & 15;
  const indexSize = version === 0 ? 0 : sizes & 15;
  if ([offsetSize, lengthSize, baseSize, indexSize].some((size) => size > 8))
    throw new Error('Unsupported AVIF item location field size.');
  offset += 6;
  const read = (size: number) => {
    if (offset + size > view.byteLength) throw new Error('Truncated AVIF item location fields.');
    const field = offset;
    let value = 0n;
    for (let i = 0; i < size; i++) value = (value << 8n) | BigInt(view.getUint8(offset++));
    return { field, value, size };
  };
  type Field = ReturnType<typeof read>;
  const write = ({ field, size }: Field, value: bigint) => {
    if (value < 0 || value >= 1n << BigInt(8 * size))
      throw new Error('The AVIF item offset exceeds its field size.');
    for (let i = size - 1; i >= 0; i--) {
      view.setUint8(field + i, Number(value & 255n));
      value >>= 8n;
    }
  };
  const idSize = version === 2 ? 4 : 2;
  const count = Number(read(idSize).value);
  if (count > 10000) throw new Error('The AVIF has too many item locations.');
  for (let i = 0; i < count; i++) {
    read(idSize);
    const method = version === 0 ? 0n : read(2).value;
    const reference = read(2).value;
    const base = read(baseSize);
    const extentCount = Number(read(2).value);
    if (extentCount && offsetSize + lengthSize + indexSize === 0)
      throw new Error('Missing AVIF item extent fields.');
    if (extentCount && method === 0n && reference === 0n && base.value >= metadata.end)
      write(base, base.value + BigInt(delta));
    for (let j = 0; j < extentCount; j++) {
      read(indexSize);
      const extent = read(offsetSize);
      read(lengthSize);
      if (method !== 0n || reference !== 0n || base.value >= metadata.end) continue;
      const start = base.value + extent.value;
      if (start >= metadata.end) write(extent, extent.value + BigInt(delta));
      else if (start >= metadata.offset)
        throw new Error('Unsupported AVIF payload location inside metadata.');
    }
  }
  if (offset !== view.byteLength) throw new Error('Invalid AVIF item location size.');
  return result;
}

export function rotateAvif(data: ArrayBuffer, turns: number) {
  const source = new Uint8Array(data);
  const view = new DataView(data);
  const top = boxes(view, 0, data.byteLength);
  if (top[0]?.type !== 'ftyp' || top.some(({ type }) => type === 'moov'))
    throw new Error('Rotation requires a static AVIF image.');
  const metadata = one(top, 'meta');
  const meta = boxes(view, metadata.body + 4, metadata.end);
  const primary = one(meta, 'pitm');
  const primaryVersion = view.getUint8(primary.body);
  const idSize = primaryVersion === 0 ? 2 : 4;
  if (primaryVersion > 1 || primary.end - primary.body !== 4 + idSize)
    throw new Error('Unsupported AVIF primary image ID.');
  const readId = (offset: number, size: number) =>
    size === 2 ? view.getUint16(offset) : view.getUint32(offset);
  const primaryId = readId(primary.body + 4, idSize);
  const rotatedItems = new Set([primaryId]);
  const references = meta.find((box) => box.type === 'iref');
  if (references) {
    const version = view.getUint8(references.body);
    if (version > 1) throw new Error('Unsupported AVIF item references.');
    const width = version === 0 ? 2 : 4;
    for (const ref of boxes(view, references.body + 4, references.end)) {
      if (ref.type !== 'auxl') continue;
      if (ref.end - ref.body < width + 2)
        throw new Error('Truncated AVIF auxiliary image reference.');
      const count = view.getUint16(ref.body + width);
      const start = ref.body + width + 2;
      if (start + count * width !== ref.end)
        throw new Error('Invalid AVIF auxiliary image reference.');
      for (let i = 0; i < count; i++) {
        if (readId(start + i * width, width) === primaryId)
          rotatedItems.add(readId(ref.body, width));
      }
    }
  }
  const properties = one(meta, 'iprp');
  const propertyBoxes = boxes(view, properties.body, properties.end);
  const container = one(propertyBoxes, 'ipco');
  const sequence = boxes(view, container.body, container.end);
  const association = one(propertyBoxes, 'ipma');
  const at = association.body;
  if (association.end - at < 8 || view.getUint8(at) > 1)
    throw new Error('Unsupported AVIF image properties.');
  const refWidth = (view.getUint8(at + 3) & 1) + 1;
  const itemIdWidth = view.getUint8(at) === 0 ? 2 : 4;
  const essential = refWidth === 1 ? 0x80 : 0x8000;
  const readRef = (offset: number) =>
    refWidth === 1 ? view.getUint8(offset) : view.getUint16(offset);
  const total = view.getUint32(at + 4);
  let offset = at + 8;
  const transforms = new Map<
    number,
    { count: number; countAt: number; replaceAt: number; index: number }
  >();
  const uses = new Map<number, number>();
  for (let entry = 0; entry < total; entry++) {
    if (offset + itemIdWidth + 1 > association.end)
      throw new Error('Truncated AVIF image property associations.');
    const item = readId(offset, itemIdWidth);
    offset += itemIdWidth;
    const countAt = offset;
    const count = view.getUint8(offset++);
    const end = offset + count * refWidth;
    if (end > association.end) throw new Error('Truncated AVIF image property list.');
    let rotationAt = 0;
    let rotationIndex = 0;
    for (; offset < end; offset += refWidth) {
      const index = readRef(offset) & (essential - 1);
      if (index > sequence.length) throw new Error('Invalid AVIF image property index.');
      uses.set(index, (uses.get(index) ?? 0) + 1);
      if (rotatedItems.has(item)) {
        const type = sequence[index - 1]?.type;
        if (type === 'imir')
          throw new Error('Rotation of mirrored AVIF images is currently unsupported.');
        if (type === 'irot') {
          if (rotationAt) throw new Error('Duplicate AVIF rotation property.');
          rotationAt = offset;
          rotationIndex = index;
        }
      }
    }
    if (rotatedItems.has(item)) {
      if (transforms.has(item)) throw new Error('Duplicate AVIF image property list.');
      transforms.set(item, { count, countAt, replaceAt: rotationAt || end, index: rotationIndex });
    }
  }
  if (transforms.size !== rotatedItems.size || offset !== association.end)
    throw new Error('Invalid AVIF image property layout.');
  const primaryIndex = transforms.get(primaryId)!.index;
  const previous = sequence[primaryIndex - 1];
  const oldAngle = (index: number) => {
    const property = sequence[index - 1];
    if (!property) return 0;
    if (property.end - property.body !== 1 || view.getUint8(property.body) > 3)
      throw new Error('Invalid AVIF rotation property.');
    return view.getUint8(property.body);
  };
  const angle = (oldAngle(primaryIndex) + 4 - turns) % 4;
  const affected = [...transforms.values()];
  if (affected.some(({ index }) => index && oldAngle(index) !== oldAngle(primaryIndex)))
    throw new Error('The AVIF auxiliary images have different rotations.');
  if (
    previous &&
    uses.get(primaryIndex) === affected.length &&
    affected.every(({ index }) => index === primaryIndex)
  ) {
    const output = new Uint8Array(data.slice(0));
    output[previous.body] = angle;
    return output;
  }

  const index = sequence.length + 1;
  if (
    index >= essential ||
    affected.some(({ index, count }) => !index && count === 255) ||
    [...sequence, ...propertyBoxes, ...meta].some((box) => box.extendsToEnd)
  )
    throw new Error('This AVIF property layout cannot hold another transform.');
  const property = packedBox('irot', Uint8Array.of(angle));
  const encoded = essential | index;
  const ref = refWidth === 1 ? Uint8Array.of(encoded) : Uint8Array.of(encoded >> 8, encoded);
  const parts = [];
  let start = at;
  for (const change of affected) {
    const prefix = source.slice(start, change.replaceAt);
    if (!change.index) prefix[change.countAt - start]++;
    parts.push(prefix, ref);
    start = change.replaceAt + (change.index ? refWidth : 0);
  }
  parts.push(source.subarray(start, association.end));
  const newAssociation = packedBox('ipma', ...parts);
  const newContainer = packedBox('ipco', source.subarray(container.body, container.end), property);
  const newProperties = packedBox(
    'iprp',
    ...propertyBoxes.map((box) =>
      box === container
        ? newContainer
        : box === association
          ? newAssociation
          : source.subarray(box.offset, box.end),
    ),
  );
  const location = one(meta, 'iloc');
  const newParts = meta.map((box) =>
    box === properties ? newProperties : source.subarray(box.offset, box.end),
  );
  const newLength = 12 + newParts.reduce((length, part) => length + part.length, 0);
  const delta = newLength - (metadata.end - metadata.offset);
  newParts[meta.indexOf(location)] = shiftAvifLocations(source, location, metadata, delta);
  const newMetadata = packedBox(
    'meta',
    source.subarray(metadata.body, metadata.body + 4),
    ...newParts,
  );
  const output = new Uint8Array(source.length + delta);
  output.set(source.subarray(0, metadata.offset));
  output.set(newMetadata, metadata.offset);
  output.set(source.subarray(metadata.end), metadata.offset + newMetadata.length);
  return output;
}
