import test from 'node:test';
import assert from 'node:assert/strict';
import { PerspectiveCamera, Vector3 } from 'three';
import {
  recoverScrollClearance,
  scrollModelCamera,
  scrollSurfaceClearance,
  scrollTravelScale,
  wheelScrollGain,
} from '../src/client/viewers/model-scroll.js';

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

test('open-space scroll is faster outside with a continuous transition at the bounds', () => {
  const travel = (outside: number) => 100 * wheelScrollGain * scrollTravelScale(1, outside, 10);
  assert.ok(Math.abs(travel(0) - 0.06) < 1e-10);
  assert.ok(Math.abs(travel(5) - 0.082) < 1e-10);
  assert.ok(Math.abs(travel(10) - 0.104) < 1e-10);
});

test('the same wall floor applies inside and outside and releases over time', () => {
  assert.equal(scrollSurfaceClearance(0, 10), 0);
  assert.equal(scrollSurfaceClearance(5, 10), 0.5);
  assert.equal(scrollSurfaceClearance(10, 10), 1);
  for (const outside of [0, 10]) {
    const atWall = scrollTravelScale(0, outside, 10);
    assert.ok(Math.abs(100 * wheelScrollGain * atWall - 0.024) < 1e-10);
    let distance = 0.25;
    for (let i = 0; i < 11; i++)
      distance -= 0.1 * scrollTravelScale(scrollSurfaceClearance(distance, 10), outside, 10);
    assert.ok(distance < 0);
  }
  assert.equal(recoverScrollClearance(0, 40), 0.5);
  assert.equal(recoverScrollClearance(recoverScrollClearance(0, 40), 40), 1);
});
