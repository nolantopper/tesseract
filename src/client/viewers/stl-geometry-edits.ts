import type { ManifoldToplevel } from 'manifold-3d';
import { Vector3 } from 'three';

import { readStlMesh, writeStlMesh, type StlPoint } from './stl-mesh';

export type StlDrill = {
  entry: StlPoint;
  direction: StlPoint;
  diameter: number;
  depth: number;
};

export type StlPrimitive = { kind: 'box'; size: StlPoint } | { kind: 'sphere'; diameter: number };

export type StlEdit =
  | ({ kind: 'drill' } & StlDrill)
  | { kind: 'trim'; point: StlPoint; normal: StlPoint }
  | { kind: 'add' | 'subtract'; center: StlPoint; shape: StlPrimitive };

export type Solid = InstanceType<ManifoldToplevel['Manifold']>;

function directionOf(direction: StlPoint) {
  const length = Math.hypot(...direction);
  if (!Number.isFinite(length) || length === 0) throw new Error('Use a nonzero finite direction.');
  return new Vector3(direction[0] / length, direction[1] / length, direction[2] / length);
}

function finitePoint(point: StlPoint) {
  return point.every((value) => Number.isFinite(Math.fround(value)));
}

function positiveSize(value: number) {
  const stored = Math.fround(value);
  return Number.isFinite(stored) && stored > 0;
}

export function makeStlDrillCutter(
  drill: StlDrill,
  Manifold: ManifoldToplevel['Manifold'],
  own: (value: Solid) => Solid,
) {
  const { entry, direction, diameter, depth } = drill;
  if (!finitePoint(entry) || !positiveSize(diameter / 2) || !positiveSize(depth))
    throw new Error('Use a finite entry point and positive diameter and depth.');
  const inward = directionOf(direction);
  const reference = Math.abs(inward.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0);
  const side = reference.cross(inward).normalize();
  const up = inward.clone().cross(side);
  // Extend the mouth outside the surface while keeping the requested inward depth.
  const overlap = Math.max(diameter * 1e-4, Math.hypot(...entry) * 2 ** -22);
  const start = new Vector3(...entry).addScaledVector(inward, -overlap);
  const radius = diameter / 2;
  const shaft = own(Manifold.cylinder(depth + overlap, radius, radius, 48));
  return own(
    shaft.transform([
      ...side.toArray(),
      0,
      ...up.toArray(),
      0,
      ...inward.toArray(),
      0,
      ...start.toArray(),
      1,
    ]),
  );
}

function applyEdit(
  solid: Solid,
  edit: StlEdit,
  Manifold: ManifoldToplevel['Manifold'],
  own: (value: Solid) => Solid,
) {
  if (edit.kind === 'trim') {
    if (!finitePoint(edit.point)) throw new Error('Use a finite point on the trim plane.');
    const normal = directionOf(edit.normal);
    return solid.trimByPlane(normal.toArray(), normal.dot(new Vector3(...edit.point)));
  }
  if (edit.kind === 'drill') {
    return solid.subtract(makeStlDrillCutter(edit, Manifold, own));
  }
  const { center, shape } = edit;
  if (!finitePoint(center)) throw new Error('Use a finite primitive center.');
  const dimensions = shape.kind === 'box' ? shape.size : [shape.diameter / 2];
  if (!dimensions.every(positiveSize)) throw new Error('Use positive primitive dimensions.');
  const primitive = own(
    shape.kind === 'box'
      ? Manifold.cube(shape.size, true)
      : Manifold.sphere(shape.diameter / 2, 32),
  );
  const tool = own(primitive.translate(center));
  return edit.kind === 'add' ? solid.add(tool) : solid.subtract(tool);
}

export function readStlSolid(source: ArrayBuffer, engine: ManifoldToplevel): Solid {
  const { positions, indices } = readStlMesh(source);
  const invalid = 'STL editing requires a closed, outward-facing solid mesh.';
  let solid: Solid;
  try {
    solid = new engine.Manifold(
      new engine.Mesh({ numProp: 3, vertProperties: positions, triVerts: indices }),
    );
  } catch (cause) {
    throw new Error(invalid, { cause });
  }
  try {
    checkSolid(solid, invalid);
    return solid;
  } catch (error) {
    solid.delete();
    throw error;
  }
}

function checkSolid(solid: Solid, error: string) {
  const volume = solid.volume();
  if (solid.status() !== 'NoError' || solid.isEmpty() || !Number.isFinite(volume) || volume <= 0)
    throw new Error(error);
  return volume;
}

export function writeStlSolid(solid: Solid): ArrayBuffer {
  checkSolid(solid, 'The edit left no valid solid geometry.');
  const { vertProperties, numProp, triVerts } = solid.getMesh();
  return writeStlMesh(vertProperties, triVerts, numProp);
}

export function editStl(source: ArrayBuffer, edit: StlEdit, engine: ManifoldToplevel): ArrayBuffer {
  const { Manifold } = engine;
  const solid = readStlSolid(source, engine);
  const handles = [solid];
  const own = (value: Solid) => {
    handles.push(value);
    return value;
  };
  try {
    const volume = solid.volume();
    const result = own(applyEdit(solid, edit, Manifold, own));
    const remaining = checkSolid(result, 'The edit left no valid solid geometry.');
    const volumeChange = edit.kind === 'add' ? remaining - volume : volume - remaining;
    if (volumeChange <= volume * 1e-9)
      throw new Error('The edit did not change the solid. Check the placement and dimensions.');
    return writeStlSolid(result);
  } finally {
    for (const handle of handles.reverse()) handle.delete();
  }
}
