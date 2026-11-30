import assert from 'node:assert/strict';
import test from 'node:test';
import { BoxGeometry, BufferGeometry, Float32BufferAttribute, Group, Mesh } from 'three';
import { faceOverlay, findFace, worldFaceVertices } from '../src/client/viewers/model-faces.js';
import { cadSurfaces } from '../src/client/viewers/model-parts.js';

test('face selection welds a planar mesh surface without selecting coplanar disconnected triangles', () => {
  const geometry = new BufferGeometry().setAttribute(
    'position',
    new Float32BufferAttribute(
      [
        0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 2, 0, 0, 3,
        1, 0, 2, 1, 0,
      ],
      3,
    ),
  );
  const mesh = new Mesh(geometry);
  const face = findFace(mesh, 1)!;
  assert.deepEqual(face, { kind: 'planar', index: 0, triangles: [0, 1] });
  assert.deepEqual(findFace(mesh, 0), face);
  assert.equal(faceOverlay(mesh, face).lines.length, 4 * 6);
  assert.deepEqual(findFace(mesh, 3), { kind: 'triangle', index: 3, triangles: [3] });
});

test('the CAD importer’s surface boundaries take precedence over planar mesh grouping', () => {
  const mesh = new Mesh(new BoxGeometry());
  mesh.userData.surfaces = { author: 'model metadata' };
  assert.equal(findFace(mesh, 3)?.kind, 'planar');
  Reflect.set(mesh.userData, cadSurfaces, [
    { first: 0, last: 3 },
    { first: 4, last: 5 },
  ]);
  const face = { kind: 'surface', index: 0, triangles: [0, 1, 2, 3] };
  assert.deepEqual(findFace(mesh, 3), face);
  assert.deepEqual(findFace(mesh, 0, 'surface'), face);
});

test('face measurement uses only the selected triangles and follows the current world pose', () => {
  const mesh = new Mesh(new BoxGeometry(2, 2, 2));
  const first = findFace(mesh, 0)!;
  const group = new Group();
  group.add(mesh);
  group.position.set(100, 0, 0);
  group.rotation.z = Math.PI / 2;
  mesh.scale.x = 3;
  const vertices = worldFaceVertices(mesh, first);
  assert.equal(vertices.length, 18);
  for (let i = 1; i < vertices.length; i += 3) assert.ok(Math.abs(vertices[i] - 3) < 1e-12);
  group.position.y = 4;
  const moved = worldFaceVertices(mesh, first);
  for (let i = 1; i < moved.length; i += 3) assert.ok(Math.abs(moved[i] - 7) < 1e-12);
});
