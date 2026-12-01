import assert from 'node:assert/strict';
import test from 'node:test';
import ManifoldModule from 'manifold-3d';
import { readStlSolid, writeStlSolid } from '../src/client/viewers/stl-geometry-edits.ts';
import { simplifyStl } from '../src/client/viewers/stl-simplify.ts';

const engine = await ManifoldModule();
engine.setup();

function sphere() {
  const solid = engine.Manifold.sphere(10, 40);
  try {
    return writeStlSolid(solid);
  } finally {
    solid.delete();
  }
}

test('simplifies a curved STL to the target within the deviation and reports sampled displacement', () => {
  const source = sphere();
  const original = source.slice(0);
  const { bytes, report } = simplifyStl(source, { targetTriangles: 300, maxDeviation: 1 }, engine);
  assert.deepEqual(source, original);
  assert.equal(report.beforeTriangles, new DataView(source).getUint32(80, true));
  assert.equal(report.afterTriangles, new DataView(bytes).getUint32(80, true));
  assert.equal(report.targetMet, true);
  assert.ok(report.afterTriangles <= report.targetTriangles);
  assert.ok(report.toleranceUsed < 1);
  assert.ok(report.sampledMaxDeviation > 0 && report.sampledMaxDeviation <= 1);
  assert.ok(report.samples > 0);
  const result = readStlSolid(bytes, engine);
  assert.equal(result.status(), 'NoError');
  result.delete();
});

test('reports when the requested triangle count cannot be reached under the tolerance', () => {
  const { report } = simplifyStl(sphere(), { targetTriangles: 300, maxDeviation: 0.25 }, engine);
  assert.equal(report.targetMet, false);
  assert.ok(report.afterTriangles > report.targetTriangles);
  assert.ok(report.afterTriangles < report.beforeTriangles);
  assert.ok(report.sampledMaxDeviation <= 0.25);
});

test('rejects invalid parameters and skips geometry rewrites when reduction is unnecessary or unavailable', () => {
  const source = sphere();
  const apply = (targetTriangles: number, maxDeviation: number) =>
    simplifyStl(source, { targetTriangles, maxDeviation }, engine);
  assert.throws(() => apply(3, 1), /triangle target/);
  assert.throws(() => apply(300, 0), /positive maximum deviation/);
  assert.throws(() => apply(50_000, 1), /already meets/);
  assert.throws(() => apply(300, 1e-20), /working precision/);
  assert.throws(() => apply(300, 0.001), /could not be reduced/);
});
