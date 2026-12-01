import assert from 'node:assert/strict';
import test from 'node:test';
import ManifoldModule from 'manifold-3d';
import { BoxGeometry, Mesh, Raycaster, Vector3 } from 'three';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { patternStl, type StlHolePattern } from '../src/client/viewers/stl-pattern.ts';
import { readStlSolid } from '../src/client/viewers/stl-geometry-edits.ts';

const engine = await ManifoldModule();
engine.setup();
const loader = new STLLoader();
const source = new TextEncoder().encode(
  new STLExporter().parse(new Mesh(new BoxGeometry(4, 4, 2))),
).buffer;
const pattern: StlHolePattern = {
  entry: [0, 0, 1],
  direction: [0, 0, -1],
  diameter: 0.4,
  depth: 3,
  columns: 2,
  rows: 2,
  pitchX: 1.2,
  pitchY: 0.9,
};

function hits(mesh: Mesh, x: number, y: number) {
  return new Raycaster(new Vector3(x, y, 2), new Vector3(0, 0, -1)).intersectObject(mesh);
}

test('cuts a centered rectangular through-hole pattern and preserves the original STL', () => {
  const original = source.slice(0);
  const output = patternStl(source, pattern, engine);
  const edited = new Mesh(loader.parse(output));

  for (const x of [-0.6, 0.6]) {
    for (const y of [-0.45, 0.45]) {
      assert.equal(hits(edited, x, y).length, 0);
    }
  }
  assert.ok(hits(edited, 0, 0).length);
  assert.deepEqual(source, original);
  assert.equal(output.byteLength, 84 + 50 * new DataView(output).getUint32(80, true));
  const reopened = readStlSolid(output, engine);
  try {
    assert.ok(reopened.volume() < 32);
    assert.ok(reopened.volume() > 30);
  } finally {
    reopened.delete();
  }
});

test('projects the column direction into the selected plane and produces blind holes', () => {
  const edited = new Mesh(
    loader.parse(
      patternStl(source, { ...pattern, xDirection: [0, 1, 2], rows: 1, depth: 0.75 }, engine),
    ),
  );

  for (const y of [-0.6, 0.6]) {
    assert.equal(hits(edited, 0, y)[0]?.point.z, 0.25);
  }
  assert.equal(hits(edited, 0.6, 0)[0]?.point.z, 1);
});

test('rejects partially intersecting tool placements, invalid directions and oversized patterns', () => {
  const original = source.slice(0);
  assert.throws(
    () => patternStl(source, { ...pattern, entry: [1.25, 0, 1], rows: 1, pitchX: 2 }, engine),
    /row 1, column 2.*did not remove material/,
  );
  assert.deepEqual(source, original);
  assert.throws(() => patternStl(source, { ...pattern, pitchY: 0.4 }, engine), /Pitch must exceed/);
  assert.throws(
    () => patternStl(source, { ...pattern, xDirection: [5e-8, 0, 1] }, engine),
    /component along the face/,
  );
  assert.throws(
    () => patternStl(source, { ...pattern, columns: 8, rows: 5 }, engine),
    /up to 32 holes/,
  );
});
