import assert from 'node:assert/strict';
import test from 'node:test';
import { BoxGeometry, Mesh } from 'three';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';
import { inspectStl, repairStl } from '../src/client/viewers/stl-repair.ts';

function cube(offset = 0, segments = 1, size = 2) {
  const mesh = new Mesh(new BoxGeometry(size, size, size, segments, segments, segments));
  mesh.geometry.translate(offset, 0, 0);
  const bytes = new STLExporter().parse(mesh, { binary: true });
  return bytes.buffer.slice(0) as ArrayBuffer;
}

function facets(source: ArrayBuffer, keep: (offset: number) => boolean) {
  const kept: Uint8Array[] = [];
  for (let offset = 84; offset < source.byteLength; offset += 50) {
    if (keep(offset)) kept.push(new Uint8Array(source, offset, 50));
  }
  return assemble(kept);
}

function assemble(parts: Uint8Array[]) {
  const source = new ArrayBuffer(84 + parts.reduce((size, part) => size + part.length, 0));
  new DataView(source).setUint32(80, (source.byteLength - 84) / 50, true);
  let offset = 84;
  for (const part of parts) {
    new Uint8Array(source).set(part, offset);
    offset += part.length;
  }
  return source;
}

function isClosed(source: ArrayBuffer) {
  const info = inspectStl(source);
  assert.equal(info.boundaryEdges, 0);
  assert.equal(info.inconsistentWindingEdges, 0);
  assert.equal(info.nonManifoldEdges, 0);
  assert.equal(info.nonManifoldVertices, 0);
}

function reverseFace(source: ArrayBuffer, offset: number) {
  const vertices = new Uint8Array(source, offset + 24, 24);
  const middle = vertices.slice(0, 12);
  vertices.copyWithin(0, 12);
  vertices.set(middle, 12);
}

test('inspects a missing face and caps it only within the requested perimeter', () => {
  const open = facets(cube(), (offset) => offset >= 184);
  const report = inspectStl(open);
  assert.equal(report.triangles, 10);
  assert.equal(report.boundaryEdges, 4);
  assert.equal(report.boundaryLoops, 1);
  assert.deepEqual(report.boundaryPerimeterRange, { min: 8, max: 8 });
  assert.throws(() => repairStl(open, { maxHolePerimeter: 7 }), /open boundaries/);
  const fixed = repairStl(open, { maxHolePerimeter: 8 });
  assert.equal(inspectStl(fixed).triangles, 12);
  isClosed(fixed);
});

test('finds and corrects inconsistent winding and reverses an inward shell', () => {
  const mixed = cube();
  reverseFace(mixed, 84);
  assert.equal(inspectStl(mixed).inconsistentWindingEdges, 3);
  isClosed(repairStl(mixed, { orientFaces: true }));

  const inward = cube();
  for (let offset = 84; offset < inward.byteLength; offset += 50) reverseFace(inward, offset);
  assert.equal(inspectStl(inward).inwardFacing, true);
  const fixed = repairStl(inward, { orientFaces: true });
  assert.equal(inspectStl(fixed).inwardFacing, false);
  assert.deepEqual(fixed, repairStl(mixed, { orientFaces: true }));
});

test('confines fragment cleanup to separate shells at or below the triangle threshold', () => {
  const original = cube(0, 2);
  const shell = cube(5);
  const source = assemble([new Uint8Array(original, 84), new Uint8Array(shell, 84)]);
  const report = inspectStl(source);
  assert.equal(report.components, 2);
  assert.equal(report.largestComponentTriangles, 48);
  assert.throws(() => repairStl(source, { maxFragmentTriangles: 11 }), /no matching defects/);
  const repaired = repairStl(source, { maxFragmentTriangles: 12 });
  assert.equal(inspectStl(repaired).components, 1);
  assert.equal(inspectStl(repaired).triangles, 48);
  isClosed(repaired);
});

test('reports and explicitly removes duplicate and zero-area facets', () => {
  const original = cube();
  const duplicate = new Uint8Array(original, 84, 50);
  const degenerate = duplicate.slice();
  degenerate.copyWithin(24, 12, 24);
  const source = assemble([new Uint8Array(original, 84), duplicate, degenerate]);
  const report = inspectStl(source);
  assert.equal(report.nonManifoldEdges, 3);
  assert.equal(report.duplicateTriangles, 1);
  assert.equal(report.degenerateTriangles, 1);
  assert.throws(() => repairStl(source, { orientFaces: true }), /Non-manifold/);
  const repaired = repairStl(source, { removeInvalidTriangles: true });
  assert.equal(inspectStl(repaired).triangles, 12);
  isClosed(repaired);
});

test('detects closed shells connected at only one vertex', () => {
  const a = cube();
  const b = cube(2);
  const view = new DataView(b);
  for (let offset = 84; offset < b.byteLength; offset += 50) {
    for (const corner of [offset + 12, offset + 24, offset + 36]) {
      view.setFloat32(corner + 4, view.getFloat32(corner + 4, true) + 2, true);
      view.setFloat32(corner + 8, view.getFloat32(corner + 8, true) + 2, true);
    }
  }
  const source = assemble([new Uint8Array(a, 84), new Uint8Array(b, 84)]);
  const report = inspectStl(source);
  assert.equal(report.nonManifoldEdges, 0);
  assert.equal(report.nonManifoldVertices, 1);
  assert.throws(() => repairStl(source, { orientFaces: true }), /Non-manifold/);
});

test('leaves nonplanar and obstructed openings for manual repair', () => {
  const cornerOpening = facets(cube(), (offset) => offset !== 84 && offset !== 334);
  assert.equal(inspectStl(cornerOpening).boundaryLoops, 1);
  assert.throws(() => repairStl(cornerOpening, { maxHolePerimeter: 20 }), /not planar/);

  const open = facets(cube(), (offset) => offset >= 184);
  const obstruction = cube(1, 1, 1);
  const source = assemble([new Uint8Array(open, 84), new Uint8Array(obstruction, 84)]);
  assert.throws(() => repairStl(source, { maxHolePerimeter: 8 }), /intersect another surface/);
});
