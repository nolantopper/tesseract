import assert from 'node:assert/strict';
import test from 'node:test';
import ManifoldModule from 'manifold-3d';
import { BoxGeometry, Mesh } from 'three';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';
import { booleanStl } from '../src/client/viewers/stl-boolean.ts';
import { readStlSolid, writeStlSolid } from '../src/client/viewers/stl-geometry-edits.ts';

const engine = await ManifoldModule();
engine.setup();

function cube() {
  const solid = engine.Manifold.cube([2, 2, 2], true);
  try {
    return writeStlSolid(solid);
  } finally {
    solid.delete();
  }
}

test('uses the second STL in source coordinates and translates it for each Boolean operation', () => {
  const source = cube();
  const mesh = new Mesh(new BoxGeometry(2, 2, 2));
  const operand = new TextEncoder().encode(new STLExporter().parse(mesh)).buffer;
  const original = source.slice(0);
  const originalOperand = operand.slice(0);
  for (const [operation, volume, minX, maxX] of [
    ['add', 12, -1, 2],
    ['subtract', 4, -1, 0],
    ['intersect', 4, 0, 1],
  ] as const) {
    const output = booleanStl(source, operand, { operation, offset: [1, 0, 0] }, engine);
    const solid = readStlSolid(output, engine);
    try {
      assert.ok(Math.abs(solid.volume() - volume) < 1e-9);
      assert.deepEqual(solid.boundingBox(), { min: [minX, -1, -1], max: [maxX, 1, 1] });
    } finally {
      solid.delete();
    }
  }
  assert.deepEqual(source, original);
  assert.deepEqual(operand, originalOperand);
});

test('rejects empty or unchanged results and an invalid operand', () => {
  const source = cube();
  assert.throws(
    () => booleanStl(source, source, { operation: 'subtract' }, engine),
    /no valid solid geometry/,
  );
  assert.throws(
    () => booleanStl(source, source, { operation: 'intersect', offset: [4, 0, 0] }, engine),
    /no valid solid geometry/,
  );
  assert.throws(
    () => booleanStl(source, source, { operation: 'add' }, engine),
    /did not change the solid/,
  );
  assert.throws(
    () => booleanStl(source, source.slice(0, -1), { operation: 'add' }, engine),
    /Second STL/,
  );
});

test('expands the subtracting operand for approximate clearance', () => {
  const source = cube();
  const cut = booleanStl(
    source,
    source,
    {
      operation: 'subtract',
      offset: [1, 0, 0],
      clearance: 0.5,
    },
    engine,
  );
  const result = readStlSolid(cut, engine);
  try {
    assert.ok(Math.abs(result.boundingBox().max[0] + 0.5) <= 0.05);
    assert.ok(result.volume() < 4);
  } finally {
    result.delete();
  }
  assert.throws(
    () => booleanStl(source, source, { operation: 'add', clearance: 0.5 }, engine),
    /with STL subtraction/,
  );
});
