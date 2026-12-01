import assert from 'node:assert/strict';
import test from 'node:test';
import ManifoldModule from 'manifold-3d';
import { BoxGeometry, Mesh, Raycaster, Vector3 } from 'three';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { editStl, type StlDrill } from '../src/client/viewers/stl-geometry-edits.ts';

const engine = await ManifoldModule();
engine.setup();
const drill: StlDrill = { entry: [0, 0, 1], direction: [0, 0, -1], diameter: 0.5, depth: 3 };
const loader = new STLLoader();
const drillStl = (source: ArrayBuffer, edit: StlDrill) =>
  editStl(source, { kind: 'drill', ...edit }, engine);

function cube(binary: boolean) {
  const box = new Mesh(new BoxGeometry(2, 2, 2));
  const exporter = new STLExporter();
  return binary
    ? new Uint8Array(exporter.parse(box, { binary: true }).buffer).slice().buffer
    : new TextEncoder().encode(exporter.parse(box)).buffer;
}

for (const binary of [true, false]) {
  test(`drills a closed ${binary ? 'binary' : 'ASCII'} STL and writes a reusable binary draft`, () => {
    const source = cube(binary);
    const original = source.slice(0);
    const output = drillStl(source, drill);
    assert.deepEqual(source, original);
    const faces = new DataView(output).getUint32(80, true);
    assert.equal(output.byteLength, 84 + faces * 50);

    const originalMesh = new Mesh(loader.parse(source));
    const drilledMesh = new Mesh(loader.parse(output));
    const ray = new Raycaster(new Vector3(0, 0, 2), new Vector3(0, 0, -1));
    assert.ok(ray.intersectObject(originalMesh).length);
    assert.equal(ray.intersectObject(drilledMesh).length, 0);
    ray.ray.origin.x = 0.5;
    assert.ok(ray.intersectObject(drilledMesh).length);
    assert.doesNotThrow(() => drillStl(output, { ...drill, entry: [0.5, 0, 1] }));
  });
}

test('a blind cut follows the supplied direction and stops at the requested depth', () => {
  const inward = new Vector3(1, 0, -1).normalize();
  const depth = 0.75;
  const output = drillStl(cube(true), { ...drill, direction: inward.toArray(), depth });
  const ray = new Raycaster(new Vector3(...drill.entry).addScaledVector(inward, -1), inward);
  const [cap] = ray.intersectObject(new Mesh(loader.parse(output)));
  assert.ok(cap);
  assert.ok(Math.abs(cap.distance - (1 + depth)) < 1e-6);
});

test('STL drilling reports unsupported geometry and cuts that make no change', () => {
  const source = cube(true);
  const incomplete = source.slice(0, -50);
  new DataView(incomplete).setUint32(80, 11, true);
  assert.throws(() => drillStl(incomplete, drill), /closed, outward-facing solid/);
  assert.throws(() => drillStl(source.slice(0, -1), drill), /supported binary or ASCII/);
  const colored = source.slice(0);
  new Uint8Array(colored).set(new TextEncoder().encode('COLOR='));
  assert.throws(() => drillStl(colored, drill), /proprietary material data/);
  assert.throws(() => drillStl(source, { ...drill, entry: [5, 0, 1] }), /did not change/);
  assert.throws(() => drillStl(source, { ...drill, direction: [0, 0, 0] }), /finite direction/);
});

function bounds(source: ArrayBuffer) {
  const geometry = loader.parse(source);
  geometry.computeBoundingBox();
  return geometry.boundingBox!;
}

test('trims either side of an offset plane and caps the resulting shell', () => {
  const source = cube(false);
  const negative = editStl(
    source,
    { kind: 'trim', point: [0, 0, 0.25], normal: [0, 0, -3] },
    engine,
  );
  const positive = editStl(
    source,
    { kind: 'trim', point: [0, 0, 0.25], normal: [0, 0, 3] },
    engine,
  );
  assert.equal(bounds(negative).max.z, 0.25);
  assert.equal(bounds(positive).min.z, 0.25);

  const ray = new Raycaster(new Vector3(0.1, 0.1, 2), new Vector3(0, 0, -1));
  assert.equal(ray.intersectObject(new Mesh(loader.parse(negative)))[0].point.z, 0.25);
});

test('adds a box and subtracts a sphere from the resulting draft', () => {
  const source = cube(true);
  const added = editStl(
    source,
    {
      kind: 'add',
      center: [1, 0, 0],
      shape: { kind: 'box', size: [2, 1, 1] },
    },
    engine,
  );
  assert.equal(bounds(added).max.x, 2);

  const cut = editStl(
    added,
    {
      kind: 'subtract',
      center: [2, 0, 0],
      shape: { kind: 'sphere', diameter: 0.75 },
    },
    engine,
  );
  const ray = new Raycaster(new Vector3(3, 0, 0), new Vector3(-1, 0, 0));
  assert.ok(ray.intersectObject(new Mesh(loader.parse(cut)))[0].point.x < 1.8);
  assert.equal(bounds(cut).max.x, 2);
  assert.equal(bounds(source).max.x, 1);
});

test('rejects empty trims, unchanged cuts and unusable dimensions', () => {
  const source = cube(true);
  assert.throws(
    () => editStl(source, { kind: 'trim', point: [2, 0, 0], normal: [1, 0, 0] }, engine),
    /no valid solid/,
  );
  assert.throws(
    () =>
      editStl(
        source,
        { kind: 'subtract', center: [4, 0, 0], shape: { kind: 'sphere', diameter: 1 } },
        engine,
      ),
    /did not change/,
  );
  assert.throws(
    () =>
      editStl(
        source,
        { kind: 'add', center: [1, 0, 0], shape: { kind: 'box', size: [2, 0, 1] } },
        engine,
      ),
    /positive primitive dimensions/,
  );
});
