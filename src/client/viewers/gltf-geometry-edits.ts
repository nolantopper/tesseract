import type { ManifoldToplevel } from 'manifold-3d';
import { packGlb, unpackGlb } from './glb-edits';

export type GlbDrillTarget = { node: number; primitive: number };
export type GlbDrill = {
  center: [number, number, number];
  axis: 'x' | 'y' | 'z';
  radius: number;
  depth: number;
};

type Accessor = {
  bufferView: number;
  byteOffset?: number;
  count: number;
  componentType: number;
  type: string;
  normalized?: boolean;
  sparse?: unknown;
  min?: number[];
  max?: number[];
};
type BufferView = {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
  target?: number;
  extensions?: unknown;
};
type Primitive = {
  attributes: Record<string, number>;
  indices?: number;
  material?: number;
  mode?: number;
  targets?: unknown;
  extensions?: unknown;
};
type GeometryDocument = {
  accessors?: Accessor[];
  bufferViews?: BufferView[];
  buffers?: { byteLength: number; uri?: string }[];
  nodes?: { mesh?: number; skin?: number }[];
  meshes?: { primitives: Primitive[]; weights?: unknown; extensions?: unknown }[];
  materials?: {
    normalTexture?: unknown;
    occlusionTexture?: unknown;
    emissiveTexture?: unknown;
    extensions?: unknown;
    pbrMetallicRoughness?: {
      baseColorTexture?: unknown;
      metallicRoughnessTexture?: unknown;
    };
  }[];
};
const maxBytes = 64 * 1024 * 1024;
const maxTriangles = 50_000;
const binTag = 0x004e4942;

function readAccessor(
  document: GeometryDocument,
  bin: Uint8Array,
  index: number,
  kind: 'position' | 'index',
) {
  const accessor = document.accessors?.[index];
  if (!accessor || accessor.sparse || accessor.normalized)
    throw new Error('Drill requires ordinary embedded GLB position and index data.');
  const view = document.bufferViews?.[accessor.bufferView];
  const position = kind === 'position';
  const width = position ? 12 : { 5121: 1, 5123: 2, 5125: 4 }[accessor.componentType];
  const start = view?.byteOffset ?? 0;
  const offset = accessor.byteOffset ?? 0;
  if (
    !view ||
    view.buffer !== 0 ||
    view.extensions ||
    !width ||
    accessor.type !== (position ? 'VEC3' : 'SCALAR') ||
    (position && accessor.componentType !== 5126) ||
    (!position && view.byteStride !== undefined) ||
    ![start, offset, accessor.count, view.byteLength].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    ) ||
    accessor.count < 3 ||
    accessor.count > maxTriangles * 3 ||
    start + view.byteLength > bin.length
  )
    throw new Error('Drill requires valid embedded GLB geometry with up to 50,000 triangles.');
  const stride = view.byteStride ?? width;
  if (
    !Number.isSafeInteger(stride) ||
    stride < width ||
    offset + (accessor.count - 1) * stride + width > view.byteLength
  )
    throw new Error('The GLB geometry data is incomplete.');
  const bytes = new DataView(bin.buffer, bin.byteOffset + start + offset, view.byteLength - offset);
  return { bytes, count: accessor.count, readOffset: (item: number) => item * stride, width };
}

