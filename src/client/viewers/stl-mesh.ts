import { Vector3 } from 'three';

export type StlPoint = [number, number, number];

export const stlEditLimit = 16 * 1024 * 1024;
export const stlTriangleLimit = 50_000;
const binaryHeaderBytes = 84;
const binaryFacetBytes = 50;
const coordinate = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

export function readStlMesh(source: ArrayBuffer) {
  if (source.byteLength > stlEditLimit) throw new Error('The STL exceeds the 16 MiB edit limit.');
  const positions: number[] = [];
  const indices: number[] = [];
  const vertices = new Map<string, number>();
  const vertex = (x: number, y: number, z: number) => {
    const point = [Math.fround(x), Math.fround(y), Math.fround(z)];
    if (!point.every(Number.isFinite)) throw new Error('The STL contains invalid coordinates.');
    const key = point.join(',');
    let index = vertices.get(key);
    if (index === undefined) {
      index = vertices.size;
      vertices.set(key, index);
      positions.push(...point);
    }
    indices.push(index);
    if (indices.length > stlTriangleLimit * 3)
      throw new Error('STL editing supports up to 50,000 triangles.');
  };

  const bytes = new DataView(source);
  const facets = bytes.byteLength >= binaryHeaderBytes ? bytes.getUint32(80, true) : -1;
  if (facets >= 0 && binaryHeaderBytes + binaryFacetBytes * facets === source.byteLength) {
    if (facets > stlTriangleLimit) throw new Error('STL editing supports up to 50,000 triangles.');
    const header = new TextDecoder('latin1').decode(new Uint8Array(source, 0, 80));
    if (/(?:COLOR|MATERIAL)=/i.test(header))
      throw new Error('STL editing requires binary STL without proprietary material data.');
    for (let i = 0; i < facets; i++) {
      const facet = binaryHeaderBytes + i * binaryFacetBytes;
      if (bytes.getUint16(facet + 48, true))
        throw new Error('STL editing requires binary facets without proprietary attributes.');
      for (let offset = facet + 12; offset < facet + 48; offset += 12)
        vertex(
          bytes.getFloat32(offset, true),
          bytes.getFloat32(offset + 4, true),
          bytes.getFloat32(offset + 8, true),
        );
    }
  } else {
    readAsciiStl(source, vertex);
  }

  if (!indices.length) throw new Error('The STL has no triangles to edit.');
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

function readAsciiStl(source: ArrayBuffer, vertex: (x: number, y: number, z: number) => void) {
  const invalid = () => new Error('The STL does not have a supported binary or ASCII layout.');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(source);
  } catch {
    throw invalid();
  }

  // Read one line at a time so a malformed file cannot allocate an array of lines.
  const linePattern = /[^\r\n]*(?:\r\n|[\r\n]|$)/y;
  const nextLine = () => {
    while (linePattern.lastIndex < text.length) {
      const line = linePattern.exec(text)![0].trim();
      if (line) return line;
    }
    return undefined;
  };
  const tuple = (line: string | undefined, prefix: RegExp): StlPoint => {
    if (!line || !prefix.test(line)) throw invalid();
    const fields = line.replace(prefix, '').split(/\s+/);
    if (fields.length !== 3 || !fields.every((field) => coordinate.test(field))) throw invalid();
    return [Number(fields[0]), Number(fields[1]), Number(fields[2])];
  };

  for (let solid = nextLine(); solid !== undefined; solid = nextLine()) {
    if (!/^solid(?:\s|$)/i.test(solid)) throw invalid();
    let line = nextLine();
    while (line && !/^endsolid(?:\s|$)/i.test(line)) {
      const normal = tuple(line, /^facet\s+normal\s+/i);
      if (!normal.every(Number.isFinite) || !/^outer\s+loop$/i.test(nextLine() ?? ''))
        throw invalid();
      for (let i = 0; i < 3; i++) vertex(...tuple(nextLine(), /^vertex\s+/i));
      if (!/^endloop$/i.test(nextLine() ?? '') || !/^endfacet$/i.test(nextLine() ?? ''))
        throw invalid();
      line = nextLine();
    }
    if (!line) throw invalid();
  }
}

export function writeStlMesh(positions: Float32Array, indices: Uint32Array, stride = 3) {
  if (!indices.length || indices.length % 3 || indices.length / 3 > stlTriangleLimit)
    throw new Error('Edited STL must have 1 to 50,000 triangles.');
  const bytes = new ArrayBuffer(binaryHeaderBytes + (indices.length / 3) * binaryFacetBytes);
  const output = new DataView(bytes);
  const a = new Vector3();
  const b = new Vector3();
  const c = new Vector3();
  const normal = new Vector3();
  const edge = new Vector3();
  const tuple = new Float32Array(12);
  output.setUint32(80, indices.length / 3, true);
  for (let i = 0; i < indices.length; i += 3) {
    const offset = binaryHeaderBytes + (i / 3) * binaryFacetBytes;
    a.fromArray(positions, indices[i] * stride);
    b.fromArray(positions, indices[i + 1] * stride);
    c.fromArray(positions, indices[i + 2] * stride);
    normal.subVectors(b, a).cross(edge.subVectors(c, a)).normalize();
    normal.toArray(tuple, 0);
    a.toArray(tuple, 3);
    b.toArray(tuple, 6);
    c.toArray(tuple, 9);
    if (!tuple.every(Number.isFinite) || !normal.lengthSq())
      throw new Error('The edit produced invalid STL triangles.');
    tuple.forEach((value, component) => output.setFloat32(offset + component * 4, value, true));
  }
  return bytes;
}
