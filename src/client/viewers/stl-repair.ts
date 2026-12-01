import { Box3, BufferAttribute, BufferGeometry, ShapeUtils, Vector2, Vector3 } from 'three';
import { ExtendedTriangle, MeshBVH } from 'three-mesh-bvh';
import { readStlMesh, stlTriangleLimit, writeStlMesh } from './stl-mesh';

export type StlRepairOptions = {
  orientFaces?: boolean;
  removeInvalidTriangles?: boolean;
  maxHolePerimeter?: number;
  maxFragmentTriangles?: number;
};

type Edge = { face: number; start: number; end: number; startCorner: number; endCorner: number };
type FaceLink = { face: number; flip: boolean };
type Mesh = ReturnType<typeof readStlMesh>;

function disjointSets(count: number) {
  const parents = Int32Array.from({ length: count }, (_, index) => index);
  const sizes = new Uint32Array(count).fill(1);
  function find(index: number) {
    while (index !== parents[index]) {
      parents[index] = parents[parents[index]];
      index = parents[index];
    }
    return index;
  }
  function join(first: number, second: number) {
    let a = find(first);
    let b = find(second);
    if (a === b) return;
    if (sizes[a] < sizes[b]) [a, b] = [b, a];
    parents[b] = a;
    sizes[a] += sizes[b];
  }
  return { find, join };
}

function boundaryLoops(edges: Edge[]) {
  const graph = new Map<number, number[]>();
  const visited = new Set<number>();
  const loops: number[][] = [];

  for (const { start, end } of edges) {
    if (!graph.has(start)) graph.set(start, []);
    if (!graph.has(end)) graph.set(end, []);
    graph.get(start)!.push(end);
    graph.get(end)!.push(start);
  }
  for (const [start, neighbors] of graph) {
    if (visited.has(start) || neighbors.length !== 2) continue;
    let previous = start;
    let current = neighbors[0];
    const path = [start];
    visited.add(start);
    while (!visited.has(current) && graph.get(current)!.length === 2) {
      path.push(current);
      visited.add(current);
      const next = graph.get(current)!.find((next) => next !== previous)!;
      previous = current;
      current = next;
    }
    if (current === start && path.length >= 3) loops.push(path);
  }
  return loops;
}

function topology({ positions, indices }: Mesh) {
  const vertexCount = positions.length / 3;
  const faceCount = indices.length / 3;
  const edgeKey = (a: number, b: number) => Math.min(a, b) * vertexCount + Math.max(a, b);
  const edges = new Map<number, Edge[]>();
  const faces = new Set<string>();
  const duplicate = new Set<number>();
  const degenerate = new Set<number>();
  const faceSets = disjointSets(faceCount);
  const vertexFans = disjointSets(indices.length);
  const links: FaceLink[][] = Array.from({ length: faceCount }, () => []);
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3();
  const boundary: Edge[] = [];
  const nonManifoldVertices = new Set<number>();
  let nonManifoldEdges = 0;
  let inconsistentWindingEdges = 0;

  for (let face = 0; face < faceCount; face++) {
    const corner = face * 3;
    const [p, q, r] = indices.subarray(corner, corner + 3);
    a.fromArray(positions, p * 3);
    b.fromArray(positions, q * 3);
    c.fromArray(positions, r * 3);
    if (b.sub(a).cross(c.sub(a)).lengthSq() === 0) {
      degenerate.add(face);
      continue;
    }
    const key = [p, q, r].sort((left, right) => left - right).join('/');
    if (faces.has(key)) duplicate.add(face);
    faces.add(key);
    for (let i = 0; i < 3; i++) {
      const startCorner = corner + i;
      const endCorner = corner + ((i + 1) % 3);
      const start = indices[startCorner];
      const end = indices[endCorner];
      const key = edgeKey(start, end);
      const use = { face, start, end, startCorner, endCorner };
      const found = edges.get(key);
      if (found) found.push(use);
      else edges.set(key, [use]);
    }
  }

  for (const uses of edges.values()) {
    const [first, second] = uses;
    if (uses.length === 1) {
      boundary.push(first);
      continue;
    }
    for (let i = 1; i < uses.length; i++) faceSets.join(first.face, uses[i].face);
    if (uses.length !== 2) {
      nonManifoldEdges++;
      nonManifoldVertices.add(first.start);
      nonManifoldVertices.add(first.end);
      continue;
    }
    const flip = first.start === second.start;
    if (flip) inconsistentWindingEdges++;
    links[first.face].push({ face: second.face, flip });
    links[second.face].push({ face: first.face, flip });
    vertexFans.join(first.startCorner, flip ? second.startCorner : second.endCorner);
    vertexFans.join(first.endCorner, flip ? second.endCorner : second.startCorner);
  }

  const components = new Map<number, number[]>();
  const firstFan = new Map<number, number>();
  for (let face = 0; face < faceCount; face++) {
    if (degenerate.has(face)) continue;
    const componentRoot = faceSets.find(face);
    const component = components.get(componentRoot);
    if (component) component.push(face);
    else components.set(componentRoot, [face]);
    for (let corner = face * 3; corner < face * 3 + 3; corner++) {
      const vertex = indices[corner];
      const fan = vertexFans.find(corner);
      const known = firstFan.get(vertex);
      if (known === undefined) firstFan.set(vertex, fan);
      else if (known !== fan) nonManifoldVertices.add(vertex);
    }
  }
  const shells = [...components.values()].sort((left, right) => right.length - left.length);
  const holes = boundaryLoops(boundary);
  return {
    report: {
      vertices: vertexCount,
      triangles: faceCount,
      components: shells.length,
      largestComponentTriangles: shells[0]?.length ?? 0,
      boundaryEdges: boundary.length,
      boundaryLoops: holes.length,
      nonManifoldEdges,
      nonManifoldVertices: nonManifoldVertices.size,
      inconsistentWindingEdges,
      degenerateTriangles: degenerate.size,
      duplicateTriangles: duplicate.size,
    },
    edges,
    edgeKey,
    shells,
    holes,
    links,
    degenerate,
    duplicate,
  };
}

