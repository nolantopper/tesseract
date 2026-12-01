import { stlTriangleLimit, writeStlMesh } from './stl-mesh';

type CadMesh = {
  attributes: { position: { array: number[] } };
  index: { array: number[] };
};

export type StepMeshExport = { mesh?: number; toleranceMm?: number };

export function exportStepMesh(meshes: CadMesh[], selected?: number) {
  const parts = selected === undefined ? meshes : [meshes[selected]];
  if (!parts.length || parts.some((part) => !part))
    throw new Error('The selected STEP part is unavailable.');

  let triangles = 0;
  let vertices = 0;
  for (const part of parts) {
    const count = part.attributes.position.array.length / 3;
    const faces = part.index.array.length / 3;
    if (!Number.isInteger(count) || !Number.isInteger(faces))
      throw new Error('STEP tessellation returned malformed geometry.');
    triangles += faces;
    vertices += count;
  }
  if (triangles > stlTriangleLimit || vertices > 6_000_000)
    throw new Error('STEP mesh export supports up to 50,000 triangles and 6 million vertices.');
  const positions = new Float32Array(vertices * 3);
  const indices = new Uint32Array(triangles * 3);
  let vertexOffset = 0;
  let indexOffset = 0;
  for (const part of parts) {
    const points = part.attributes.position.array;
    positions.set(points, vertexOffset * 3);
    for (const index of part.index.array) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= points.length / 3)
        throw new Error('STEP tessellation returned an invalid face index.');
      indices[indexOffset++] = index + vertexOffset;
    }
    vertexOffset += points.length / 3;
  }
  return writeStlMesh(positions, indices);
}
