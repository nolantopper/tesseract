import test from 'node:test';
import assert from 'node:assert/strict';
import { PerspectiveCamera, Vector3 } from 'three';
import { scrollModelCamera, surfaceScrollScale } from '../src/client/viewers/model-scroll.js';

test('wheel travel stays constant approaching, passing, and backing away from the pivot', () => {
  const camera = new PerspectiveCamera();
  const target = new Vector3();
  camera.position.set(0, 0, 3);
  const direction = new Vector3(0, 0, -1);
  for (const step of [1, 1, 1, 1, 1, -1, -1]) {
    const previous = camera.position.clone();
    scrollModelCamera(camera, target, direction, step);
    assert.equal(previous.z - camera.position.z, step);
    assert.ok(target.z < camera.position.z);
  }
});

test('a surface eases scroll speed from full travel to a 25 percent floor', () => {
  assert.equal(surfaceScrollScale(0, 10), 0.25);
  assert.equal(surfaceScrollScale(5, 10), 0.625);
  assert.equal(surfaceScrollScale(10, 10), 1);
  assert.equal(surfaceScrollScale(100, 10), 1);
  let distance = 0.25;
  for (let i = 0; i < 11; i++) distance -= 0.1 * surfaceScrollScale(distance, 10);
  assert.ok(distance < 0);
});