export function inspectStl(source: ArrayBuffer) {
  const mesh = readStlMesh(source);
  const { report, holes } = topology(mesh);
  const singleClosedShell =
    report.components === 1 &&
    !report.boundaryEdges &&
    !report.nonManifoldEdges &&
    !report.nonManifoldVertices &&
    !report.inconsistentWindingEdges &&
    !report.degenerateTriangles &&
    !report.duplicateTriangles;
  return {
    ...report,
    ...(holes.length && { boundaryPerimeterRange: perimeterRange(mesh.positions, holes) }),
    ...(singleClosedShell && { inwardFacing: signedSixVolume(mesh) < 0 }),
  };
}

function loopPerimeter(positions: Float32Array, loop: number[]) {
  const first = new Vector3();
  const second = new Vector3().fromArray(positions, loop.at(-1)! * 3);
  let perimeter = 0;
  for (const vertex of loop) {
    first.copy(second);
    second.fromArray(positions, vertex * 3);
    perimeter += first.distanceTo(second);
  }
  return perimeter;
}

function perimeterRange(positions: Float32Array, holes: number[][]) {
  let min = Infinity;
  let max = 0;
  for (const loop of holes) {
    const perimeter = loopPerimeter(positions, loop);
    min = Math.min(min, perimeter);
    max = Math.max(max, perimeter);
  }
  return { min, max };
}

function reverseFace(indices: Uint32Array, face: number) {
  const corner = face * 3;
  [indices[corner + 1], indices[corner + 2]] = [indices[corner + 2], indices[corner + 1]];
}

function orientFaces(mesh: Mesh, info: ReturnType<typeof topology>) {
  const { indices } = mesh;
  const winding = new Int8Array(indices.length / 3).fill(-1);
  let changed = false;
  for (const faces of info.shells) {
    const queue = [faces[0]];
    winding[faces[0]] = 0;
    let flipped = 0;
    for (let index = 0; index < queue.length; index++) {
      const face = queue[index];
      flipped += winding[face];
      for (const link of info.links[face]) {
        const desired = winding[face] ^ Number(link.flip);
        if (winding[link.face] < 0) {
          winding[link.face] = desired;
          queue.push(link.face);
        } else if (winding[link.face] !== desired) {
          throw new Error('The remaining mesh is non-orientable.');
        }
      }
    }
    // Keep the established orientation of each shell to preserve nested cavities.
    const flipValue = flipped > queue.length / 2 ? 0 : 1;
    for (const face of queue) {
      if (winding[face] !== flipValue) continue;
      reverseFace(indices, face);
      changed = true;
    }
  }
  return changed;
}

function shellBounds({ positions, indices }: Mesh, component: number[]) {
  const bounds = new Box3();
  const point = new Vector3();
  for (const face of component) {
    for (let i = 0; i < 3; i++) {
      point.fromArray(positions, indices[face * 3 + i] * 3);
      bounds.expandByPoint(point);
    }
  }
  return bounds;
}

