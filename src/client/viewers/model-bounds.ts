import {
  Box3,
  InstancedMesh,
  Matrix4,
  Mesh,
  Points,
  LineSegments,
  SkinnedMesh,
  Vector3,
} from 'three';

type Drawable = Mesh | Points | LineSegments;

export const bakedPartBounds = new WeakMap<Drawable, Matrix4>();

// A unit cube mapped into the drawable's own coordinates. Keep this frame when a
// loader bakes a parent transform into the vertex buffer.
export function partBounds(object: Drawable): Matrix4 {
  const baked = bakedPartBounds.get(object);
  if (baked) return baked.clone();
  const geometry = object.geometry;
  const position = geometry.getAttribute('position');
  const bounds = new Box3();
  const point = new Vector3();
  const size = new Vector3();
  const matrix = new Matrix4();
  if (object instanceof InstancedMesh || object instanceof SkinnedMesh) {
    object.computeBoundingBox();
    bounds.copy(object.boundingBox!);
  } else {
    const index = geometry.index;
    const start = geometry.drawRange.start;
    const end = Math.min(index?.count ?? position.count, start + geometry.drawRange.count);
    // A glTF primitive can reference a small subset of a shared position buffer.
    const vertex = (i: number, out: Vector3) => {
      const id = index ? index.getX(i) : i;
      return object instanceof Mesh
        ? object.getVertexPosition(id, out)
        : out.fromBufferAttribute(position, id);
    };
    for (let i = start; i < end; i++) bounds.expandByPoint(vertex(i, point));
    // Small baked meshes often have no authored orientation. Try the edge frames
    // of a representative face, retaining a candidate only if it fits more tightly.
    if (object instanceof Mesh && end - start >= 3 && end - start <= 12000) {
      const a = new Vector3(),
        b = new Vector3(),
        c = new Vector3();
      const ab = new Vector3(),
        ac = new Vector3(),
        normal = new Vector3();
      let largest = 0,
        seed = start;
      for (let i = start; i + 2 < end; i += 3) {
        vertex(i, a);
        ab.subVectors(vertex(i + 1, b), a);
        ac.subVectors(vertex(i + 2, c), a);
        const area = normal.crossVectors(ab, ac).lengthSq();
        if (area > largest) {
          largest = area;
          seed = i;
        }
      }
      if (largest > 0) {
        vertex(seed, a);
        vertex(seed + 1, b);
        vertex(seed + 2, c);
        normal.crossVectors(ab.subVectors(b, a), ac.subVectors(c, a)).normalize();
        const surfaceArea = (box: Box3) => {
          box.getSize(size);
          return size.x * size.y + size.y * size.z + size.z * size.x;
        };
        // Nearly symmetric parts stay aligned with their authored axes.
        let best = surfaceArea(bounds) * 0.98;
        const projected = new Vector3();
        for (const edge of [ab, ac, new Vector3().subVectors(c, b)]) {
          const x = edge.normalize();
          const y = new Vector3().crossVectors(normal, x);
          const candidate = new Box3();
          for (let i = start; i < end; i++) {
            vertex(i, point);
            candidate.expandByPoint(projected.set(point.dot(x), point.dot(y), point.dot(normal)));
          }
          const area = surfaceArea(candidate);
          if (area < best) {
            best = area;
            bounds.copy(candidate);
            matrix.makeBasis(x, y, normal);
          }
        }
      }
    }
  }
  const center = bounds.getCenter(point).applyMatrix4(matrix);
  return matrix.scale(bounds.getSize(size)).setPosition(center);
}
