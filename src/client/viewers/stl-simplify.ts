import type { ManifoldToplevel } from 'manifold-3d';
import { BufferAttribute, BufferGeometry, Vector3 } from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { readStlSolid, writeStlSolid, type Solid } from './stl-geometry-edits';
import { readStlMesh, stlTriangleLimit } from './stl-mesh';

export type StlSimplifyOptions = { targetTriangles: number; maxDeviation: number };

type IndexedMesh = ReturnType<typeof readStlMesh>;
type Candidate = { solid: Solid; triangles: number; tolerance: number };

const maxSearchSteps = 9;
const samplesPerKind = 2048;

function compareSurfaces(original: IndexedMesh, edited: IndexedMesh) {
  let sampledMaxDeviation = 0;
  let samples = 0;

  function sample(source: IndexedMesh, target: IndexedMesh) {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(target.positions, 3));
    geometry.setIndex(new BufferAttribute(target.indices, 1));
    try {
      const tree = new MeshBVH(geometry, { indirect: true });
      const point = new Vector3();
      const vertex = new Vector3();
      const hit = { point: new Vector3(), distance: 0, faceIndex: 0 };

      const check = () => {
        const result = tree.closestPointToPoint(point, hit);
        if (!result || !Number.isFinite(result.distance))
          throw new Error('Couldn’t compare the simplified and original STL surfaces.');
        sampledMaxDeviation = Math.max(sampledMaxDeviation, result.distance);
        samples++;
      };

      const vertices = source.positions.length / 3;
      const vertexSamples = Math.min(samplesPerKind, vertices);
      for (let i = 0; i < vertexSamples; i++) {
        point.fromArray(source.positions, 3 * Math.floor((i * vertices) / vertexSamples));
        check();
      }

      const triangles = source.indices.length / 3;
      const triangleSamples = Math.min(samplesPerKind, triangles);
      for (let i = 0; i < triangleSamples; i++) {
        const offset = 3 * Math.floor((i * triangles) / triangleSamples);
        point.fromArray(source.positions, 3 * source.indices[offset]);
        point.add(vertex.fromArray(source.positions, 3 * source.indices[offset + 1]));
        point.add(vertex.fromArray(source.positions, 3 * source.indices[offset + 2]));
        point.divideScalar(3);
        check();
      }
    } finally {
      geometry.dispose();
    }
  }

  sample(original, edited);
  sample(edited, original);
  return { sampledMaxDeviation, samples };
}

function prefer(candidate: Candidate, best: Candidate, target: number) {
  if (candidate.triangles <= target)
    return best.triangles > target || candidate.tolerance < best.tolerance;
  if (best.triangles <= target) return false;
  return candidate.triangles < best.triangles;
}

export function simplifyStl(
  source: ArrayBuffer,
  { targetTriangles, maxDeviation }: StlSimplifyOptions,
  engine: ManifoldToplevel,
) {
  if (
    !Number.isInteger(targetTriangles) ||
    targetTriangles < 4 ||
    targetTriangles > stlTriangleLimit
  )
    throw new Error('Set an STL triangle target between 4 and 50,000.');
  if (!Number.isFinite(Math.fround(maxDeviation)) || maxDeviation <= 0)
    throw new Error('Set a positive maximum deviation in model units.');

  const original = readStlMesh(source);
  const beforeTriangles = original.indices.length / 3;
  if (beforeTriangles <= targetTriangles)
    throw new Error('The STL already meets the triangle target.');
  const solid = readStlSolid(source, engine);
  let best: Candidate | undefined;
  try {
    let low = solid.tolerance();
    let high = maxDeviation;
    let tolerance = high;
    if (high < low)
      throw new Error('Maximum deviation is below the mesh kernel’s working precision.');

    for (let step = 0; step < maxSearchSteps; step++) {
      const simplified = solid.simplify(tolerance);
      const triangles = simplified.numTri();
      const volume = simplified.volume();
      const valid =
        simplified.status() === 'NoError' &&
        !simplified.isEmpty() &&
        Number.isFinite(volume) &&
        volume > 0;
      const candidate = { solid: simplified, triangles, tolerance };
      if (
        valid &&
        triangles < beforeTriangles &&
        (!best || prefer(candidate, best, targetTriangles))
      ) {
        best?.solid.delete();
        best = candidate;
      } else {
        simplified.delete();
      }
      if (!valid || triangles <= targetTriangles) high = tolerance;
      else low = tolerance;
      const next = low + (high - low) / 2;
      if (next <= low || next >= high) break;
      tolerance = next;
    }

    if (!best) throw new Error('The STL could not be reduced within the requested deviation.');
    const bytes = writeStlSolid(best.solid);
    readStlSolid(bytes, engine).delete();
    const comparison = compareSurfaces(original, readStlMesh(bytes));
    if (comparison.sampledMaxDeviation > maxDeviation)
      throw new Error(
        'The simplified STL exceeded the requested deviation in the surface comparison.',
      );

    return {
      bytes,
      report: {
        beforeTriangles,
        afterTriangles: best.triangles,
        targetTriangles,
        targetMet: best.triangles <= targetTriangles,
        toleranceUsed: best.tolerance,
        ...comparison,
      },
    };
  } finally {
    best?.solid.delete();
    solid.delete();
  }
}
