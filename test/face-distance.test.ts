import assert from 'node:assert/strict';
import test from 'node:test';
import { minimumFaceGap } from '../src/client/viewers/face-distance.js';

const gap = (a: number[], b: number[]) =>
  minimumFaceGap(Float64Array.from(a), Float64Array.from(b));
const tri = [0, 0, 0, 1, 0, 0, 0, 1, 0];

test('parallel faces measure normal spacing, including off-center overlap and tiny geometry', () => {
  const other = tri.map((v, i) => v + [0.3, 0.2, 0.01][i % 3]);
  for (const scale of [1e-7, 1, 1e5]) {
    const result = gap(
      tri.map((v) => v * scale),
      other.map((v) => v * scale),
    );
    assert.ok(Math.abs(result.distance / scale - 0.01) < 1e-10);
    assert.ok(Math.abs(result.worldDelta[2] / scale - 0.01) < 1e-10);
  }
});

test('finite coplanar faces can have a gap, while intersecting or overlapping faces touch', () => {
  assert.equal(gap(tri, [3, 0, 0, 4, 0, 0, 3, 1, 0]).distance, 2);
  assert.equal(gap(tri, [0, 0, 0, -1, 0, 0, 0, -1, 0]).distance, 0);
  assert.equal(gap(tri, [0.1, 0.1, 0, 0.5, 0.1, 0, 0.1, 0.5, 0]).distance, 0);
  assert.equal(gap(tri, [0.25, 0.25, -1, 0.25, 0.25, 1, 0.6, 0.25, 1]).distance, 0);
});

test('nearest edge interiors determine skew face clearance in either selection order', () => {
  const a = [-2, 0, 0, 2, 0, 0, 0, -1, 0];
  const b = [0, -2, 2, 0, 2, 2, 0, 0, 3];
  // Use different triangle counts to exercise both BVH orderings.
  const patch = Array.from({ length: 20 }, (_, i) =>
    a.map((n, j) => n + (j % 3 === 0 ? i * 4 : 0)),
  ).flat();
  for (const [first, second, z] of [
    [patch, b, 2],
    [b, patch, -2],
  ] as const) {
    const result = gap(first, second);
    assert.ok(Math.abs(result.distance - 2) < 1e-10);
    assert.ok(Math.abs(result.worldDelta[2] - z) < 1e-10);
  }
});
