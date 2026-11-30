const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const encode = (text: string) => new TextEncoder().encode(text);

// IGES directory entries occupy two fixed-width records. Their odd sequence number
// identifies the entity. The label occupies columns 57–64 of the second record.
export function labelIgesEntity(source: ArrayBuffer, sequence: number, label: string) {
  const lines = decoder.decode(source).split(/(\r?\n)/);
  const matches = lines.flatMap((line, i) =>
    line.length === 80 && line[72] === 'D' && Number(line.slice(73)) === sequence ? [i] : [],
  );
  const i = matches[0];
  const next = lines[i + 2];
  if (
    sequence % 2 !== 1 ||
    matches.length !== 1 ||
    next?.length !== 80 ||
    next[72] !== 'D' ||
    Number(next.slice(73)) !== sequence + 1 ||
    next.slice(0, 8) !== lines[i].slice(0, 8)
  )
    throw new Error('Choose the odd directory sequence number of an IGES entity.');
  lines[i + 2] = next.slice(0, 56) + label.padEnd(8) + next.slice(64);
  return encode(lines.join(''));
}

export function positionBrepLocation(source: ArrayBuffer, location: number, position: number[]) {
  const lines = decoder.decode(source).split(/(\r?\n)/);
  const header = lines.findIndex((line) => /^Locations \d+\s*$/.test(line));
  if (
    header < 0 ||
    !lines.slice(0, header).some((line) => /^CASCADE Topology V[123],/.test(line)) ||
    location > Number(lines[header].trim().split(' ')[1])
  )
    throw new Error('Choose an existing one-based Open CASCADE location.');
  for (let item = 1, row = header + 2; item <= location; item++, row += 8) {
    if (lines[row]?.trim() !== '1')
      throw new Error(
        'Only elementary BREP locations before and including the target are supported.',
      );
    for (let axis = 0; axis < 3; axis++) {
      const line = row + 2 + axis * 2;
      const fields = lines[line]?.trim().split(/\s+/);
      if (fields?.length !== 4 || !fields.every((field) => Number.isFinite(Number(field))))
        throw new Error('Invalid BREP transformation matrix.');
      if (item === location)
        lines[line] = lines[line].replace(/\S+(\s*)$/, String(position[axis]) + '$1');
    }
  }
  return encode(lines.join(''));
}

export function renameAsciiFbxModel(source: ArrayBuffer, modelId: string, name: string) {
  const text = decoder.decode(source);
  if (!/^; FBX 7\./.test(text) || text.includes('\0'))
    throw new Error('Renaming requires an ASCII FBX 7 model.');
  const pattern = /^(\s*Model:\s*(-?\d+)\s*,\s*"Model::)([^"\r\n]*)("\s*,\s*"[^"\r\n]*"\s*\{)/gm;
  let count = 0;
  const output = text.replace(pattern, (line, prefix, id, _old, suffix) => {
    if (id !== modelId) return line;
    count++;
    return prefix + name + suffix;
  });
  if (count !== 1) throw new Error('Choose a unique ASCII FBX model ID.');
  return encode(output);
}

export function translate3dsMesh(source: ArrayBuffer, name: string, offset: number[]) {
  const output = source.slice(0);
  const v = new DataView(output);
  const bytes = new Uint8Array(output);
  let matched = 0;
  function walk(start: number, end: number, parent: number, selected = false) {
    for (let i = start; i < end;) {
      if (end - i < 6) throw new Error('Truncated 3DS chunk.');
      const id = v.getUint16(i, true),
        length = v.getUint32(i + 2, true);
      const body = i + 6,
        next = i + length;
      if (length < 6 || next > end) throw new Error('Invalid 3DS chunk length.');
      if (parent === 0x4d4d && id === 0x3d3d) walk(body, next, id);
      if (parent === 0x3d3d && id === 0x4000) {
        const stop = bytes.subarray(body, next).indexOf(0);
        if (stop < 0) throw new Error('Invalid 3DS object name.');
        walk(body + stop + 1, next, id, decoder.decode(bytes.subarray(body, body + stop)) === name);
      }
      if (parent === 0x4000 && id === 0x4100 && selected) walk(body, next, id, true);
      if (parent === 0x4100 && id === 0x4110 && selected) {
        if (length < 8 || length !== 8 + 12 * v.getUint16(body, true))
          throw new Error('Invalid 3DS vertex list.');
        matched++;
        for (let p = body + 2, j = 0; p < next; p += 4, j++) {
          const value = Math.fround(v.getFloat32(p, true) + offset[j % 3]);
          if (!Number.isFinite(value)) throw new Error('Invalid 3DS coordinate.');
          v.setFloat32(p, value, true);
        }
      }
      i = next;
    }
  }
  if (bytes.length < 6 || v.getUint16(0, true) !== 0x4d4d || v.getUint32(2, true) !== bytes.length)
    throw new Error('Invalid 3DS scene.');
  walk(6, bytes.length, 0x4d4d);
  if (matched !== 1) throw new Error('Choose an object with one uniquely named 3DS mesh.');
  return output;
}