function removeFaces(mesh: Mesh, faces: Set<number>) {
  mesh.indices = mesh.indices.filter((_, corner) => !faces.has(Math.floor(corner / 3)));
}

function signedSixVolume({ positions, indices }: Mesh) {
  const origin = new Vector3().fromArray(positions, indices[0] * 3);
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3();
  let volume = 0;
  for (let i = 0; i < indices.length; i += 3) {
    a.fromArray(positions, indices[i] * 3).sub(origin);
    b.fromArray(positions, indices[i + 1] * 3).sub(origin);
    c.fromArray(positions, indices[i + 2] * 3).sub(origin);
    volume += a.dot(b.cross(c));
  }
  return volume;
}

function isSimple(outline: Vector2[]) {
  const side = (a: Vector2, b: Vector2, c: Vector2) =>
    (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  const overlap = (a: number, b: number, c: number, d: number) =>
    Math.max(Math.min(a, b), Math.min(c, d)) <= Math.min(Math.max(a, b), Math.max(c, d));
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i];
    const b = outline[(i + 1) % outline.length];
    for (let j = i + 2; j < outline.length; j++) {
      if (i === 0 && j === outline.length - 1) continue;
      const c = outline[j];
      const d = outline[(j + 1) % outline.length];
      if (
        overlap(a.x, b.x, c.x, d.x) &&
        overlap(a.y, b.y, c.y, d.y) &&
        side(a, b, c) * side(a, b, d) <= 0 &&
        side(c, d, a) * side(c, d, b) <= 0
      )
        return false;
    }
  }
  return true;
}

function capHole(positions: Float32Array, loop: number[], limit: number) {
  const perimeter = loopPerimeter(positions, loop);
  if (perimeter > limit) return [];
  if (loop.length > 256) throw new Error('A hole boundary exceeds 256 edges.');
  const points = loop.map((index) => new Vector3().fromArray(positions, index * 3));
  const origin = points[0].clone();
  for (const point of points) point.sub(origin);
  const normal = new Vector3();
  const cross = new Vector3();
  for (let i = 0; i < points.length; i++)
    normal.add(cross.crossVectors(points[i], points[(i + 1) % points.length]));
  normal.normalize();
  const tolerance = perimeter * 1e-7;
  if (normal.lengthSq() === 0 || points.some((point) => Math.abs(point.dot(normal)) > tolerance))
    throw new Error('A hole boundary is not planar.');
  const u = points[1].clone().normalize();
  const v = normal.clone().cross(u).normalize();
  const outline = points.map((point) => new Vector2(point.dot(u), point.dot(v)));
  const signedArea = ShapeUtils.area(outline);
  if (!isSimple(outline) || !signedArea) throw new Error('A hole boundary is not a simple loop.');
  const triangles = ShapeUtils.triangulateShape(outline, []);
  if (triangles.length !== loop.length - 2)
    throw new Error('A hole boundary could not be capped safely.');
  return triangles.flatMap(([i, j, k]) => {
    const a = outline[i],
      b = outline[j],
      c = outline[k];
    const signed = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    return signed * signedArea > 0 ? [loop[i], loop[j], loop[k]] : [loop[i], loop[k], loop[j]];
  });
}

function verifyCaps({ positions, indices }: Mesh, firstCap: number) {
  const geometry = new BufferGeometry()
    .setAttribute('position', new BufferAttribute(positions, 3))
    .setIndex(new BufferAttribute(indices, 1));
  try {
    const tree = new MeshBVH(geometry, { indirect: true });
    const triangle = new ExtendedTriangle();
    const innerCap = new ExtendedTriangle();
    const innerCandidate = new ExtendedTriangle();
    const center = new Vector3();
    const bounds = new Box3();
    // Ignore shared edges and corners while still testing adjacent interiors.
    const shrink = (from: ExtendedTriangle, to: ExtendedTriangle) => {
      from.getMidpoint(center);
      to.a.copy(from.a).lerp(center, 1e-6);
      to.b.copy(from.b).lerp(center, 1e-6);
      to.c.copy(from.c).lerp(center, 1e-6);
      to.needsUpdate = true;
    };
    for (let offset = firstCap; offset < indices.length; offset += 3) {
      const vertices = indices.subarray(offset, offset + 3);
      triangle.a.fromArray(positions, vertices[0] * 3);
      triangle.b.fromArray(positions, vertices[1] * 3);
      triangle.c.fromArray(positions, vertices[2] * 3);
      triangle.needsUpdate = true;
      shrink(triangle, innerCap);
      bounds.setFromPoints([triangle.a, triangle.b, triangle.c]);
      const crossing = tree.shapecast({
        intersectsBounds: (other) => bounds.intersectsBox(other),
        intersectsTriangle(candidate, index) {
          if (offset === index * 3) return false;
          const corners = indices.subarray(index * 3, index * 3 + 3);
          if (!vertices.some((vertex) => corners.includes(vertex)))
            return triangle.intersectsTriangle(candidate, null, true);
          shrink(candidate, innerCandidate);
          return innerCap.intersectsTriangle(innerCandidate, null, true);
        },
      });
      if (crossing) throw new Error('A hole cap would intersect another surface.');
    }
  } finally {
    geometry.dispose();
  }
}

