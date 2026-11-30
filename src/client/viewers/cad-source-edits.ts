import { part21StringContents, readPart21Text } from './part21';

export function setDxfLayerColor(source: ArrayBuffer, layer: string, colorIndex: number) {
  if (source.byteLength > 8 * 1024 * 1024) throw new Error('DXF edits are limited to 8 MiB.');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source);
  if (text.includes('\0')) throw new Error('Layer color edits require ASCII DXF.');
  const lines = text.split(/(\r\n|\n|\r)/);
  const pairCount = Math.floor((lines.length + 1) / 4);
  const code = (row: number) => lines[row * 4]?.trim().replace(/^\uFEFF/, '');
  const value = (row: number) => lines[row * 4 + 2]?.trim();
  if (
    !pairCount ||
    lines.slice(pairCount * 4).some((part) => part.trim()) ||
    pairCount * 4 - 2 >= lines.length
  )
    throw new Error('Malformed DXF groups.');
  let section = '';
  let table = '';
  let eof = false;
  const colors: number[] = [];
  for (let row = 0; row < pairCount; row++) {
    const group = code(row);
    if (!/^\d{1,4}$/.test(group) || value(row) === undefined)
      throw new Error('Malformed DXF groups.');
    if (group !== '0') continue;
    const tag = value(row);
    switch (tag) {
      case 'SECTION':
        section = code(row + 1) === '2' ? value(row + 1) : '';
        break;
      case 'ENDSEC':
        section = table = '';
        break;
      case 'TABLE':
        table = code(row + 1) === '2' ? value(row + 1) : '';
        break;
      case 'ENDTAB':
        table = '';
        break;
      case 'EOF':
        eof = row === pairCount - 1;
        break;
      case 'LAYER': {
        if (section !== 'TABLES' || table !== 'LAYER') break;
        let name: string | undefined;
        let color: number | undefined;
        let incompatible = false;
        for (let field = row + 1; field < pairCount && code(field) !== '0'; field++) {
          const key = code(field);
          if (!/^\d{1,4}$/.test(key)) throw new Error('Malformed DXF layer record.');
          if (key === '2') name = value(field);
          if (key === '62') {
            incompatible ||= color !== undefined;
            color = field;
          }
          if (key === '420' || key === '430') incompatible = true;
          row = field;
        }
        if (name?.toLowerCase() !== layer.toLowerCase()) break;
        if (incompatible || color === undefined || !/^-?(?:[1-9]\d{0,2})$/.test(value(color)))
          throw new Error('This DXF layer needs a single indexed color.');
        colors.push(color);
        break;
      }
    }
  }
  if (!eof) throw new Error('DXF is missing its final EOF group.');
  if (colors.length !== 1) {
    throw new Error(
      colors.length ? 'Several DXF layers match this name.' : 'DXF layer was not found.',
    );
  }
  const at = colors[0] * 4 + 2;
  const old = lines[at];
  lines[at] = old.replace(/-?\d+/, String(Number(old) < 0 ? -colorIndex : colorIndex));
  return new TextEncoder().encode(lines.join('')).buffer;
}

export function renameIfcObject(source: ArrayBuffer, expressId: number, name: string) {
  if (!name.trim() || /[\p{Cc}\p{Cs}]/u.test(name))
    throw new Error('Choose an IFC name without control characters.');
  const { text, structure, dataStart } = readPart21Text(new Uint8Array(source), 'IFC');
  if (!/\bFILE_SCHEMA\s*\(\s*\(\s*'IFC[A-Z0-9_]*'/i.test(text.slice(0, dataStart)))
    throw new Error('This file does not declare an IFC schema.');
  const selected = [...structure.matchAll(/(?:^|;)\s*#(\d+)\s*=\s*(IFC[A-Z0-9_]+)\s*\(/gi)].filter(
    (match) => Number(match[1]) === expressId,
  );
  if (selected.length !== 1) throw new Error('Select a unique IFC entity ID.');
  // IfcRoot entities have GlobalId, optional OwnerHistory, then optional Name.
  const fields = /\s*(_+)\s*,\s*(?:#\d+|\$)\s*,\s*(_+|\$)\s*(?=[,)])/dy;
  fields.lastIndex = selected[0].index + selected[0][0].length;
  const matches = fields.exec(structure)?.indices;
  if (!matches) throw new Error('The selected IFC entity does not have an editable object name.');
  const [guidAt, guidEnd] = matches[1].map((at) => dataStart + at);
  const guid = text.slice(guidAt, guidEnd);
  if (!/^'[0-3][A-Za-z0-9_$]{21}'$/.test(guid))
    throw new Error('The selected IFC entity is not a named IFC root object.');
  const [nameAt, nameEnd] = matches[2].map((at) => dataStart + at);
  if (!/^(?:\$|'(?:''|[^'])*')$/.test(text.slice(nameAt, nameEnd)))
    throw new Error('The IFC object name is malformed.');
  return new TextEncoder().encode(
    text.slice(0, nameAt) + "'" + part21StringContents(name) + "'" + text.slice(nameEnd),
  ).buffer;
}

function* chunkRanges(view: DataView, start: number, end: number) {
  for (let at = start; at < end;) {
    if (end - at < 6) throw new Error('The 3DS chunk header is incomplete.');
    const id = view.getUint16(at, true);
    const size = view.getUint32(at + 2, true);
    if (size < 6 || at + size > end) throw new Error('The 3DS chunk size is invalid.');
    yield { id, at, size };
    at += size;
  }
}

export function set3dsMasterScale(source: ArrayBuffer, scale: number) {
  if (source.byteLength < 12 || source.byteLength > 16 * 1024 * 1024)
    throw new Error('3DS edits require a valid scene file of up to 16 MiB.');
  const data = new DataView(source);
  if (data.getUint16(0, true) !== 0x4d4d || data.getUint32(2, true) !== source.byteLength)
    throw new Error('This 3DS file does not have a supported scene container.');
  const meshes = [...chunkRanges(data, 6, source.byteLength)].filter(({ id }) => id === 0x3d3d);
  if (meshes.length !== 1) throw new Error('3DS requires one mesh data chunk.');
  const [mdata] = meshes;
  const scales = [...chunkRanges(data, mdata.at + 6, mdata.at + mdata.size)].filter(
    ({ id }) => id === 0x0100,
  );
  if (scales.length > 1 || (scales.length && scales[0].size !== 10))
    throw new Error('The 3DS master scale chunk is ambiguous or malformed.');
  if (scales.length) {
    const output = source.slice(0);
    new DataView(output).setFloat32(scales[0].at + 6, scale, true);
    return output;
  }

  const insertion = mdata.at + 6;
  const before = new Uint8Array(source);
  const output = new Uint8Array(before.length + 10);
  if (output.length > 16 * 1024 * 1024) throw new Error('The edited 3DS would exceed 16 MiB.');
  output.set(before.subarray(0, insertion));
  output.set(before.subarray(insertion), insertion + 10);
  const edited = new DataView(output.buffer);
  edited.setUint32(2, output.length, true);
  edited.setUint32(mdata.at + 2, mdata.size + 10, true);
  edited.setUint16(insertion, 0x0100, true);
  edited.setUint32(insertion + 2, 10, true);
  edited.setFloat32(insertion + 6, scale, true);
  return output.buffer;
}
