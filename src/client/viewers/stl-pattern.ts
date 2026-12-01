import type { ManifoldToplevel } from 'manifold-3d';
import { Vector3 } from 'three';
import {
  makeStlDrillCutter,
  readStlSolid,
  writeStlSolid,
  type Solid,
  type StlDrill,
} from './stl-geometry-edits';
import { stlTriangleLimit, type StlPoint } from './stl-mesh';

export type StlHolePattern = StlDrill & {
  columns: number;
  rows: number;
  pitchX: number;
  pitchY: number;
  xDirection?: StlPoint;
};

function unitVector(point: StlPoint) {
  const length = Math.hypot(...point);
  if (length === 0 || !Number.isFinite(length))
    throw new Error('Use a nonzero finite pattern direction.');
  return new Vector3(point[0] / length, point[1] / length, point[2] / length);
}

export function patternStl(
  source: ArrayBuffer,
  pattern: StlHolePattern,
  engine: ManifoldToplevel,
): ArrayBuffer {
  const { columns, rows, pitchX, pitchY, diameter, entry } = pattern;
  if (
    ![columns, rows].every((count) => Number.isInteger(count) && count >= 1 && count <= 8) ||
    columns * rows > 32
  ) {
    throw new Error('Use 1 to 8 rows and columns and up to 32 holes.');
  }
  if (![pitchX, pitchY].every((pitch) => Number.isFinite(pitch) && pitch > 0))
    throw new Error('Use positive finite pitches.');
  if ((columns > 1 && pitchX <= diameter) || (rows > 1 && pitchY <= diameter))
    throw new Error('Pitch must exceed the hole diameter along each repeated axis.');

  const inward = unitVector(pattern.direction);
  const defaultColumnDirection: StlPoint = Math.abs(inward.x) < 0.99 ? [1, 0, 0] : [0, 1, 0];
  const x = unitVector(pattern.xDirection ?? defaultColumnDirection);
  x.addScaledVector(inward, -x.dot(inward));
  if (x.lengthSq() < 1e-12)
    throw new Error('The column direction must have a component along the face.');
  x.normalize();
  const y = new Vector3().crossVectors(x, inward);
  const center = new Vector3(...entry);
  const direction = inward.toArray();

  let solid = readStlSolid(source, engine);
  try {
    let previousVolume = solid.volume();
    const tolerance = previousVolume * 1e-9;
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const point = center
          .clone()
          .addScaledVector(x, (column - (columns - 1) / 2) * pitchX)
          .addScaledVector(y, (row - (rows - 1) / 2) * pitchY);
        const transient: Solid[] = [];
        const own = (handle: Solid) => {
          transient.push(handle);
          return handle;
        };
        try {
          const cutter = makeStlDrillCutter(
            { entry: point.toArray(), direction, diameter, depth: pattern.depth },
            engine.Manifold,
            own,
          );
          const next = own(solid.subtract(cutter));
          const location = `row ${row + 1}, column ${column + 1}`;
          const volume = next.volume();
          if (
            next.status() !== 'NoError' ||
            next.isEmpty() ||
            !Number.isFinite(volume) ||
            volume <= 0
          ) {
            throw new Error(`The cut at ${location} left no valid solid geometry.`);
          }
          if (previousVolume - volume <= tolerance)
            throw new Error(`The cut at ${location} did not remove material.`);
          if (next.numTri() > stlTriangleLimit)
            throw new Error('The STL hole pattern exceeds the 50,000 triangle limit.');
          solid.delete();
          solid = next;
          transient.pop();
          previousVolume = volume;
        } finally {
          for (const handle of transient.reverse()) handle.delete();
        }
      }
    }
    return writeStlSolid(solid);
  } finally {
    solid.delete();
  }
}