export function repairStl(source: ArrayBuffer, options: StlRepairOptions): ArrayBuffer {
  const {
    orientFaces: orient,
    removeInvalidTriangles,
    maxHolePerimeter,
    maxFragmentTriangles,
  } = options;
  if (
    maxHolePerimeter !== undefined &&
    (!Number.isFinite(maxHolePerimeter) || maxHolePerimeter <= 0)
  )
    throw new Error('Use a positive maximum hole perimeter.');
  if (
    maxFragmentTriangles !== undefined &&
    (!Number.isSafeInteger(maxFragmentTriangles) ||
      maxFragmentTriangles < 1 ||
      maxFragmentTriangles > stlTriangleLimit)
  )
    throw new Error('Use a maximum fragment size from 1 to 50,000 triangles.');
  const mesh = readStlMesh(source);
  let info = topology(mesh);
  let changed = false;
  if (removeInvalidTriangles && (info.degenerate.size || info.duplicate.size)) {
    removeFaces(mesh, new Set([...info.degenerate, ...info.duplicate]));
    info = topology(mesh);
    changed = true;
  }
  if (maxFragmentTriangles !== undefined && info.shells.length > 1) {
    const largest = info.shells[0];
    const main = shellBounds(mesh, largest);
    const fragments = new Set<number>();
    for (const component of info.shells.slice(1)) {
      // Keep tied primary shells and nearby or nested geometry.
      if (
        component.length >= largest.length ||
        component.length > maxFragmentTriangles ||
        main.intersectsBox(shellBounds(mesh, component))
      )
        continue;
      for (const face of component) fragments.add(face);
    }
    if (fragments.size) {
      removeFaces(mesh, fragments);
      info = topology(mesh);
      changed = true;
    }
  }
  if (!mesh.indices.length) throw new Error('The repair removed all triangles.');
  if (info.report.nonManifoldEdges || info.report.nonManifoldVertices)
    throw new Error('Non-manifold edges or vertices remain after the requested cleanup.');

  if (orient && orientFaces(mesh, info)) {
    info = topology(mesh);
    changed = true;
  }
  if (maxHolePerimeter !== undefined && info.holes.length) {
    const caps: number[] = [];
    for (const loop of info.holes) {
      const edge = info.edges.get(info.edgeKey(loop[0], loop[1]))![0];
      caps.push(
        ...capHole(
          mesh.positions,
          edge.start === loop[0] ? [...loop].reverse() : loop,
          maxHolePerimeter,
        ),
      );
      if (mesh.indices.length + caps.length > stlTriangleLimit * 3)
        throw new Error('The repaired STL exceeds the 50,000 triangle limit.');
    }
    if (caps.length) {
      const firstCap = mesh.indices.length;
      const indices = new Uint32Array(firstCap + caps.length);
      indices.set(mesh.indices);
      indices.set(caps, firstCap);
      mesh.indices = indices;
      verifyCaps(mesh, firstCap);
      info = topology(mesh);
      changed = true;
    }
  }

  const report = info.report;
  if (
    report.boundaryEdges ||
    report.inconsistentWindingEdges ||
    report.degenerateTriangles ||
    report.duplicateTriangles ||
    report.nonManifoldEdges ||
    report.nonManifoldVertices
  )
    throw new Error('The requested repair leaves open boundaries or invalid faces.');
  if (report.components === 1) {
    const volume = signedSixVolume(mesh);
    if (!volume) throw new Error('The repaired STL has no enclosed volume.');
    if (volume < 0) {
      if (!orient) throw new Error('Face orientation must be repaired before saving this STL.');
      for (let face = 0; face < report.triangles; face++) reverseFace(mesh.indices, face);
      changed = true;
    }
  }
  if (!changed) throw new Error('The requested repair found no matching defects.');
  return writeStlMesh(mesh.positions, mesh.indices);
}