export function drillGlb(
  source: ArrayBuffer,
  target: GlbDrillTarget,
  drill: GlbDrill,
  engine: ManifoldToplevel,
): ArrayBuffer {
  if (source.byteLength > maxBytes) throw new Error('GLB exceeds the 64 MiB edit limit.');
  if (
    ![...drill.center, drill.radius, drill.depth].every(Number.isFinite) ||
    drill.radius <= 0 ||
    drill.depth <= 0
  )
    throw new Error('Set a finite drill center, positive radius, and positive depth.');
  const { document: gltf, tail } = unpackGlb(source);
  const doc: GeometryDocument = gltf;
  const node = doc.nodes?.[target.node];
  const mesh = doc.meshes?.[node?.mesh ?? -1];
  const primitive = mesh?.primitives[target.primitive];
  if (
    !node ||
    !mesh ||
    !primitive ||
    node.skin !== undefined ||
    mesh.weights ||
    mesh.extensions ||
    primitive.targets ||
    primitive.extensions ||
    (primitive.mode !== undefined && primitive.mode !== 4) ||
    primitive.attributes.POSITION === undefined ||
    Object.keys(primitive.attributes).some((name) => name !== 'POSITION' && name !== 'NORMAL')
  )
    throw new Error(
      'Drill requires a static GLB triangle primitive without textures or vertex colors.',
    );
  const material = doc.materials?.[primitive.material ?? -1];
  if (
    material?.normalTexture ||
    material?.emissiveTexture ||
    material?.occlusionTexture ||
    material?.pbrMetallicRoughness?.baseColorTexture ||
    material?.pbrMetallicRoughness?.metallicRoughnessTexture ||
    material?.extensions
  )
    throw new Error('Drill requires an untextured GLB material.');
  const buffer = doc.buffers?.[0];
  if (!buffer || buffer.uri !== undefined || tail.byteLength < 8)
    throw new Error('Drill requires an embedded GLB binary buffer.');
  const binHeader = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  const binLength = binHeader.getUint32(0, true);
  if (
    binHeader.getUint32(4, true) !== binTag ||
    binLength + 8 !== tail.length ||
    !Number.isSafeInteger(buffer.byteLength) ||
    buffer.byteLength < 0 ||
    buffer.byteLength > binLength ||
    binLength - buffer.byteLength > 3 ||
    binLength % 4 !== 0
  )
    throw new Error('The GLB binary buffer is invalid.');
  const bin = tail.subarray(8, 8 + buffer.byteLength);
  const positions = readAccessor(doc, bin, primitive.attributes.POSITION, 'position');
  const vertProperties = new Float32Array(positions.count * 3);
  for (let i = 0; i < positions.count; i += 1) {
    for (let component = 0; component < 3; component += 1) {
      const value = positions.bytes.getFloat32(positions.readOffset(i) + 4 * component, true);
      if (!Number.isFinite(value)) throw new Error('The GLB has invalid vertex coordinates.');
      vertProperties[i * 3 + component] = value;
    }
  }
  const indices =
    primitive.indices === undefined
      ? undefined
      : readAccessor(doc, bin, primitive.indices, 'index');
  const indexCount = indices?.count ?? positions.count;
  if (indexCount % 3 !== 0) throw new Error('The GLB has incomplete triangles.');
  const triVerts = new Uint32Array(indexCount);
  for (let i = 0; i < indexCount; i += 1) {
    const byte = indices?.readOffset(i) ?? 0;
    const vertex = !indices
      ? i
      : indices.width === 4
        ? indices.bytes.getUint32(byte, true)
        : indices.width === 2
          ? indices.bytes.getUint16(byte, true)
          : indices.bytes.getUint8(byte);
    if (vertex >= positions.count) throw new Error('The GLB has an invalid triangle index.');
    triVerts[i] = vertex;
  }

  const { Manifold, Mesh } = engine;
  const input = new Mesh({ numProp: 3, vertProperties, triVerts });
  input.merge();
  const solid = new Manifold(input);
  const handles = [solid];
  try {
    if (solid.status() !== 'NoError' || solid.isEmpty() || solid.volume() <= 0)
      throw new Error('Drill requires a closed, outward-facing solid mesh.');
    const shaft = Manifold.cylinder(drill.depth, drill.radius, drill.radius, 48, true);
    handles.push(shaft);
    const direction =
      drill.axis === 'x'
        ? shaft.rotate(0, 90, 0)
        : drill.axis === 'y'
          ? shaft.rotate(-90, 0, 0)
          : shaft;
    if (direction !== shaft) handles.push(direction);
    const cutter = direction.translate(drill.center);
    handles.push(cutter);
    const result = solid.subtract(cutter);
    handles.push(result);
    if (result.status() !== 'NoError' || result.isEmpty())
      throw new Error('The drill left no valid solid geometry.');
    const volume = solid.volume();
    if (volume - result.volume() <= volume * 1e-9)
      throw new Error(
        'The drill does not intersect the solid. Check its center, axis, radius, and depth.',
      );
    const shaded = result.calculateNormals(0, 30);
    handles.push(shaded);
    const geometry = shaded.getMesh();
    const count = geometry.vertProperties.length / geometry.numProp;
    const normalsOffset = binLength + count * 12;
    const indicesOffset = normalsOffset + count * 12;
    const finalLength = indicesOffset + geometry.triVerts.length * 4;
    if (finalLength + 8 > maxBytes)
      throw new Error('The drilled GLB exceeds the 64 MiB edit limit.');

    const editedTail = new Uint8Array(finalLength + 8);
    editedTail.set(bin, 8);
    const output = new DataView(editedTail.buffer);
    output.setUint32(0, finalLength, true);
    output.setUint32(4, binTag, true);
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < count; i += 1) {
      for (let component = 0; component < 3; component += 1) {
        const row = i * geometry.numProp + component;
        const value = geometry.vertProperties[row];
        const normal = geometry.vertProperties[row + 3];
        if (!Number.isFinite(value) || !Number.isFinite(normal))
          throw new Error('The drill produced invalid vertex data.');
        const offset = 8 + i * 12 + component * 4;
        output.setFloat32(binLength + offset, value, true);
        output.setFloat32(normalsOffset + offset, normal, true);
        min[component] = Math.min(min[component], value);
        max[component] = Math.max(max[component], value);
      }
    }
    geometry.triVerts.forEach((vertex, i) =>
      output.setUint32(8 + indicesOffset + 4 * i, vertex, true),
    );

    const views = doc.bufferViews!;
    const accessors = doc.accessors!;
    const positionView =
      views.push({ buffer: 0, byteOffset: binLength, byteLength: count * 12, target: 34962 }) - 1;
    const normalView =
      views.push({ buffer: 0, byteOffset: normalsOffset, byteLength: count * 12, target: 34962 }) -
      1;
    const indexView =
      views.push({
        buffer: 0,
        byteOffset: indicesOffset,
        byteLength: geometry.triVerts.length * 4,
        target: 34963,
      }) - 1;
    const POSITION =
      accessors.push({
        bufferView: positionView,
        componentType: 5126,
        count,
        type: 'VEC3',
        min,
        max,
      }) - 1;
    const NORMAL =
      accessors.push({ bufferView: normalView, componentType: 5126, count, type: 'VEC3' }) - 1;
    const editedIndices =
      accessors.push({
        bufferView: indexView,
        componentType: 5125,
        count: geometry.triVerts.length,
        type: 'SCALAR',
      }) - 1;
    const primitives = [...mesh.primitives];
    primitives[target.primitive] = {
      ...primitive,
      attributes: { POSITION, NORMAL },
      indices: editedIndices,
    };
    node.mesh = doc.meshes!.push({ ...mesh, primitives }) - 1;
    buffer.byteLength = finalLength;
    const edited = packGlb(gltf, editedTail);
    if (edited.byteLength > maxBytes)
      throw new Error('The drilled GLB exceeds the 64 MiB edit limit.');
    return edited;
  } finally {
    for (const handle of handles.reverse()) handle.delete();
  }
}
