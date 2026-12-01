import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync } from 'fflate';
import ManifoldModule from 'manifold-3d';
import { BoxGeometry, Mesh, Raycaster, Vector3 } from 'three';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { readStlSolid } from '../src/client/viewers/stl-geometry-edits.ts';
import { bundleStlSplit, splitStl } from '../src/client/viewers/stl-split.ts';

const engine = await ManifoldModule();
engine.setup();
const box = new Mesh(new BoxGeometry(2, 2, 2));
const source = new TextEncoder().encode(new STLExporter().parse(box)).buffer;
const loader = new STLLoader();

test('splits an STL into capped halves in the plane normal direction', () => {
  const { positive, negative } = splitStl(
    source,
    { point: [0, 0, 0.25], normal: [0, 0, -2] },
    engine,
  );
  const positiveMesh = new Mesh(loader.parse(positive));
  const negativeMesh = new Mesh(loader.parse(negative));
  const ray = new Raycaster(new Vector3(0.2, 0.3, 0.5), new Vector3(0, 0, -1));
  assert.equal(ray.intersectObject(positiveMesh)[0]?.point.z, 0.25);
  ray.set(new Vector3(0.2, 0.3, 0), new Vector3(0, 0, 1));
  assert.equal(ray.intersectObject(negativeMesh)[0]?.point.z, 0.25);

  for (const [bytes, expected] of [
    [positive, 5],
    [negative, 3],
  ] as const) {
    const solid = readStlSolid(bytes, engine);
    try {
      assert.ok(Math.abs(solid.volume() - expected) < 1e-6);
    } finally {
      solid.delete();
    }
  }
});

test('rejects a plane that cannot produce two pieces', () => {
  assert.throws(
    () => splitStl(source, { point: [2, 0, 0], normal: [1, 0, 0] }, engine),
    /two nonempty solids/,
  );
  assert.throws(
    () => splitStl(source, { point: [0, 0, 0], normal: [0, 0, 0] }, engine),
    /finite plane normal/,
  );
});

test('exports the two pieces with distinct portable names in one ZIP', () => {
  const parts = splitStl(source, { point: [0, 0, 0], normal: [1, 1, 0] }, engine);
  const archive = bundleStlSplit(parts, '..\\unknown/Box: sample.STL');
  const files = unzipSync(new Uint8Array(archive));
  assert.deepEqual(Object.keys(files).sort(), [
    'Box_ sample-negative.stl',
    'Box_ sample-positive.stl',
  ]);
  assert.deepEqual(files['Box_ sample-positive.stl'], new Uint8Array(parts.positive));
  assert.deepEqual(files['Box_ sample-negative.stl'], new Uint8Array(parts.negative));
});
