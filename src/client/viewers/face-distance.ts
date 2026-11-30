import { Box3, BufferAttribute, BufferGeometry, Vector3 } from 'three';
import { ExtendedTriangle, MeshBVH } from 'three-mesh-bvh';

export type SurfaceGap = { distance: number; worldDelta: [number, number, number] };

function boxGapSquared(a: Box3, b: Box3) {
  const x = Math.max(0, a.min.x - b.max.x, b.min.x - a.max.x);
  const y = Math.max(0, a.min.y - b.max.y, b.min.y - a.max.y);
  const z = Math.max(0, a.min.z - b.max.z, b.min.z - a.max.z);
  return x * x + y * y + z * z;
}

// The worker owns these world-space buffers. Center and scale both together so
// the intersection tolerances also work for tiny parts and offset CAD scenes.
export function minimumFaceGap(first: Float64Array, second: Float64Array): SurfaceGap {
  const geometry = (array: Float64Array) =>
    new BufferGeometry().setAttribute('position', new BufferAttribute(array, 3));
  const faces = [geometry(first), geometry(second)];
  const origin = new Vector3().fromArray(first);
  const size = new Vector3();
  let scale = 0;
  for (const face of faces) {
    face.translate(-origin.x, -origin.y, -origin.z);
    face.computeBoundingBox();
    face.boundingBox!.getSize(size);
    scale = Math.max(scale, size.x, size.y, size.z);
  }
  if (!Number.isFinite(scale) || scale === 0)
    throw new Error('The selected faces have no measurable surface.');
  for (const face of faces) face.scale(1 / scale, 1 / scale, 1 / scale);

  const swapped = second.length > first.length;
  const tree = new MeshBVH(faces[swapped ? 1 : 0]);
  const query = faces[swapped ? 0 : 1].getAttribute('position');
  const triangle = new ExtendedTriangle();
  const box = new Box3();
  const onTree = new Vector3(),
    onQuery = new Vector3(),
    delta = new Vector3();
  let best = Infinity;
  for (let i = 0; i < query.count && best > 0; i += 3) {
    triangle.a.fromBufferAttribute(query, i);
    triangle.b.fromBufferAttribute(query, i + 1);
    triangle.c.fromBufferAttribute(query, i + 2);
    triangle.needsUpdate = true;
    box.setFromPoints([triangle.a, triangle.b, triangle.c]);
    tree.shapecast({
      boundsTraverseOrder: (bounds) => boxGapSquared(box, bounds),
      intersectsBounds: (_bounds, _leaf, score) => (score ?? 0) < best * best,
      intersectsTriangle(candidate) {
        const distance = candidate.distanceToTriangle(triangle, onTree, onQuery);
        if (distance < best) {
          best = distance;
          delta.subVectors(onQuery, onTree);
        }
        return best === 0;
      },
    });
  }
  if (!Number.isFinite(best)) throw new Error('The selected faces have no measurable surface.');
  // Intersecting faces have no unique closest pair or displacement direction.
  if (best === 0) delta.set(0, 0, 0);
  return {
    distance: best * scale,
    worldDelta: delta.multiplyScalar(swapped ? -scale : scale).toArray(),
  };
}
