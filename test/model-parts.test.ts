import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BufferGeometry,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  Uint8BufferAttribute,
  Mesh,
  MeshStandardMaterial,
  Group,
  Box3,
  BoxGeometry,
  Matrix4,
  Vector3,
} from 'three';
import { partsFromObject, objectFromParts } from '../src/client/viewers/model-parts.js';

import { modelLimits } from '../src/shared/preview-limits.js';
import { ModelMemoryBudget } from '../src/client/viewers/model-memory.js';
import { partBounds } from '../src/client/viewers/model-bounds.js';

test('selection bounds hug a rotated block through nested transforms and worker round trips', () => {
  const mesh = new Mesh(new BoxGeometry(2, 3, 4));
  mesh.rotation.set(0.15, 0.45, -0.5);
  mesh.position.set(4, 1, -2);
  const parent = new Group();
  parent.scale.set(1.5, 0.8, 2);
  parent.add(mesh);
  parent.updateMatrixWorld(true);
  const expected = mesh.matrixWorld.clone().scale(new Vector3(2, 3, 4));
  const restored = objectFromParts(partsFromObject(objectFromParts(partsFromObject(parent))));
  const fitted = partBounds(restored.children[0] as Mesh);
  fitted.elements.forEach((n, i) => assert.ok(Math.abs(n - expected.elements[i]) < 1e-6));
});

test('a box rotated directly in its vertex buffer still hugs every corner', () => {
  const geometry = new BoxGeometry(2, 3, 4).rotateY(0.48).rotateZ(0.15).translate(3, -4, 2);
  const mesh = new Mesh(geometry);
  const toBox = new Matrix4().copy(partBounds(mesh)).invert();
  const point = new Vector3();
  for (let i = 0; i < geometry.attributes.position.count; i++) {
    mesh.getVertexPosition(i, point).applyMatrix4(toBox);
    for (const n of point.toArray()) assert.ok(Math.abs(Math.abs(n) - 0.5) < 1e-6);
  }
});

test('linked meshes preserve transformed interleaved positions and normalized colors', () => {
  const geometry = new BufferGeometry();
  const data = new InterleavedBuffer(
    new Float32Array([0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 1]),
    6,
  );
  geometry.setAttribute('position', new InterleavedBufferAttribute(data, 3, 0));
  geometry.setAttribute('normal', new InterleavedBufferAttribute(data, 3, 3));
  geometry.setAttribute(
    'color',
    new Uint8BufferAttribute([255, 0, 0, 0, 255, 0, 0, 0, 255], 3, true),
  );
  const mesh = new Mesh(geometry, new MeshStandardMaterial({ color: '#ff0000' }));
  mesh.name = 'gripper';
  mesh.position.set(2, 3, 4);
  const root = new Group();
  root.add(mesh);
  const parts = partsFromObject(root);
  assert.equal(parts[0].attributes.position.array.length, 9);
  assert.deepEqual([...parts[0].attributes.color.array], [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  assert.deepEqual(
    new Box3().setFromObject(objectFromParts(parts)).getCenter(new Vector3()).toArray(),
    [2.5, 3.5, 4],
  );
  assert.deepEqual([...geometry.getAttribute('position').array], [...data.array]);
});

test('normalized positions transform without overflowing and hidden objects stay hidden', () => {
  const geometry = new BufferGeometry();
  geometry.setAttribute(
    'position',
    new Uint8BufferAttribute([0, 0, 0, 255, 0, 0, 0, 255, 0], 3, true),
  );
  const mesh = new Mesh(geometry, new MeshStandardMaterial());
  mesh.position.set(2, 0, 0);
  const root = new Group();
  root.add(mesh);
  const hidden = mesh.clone();
  hidden.visible = false;
  root.add(hidden);
  const parts = partsFromObject(root);
  assert.equal(parts.length, 1);
  assert.deepEqual([...parts[0].attributes.position.array], [2, 0, 0, 3, 0, 0, 2, 1, 0]);
});

test('linked mesh topology rejects missing vertices and mismatched attributes', () => {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Uint8BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  geometry.setIndex([0, 1, 9]);
  assert.throws(
    () => partsFromObject(new Mesh(geometry, new MeshStandardMaterial())),
    /invalid mesh indices/,
  );
  geometry.setIndex([0, 1, 2]);
  geometry.setAttribute('color', new Uint8BufferAttribute([255, 0, 0], 3));
  assert.throws(
    () => partsFromObject(new Mesh(geometry, new MeshStandardMaterial())),
    /mismatched vertex/,
  );
});

test('small meshes can cross the former 8,192 part limit', () => {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Uint8BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  const material = new MeshStandardMaterial();
  const root = new Group();
  for (let i = 0; i < 8200; i++) root.add(new Mesh(geometry, material));
  assert.equal(partsFromObject(root).length, 8200);
});

test('model memory includes generated normals and index buffers before baking', () => {
  const geometry = new BoxGeometry();
  const memory = new ModelMemoryBudget();
  memory.reserve(modelLimits.sceneBytes - 4096);
  assert.throws(() => memory.baked(geometry, 6, 1), /scene memory budget/);
});
