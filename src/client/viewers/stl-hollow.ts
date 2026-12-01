import type { ManifoldToplevel } from 'manifold-3d';
import { BufferAttribute, BufferGeometry, DoubleSide, Ray, Vector3 } from 'three';
import { MeshBVH, type HitPointInfo } from 'three-mesh-bvh';
import {
  makeStlDrillCutter,
  readStlSolid,
  writeStlSolid,
  type Solid,
  type StlDrill,
} from './stl-geometry-edits';
import type { StlPoint } from './stl-mesh';

const maxGridCells = 350_000;
const maxDrains = 8;

export type StlHollow = {
  wallThickness: number;
  drains: StlDrill[];
  resolution?: number;
};

function expanded(point: StlPoint, distance: number): StlPoint {
  return [point[0] + distance, point[1] + distance, point[2] + distance];
}

function offsetGeometry(solid: Solid) {
  const { vertProperties, numProp, triVerts } = solid.getMesh();
  const positions = new Float32Array((vertProperties.length / numProp) * 3);
  for (let i = 0, j = 0; i < vertProperties.length; i += numProp, j += 3) {
    positions[j] = vertProperties[i];
    positions[j + 1] = vertProperties[i + 1];
    positions[j + 2] = vertProperties[i + 2];
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  geometry.setIndex(new BufferAttribute(triVerts, 1));
  return geometry;
}

export function offsetStlSolid(
  solid: Solid,
  distance: number,
  Manifold: ManifoldToplevel['Manifold'],
  resolution = Math.abs(distance) / 2,
): { solid: Solid; resolution: number } {
  if (!Number.isFinite(distance) || !distance) throw new Error('Use a finite nonzero STL offset.');
  if (!Number.isFinite(resolution) || resolution <= 0 || resolution > Math.abs(distance) / 2)
    throw new Error('Use a positive resolution no larger than half the offset distance.');

  const { min, max } = solid.boundingBox();
  const padding = Math.max(distance, 0) + 2 * resolution;
  const bounds = { min: expanded(min, -padding), max: expanded(max, padding) };
  if (
    [...bounds.min, ...bounds.max].some(
      (value) =>
        !Number.isFinite(Math.fround(value)) ||
        Math.fround(value + resolution) === Math.fround(value),
    )
  )
    throw new Error('The offset resolution is below the mesh coordinate precision.');

  const gridCells = bounds.max.reduce(
    (cells, value, i) => cells * (Math.ceil((value - bounds.min[i]) / resolution) + 2),
    1,
  );
  if (!Number.isFinite(gridCells) || gridCells > maxGridCells)
    throw new Error(
      'The STL offset grid exceeds 350,000 cells. Use a larger offset or a smaller mesh.',
    );

  const geometry = offsetGeometry(solid);
  try {
    const tree = new MeshBVH(geometry);
    const nearest: HitPointInfo = { point: new Vector3(), distance: 0, faceIndex: 0 };
    // A non-axis-aligned ray avoids hitting regular mesh edges and vertices in runs.
    const ray = new Ray(new Vector3(), new Vector3(1, Math.SQRT2, Math.sqrt(3)).normalize());
    const epsilon = resolution * 1e-8;

    const sampled = Manifold.levelSet(
      (point) => {
        ray.origin.set(...point);
        const hit = tree.closestPointToPoint(ray.origin, nearest);
        if (!hit) throw new Error('Could not sample the STL surface.');
        if (hit.distance <= epsilon) return 0;
        // A first hit on the back of an oriented face marks a ray leaving the solid.
        const crossing = tree.raycastFirst(ray, DoubleSide);
        return crossing?.face && crossing.face.normal.dot(ray.direction) > 0
          ? hit.distance
          : -hit.distance;
      },
      bounds,
      resolution,
      -distance,
    );

    let result: Solid | undefined;
    try {
      result = sampled.simplify(resolution / 32);
      if (
        result.status() !== 'NoError' ||
        result.isEmpty() ||
        !Number.isFinite(result.volume()) ||
        result.volume() <= 0
      )
        throw new Error('The requested offset leaves no valid solid at this resolution.');
      // An inset belongs inside the input, and an outset must enclose it.
      const escaped = distance < 0 ? result.subtract(solid) : solid.subtract(result);
      try {
        const escapedVolume = escaped.volume();
        if (
          escaped.status() !== 'NoError' ||
          !Number.isFinite(escapedVolume) ||
          escapedVolume > solid.volume() * 1e-9
        )
          throw new Error('The sampled offset crossed the source surface. Use a finer resolution.');
      } finally {
        escaped.delete();
      }

      const output = result;
      result = undefined;
      return { solid: output, resolution };
    } finally {
      result?.delete();
      sampled.delete();
    }
  } finally {
    geometry.dispose();
  }
}

export function hollowStl(
  source: ArrayBuffer,
  { wallThickness, resolution, drains }: StlHollow,
  engine: ManifoldToplevel,
) {
  if (!Number.isFinite(wallThickness) || wallThickness <= 0)
    throw new Error('Use a finite positive STL wall thickness.');
  if (drains.length > maxDrains) throw new Error('Use at most eight STL drain holes.');

  const solid = readStlSolid(source, engine);
  const owned = [solid];
  const own = (shape: Solid) => {
    owned.push(shape);
    return shape;
  };

  try {
    const { solid: cavity, resolution: gridEdge } = offsetStlSolid(
      solid,
      -wallThickness,
      engine.Manifold,
      resolution,
    );
    own(cavity);
    const sourceVolume = solid.volume();
    const cavityVolume = cavity.volume();
    const epsilon = sourceVolume * 1e-9;
    if (cavityVolume <= epsilon || sourceVolume - cavityVolume <= epsilon)
      throw new Error('The requested wall thickness leaves no usable cavity and shell.');

    let shell = own(solid.subtract(cavity));
    for (const [index, drain] of drains.entries()) {
      const cutter = makeStlDrillCutter(drain, engine.Manifold, own);
      const inside = own(cutter.intersect(cavity));
      const outside = own(cutter.subtract(solid));
      const next = own(shell.subtract(cutter));
      const invalid = [inside, outside, next].some((shape) => shape.status() !== 'NoError');
      if (
        invalid ||
        inside.volume() <= epsilon ||
        outside.volume() <= epsilon ||
        shell.volume() - next.volume() <= epsilon
      ) {
        throw new Error(
          `Drain ${index + 1} must remove shell material and reach both the cavity and the exterior.`,
        );
      }
      shell = next;
    }

    return {
      bytes: writeStlSolid(shell),
      report: {
        wallThickness,
        resolution: gridEdge,
        drains: drains.length,
        cavityVolume,
        materialVolume: shell.volume(),
      },
    };
  } finally {
    for (const shape of owned.reverse()) shape.delete();
  }
}
