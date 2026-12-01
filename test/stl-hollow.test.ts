import assert from 'node:assert/strict';
import test from 'node:test';
import ManifoldModule from 'manifold-3d';
import {
  readStlSolid,
  writeStlSolid,
  type StlDrill,
} from '../src/client/viewers/stl-geometry-edits.ts';
import { hollowStl, offsetStlSolid } from '../src/client/viewers/stl-hollow.ts';

const engine = await ManifoldModule();
engine.setup();
const { Manifold } = engine;

function cube() {
  const box = Manifold.cube([8, 8, 8], true);
  try {
    return writeStlSolid(box);
  } finally {
    box.delete();
  }
}

const drain: StlDrill = { entry: [0, 0, -4], direction: [0, 0, 1], diameter: 2, depth: 2 };

test('hollows a cube with a sampled inset and preserves the exterior', () => {
  const result = hollowStl(cube(), { wallThickness: 1, drains: [] }, engine);
  const shell = readStlSolid(result.bytes, engine);
  const probe = Manifold.cube([5.8, 5.8, 5.8], true);
  const inside = shell.intersect(probe);
  try {
    assert.deepEqual(shell.boundingBox(), { min: [-4, -4, -4], max: [4, 4, 4] });
    assert.ok(inside.volume() < 0.01);
    assert.ok(Math.abs(result.report.cavityVolume - 216) < 5);
    assert.ok(Math.abs(result.report.materialVolume - (512 - 216)) < 5);
    assert.equal(result.report.resolution, 0.5);
    assert.equal(result.report.drains, 0);
  } finally {
    inside.delete();
    probe.delete();
    shell.delete();
  }
});

test('drills a connected drain and rejects openings that stop in the wall', () => {
  const source = cube();
  const result = hollowStl(source, { wallThickness: 1, drains: [drain] }, engine);
  const shell = readStlSolid(result.bytes, engine);
  const shaft = Manifold.cylinder(2, 0.5);
  const probe = shaft.translate([0, 0, -4.25]);
  const obstruction = shell.intersect(probe);
  try {
    assert.ok(obstruction.isEmpty());
    assert.equal(result.report.drains, 1);
  } finally {
    obstruction.delete();
    probe.delete();
    shaft.delete();
    shell.delete();
  }
  assert.throws(
    () => hollowStl(source, { wallThickness: 1, drains: [{ ...drain, depth: 0.2 }] }, engine),
    /reach both the cavity and the exterior/,
  );
  assert.throws(
    () =>
      hollowStl(source, { wallThickness: 1, drains: [{ ...drain, entry: [0, 0, -3.5] }] }, engine),
    /reach both the cavity and the exterior/,
  );
});

test('bounds the sampling workload and rejects thickness that fills the model', () => {
  const source = cube();
  assert.throws(
    () => hollowStl(source, { wallThickness: 0.01, drains: [] }, engine),
    /grid exceeds/,
  );
  assert.throws(
    () => hollowStl(source, { wallThickness: 5, drains: [] }, engine),
    /no valid solid/,
  );
  assert.throws(
    () => hollowStl(source, { wallThickness: 1, resolution: 0.75, drains: [] }, engine),
    /half the offset distance/,
  );
});

test('outsets a closed mesh for approximate Boolean clearance', () => {
  const solid = readStlSolid(cube(), engine);
  const { solid: offset, resolution } = offsetStlSolid(solid, 0.5, Manifold);
  try {
    assert.equal(resolution, 0.25);
    assert.ok(offset.volume() > solid.volume());
    assert.ok(Math.abs(offset.boundingBox().max[0] - 4.5) <= resolution);
  } finally {
    offset.delete();
    solid.delete();
  }
});

test('preserves the wall around a concave notch', () => {
  const box = Manifold.cube([8, 8, 8], true);
  const notch = Manifold.cube([5, 5, 10]);
  const cutter = notch.translate([0, 0, -5]);
  const concave = box.subtract(cutter);
  const { bytes } = hollowStl(writeStlSolid(concave), { wallThickness: 0.75, drains: [] }, engine);
  const shell = readStlSolid(bytes, engine);
  const marker = Manifold.cube([0.1, 0.1, 0.1], true);
  const cavityProbe = marker.translate([-2, 2, 0]);
  const wallProbe = marker.translate([-0.25, 2, 0]);
  const cavityHit = shell.intersect(cavityProbe);
  const wallHit = shell.intersect(wallProbe);
  try {
    assert.ok(cavityHit.isEmpty());
    assert.ok(wallHit.volume() > 0);
  } finally {
    for (const shape of [
      wallHit,
      cavityHit,
      wallProbe,
      cavityProbe,
      marker,
      shell,
      concave,
      cutter,
      notch,
      box,
    ])
      shape.delete();
  }
});
