import { readStlMesh, stlEditLimit, stlTriangleLimit } from './stl-mesh';

const coordinate = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

// The shared solid tools use binary STL as their working representation.
export function readObjSolidInput(bytes: ArrayBuffer) {
  if (bytes.byteLength > stlEditLimit) throw new Error('The OBJ exceeds the 16 MiB edit limit.');
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const positions: number[] = [];
  const indices: number[] = [];
  let name: string | undefined;
  const unsupported = () =>
    new Error(
      'OBJ solid edits require one plain triangle mesh with no materials, UVs, or authored normals.',
    );
  for (const match of source.matchAll(/[^\r\n]+/g)) {
    const line = match[0].split('#', 1)[0].trim();
    if (!line) continue;
    const [record, ...values] = line.split(/[\t ]+/);
    if (record === 'o' && name === undefined && values.length && !indices.length) {
      name = values.join(' ');
      if (/[\x00-\x1f\\]/.test(name)) throw unsupported();
    } else if (record === 's' && values.length === 1 && ['0', 'off'].includes(values[0])) {
      continue;
    } else if (record === 'v' && values.length === 3 && values.every((v) => coordinate.test(v))) {
      const point = values.map((v) => Math.fround(Number(v)));
      if (!point.every(Number.isFinite)) throw new Error('The OBJ contains invalid coordinates.');
      positions.push(...point);
      if (positions.length > 3 * 3 * stlTriangleLimit)
        throw new Error('The OBJ exceeds the vertex limit for solid edits.');
    } else if (
      record === 'f' &&
      values.length === 3 &&
      values.every((v) => /^-?[1-9]\d*$/.test(v))
    ) {
      const count = positions.length / 3;
      for (const value of values) {
        const index = Number(value);
        const resolved = index < 0 ? count + index : index - 1;
        if (!Number.isSafeInteger(resolved) || resolved < 0 || (index < 0 && resolved >= count))
          throw new Error('The OBJ has an invalid face index.');
        indices.push(resolved);
      }
      if (indices.length / 3 > stlTriangleLimit)
        throw new Error('OBJ solid edits support up to 50,000 triangles.');
    } else throw unsupported();
  }
  if (!indices.length) throw new Error('The OBJ has no triangles to edit.');
  const output = new ArrayBuffer(84 + (indices.length / 3) * 50);
  const view = new DataView(output);
  view.setUint32(80, indices.length / 3, true);
  // Keep invalid topology available to the mesh inspection and repair operations.
  for (let i = 0; i < indices.length; i++) {
    const vertex = indices[i] * 3;
    if (vertex >= positions.length) throw new Error('The OBJ has an invalid face index.');
    const offset = 96 + Math.floor(i / 3) * 50 + (i % 3) * 12;
    for (let axis = 0; axis < 3; axis++)
      view.setFloat32(offset + axis * 4, positions[vertex + axis], true);
  }
  return { bytes: output, name };
}

export function writeObjSolid(bytes: ArrayBuffer, name?: string) {
  const { positions, indices } = readStlMesh(bytes);
  const lines = name ? [`o ${name}\n`] : [];
  for (let i = 0; i < positions.length; i += 3)
    lines.push(`v ${positions[i]} ${positions[i + 1]} ${positions[i + 2]}\n`);
  for (let i = 0; i < indices.length; i += 3)
    lines.push(`f ${indices[i] + 1} ${indices[i + 1] + 1} ${indices[i + 2] + 1}\n`);
  return new TextEncoder().encode(lines.join('')).buffer;
}
