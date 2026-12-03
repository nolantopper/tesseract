import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ManifoldModule from 'manifold-3d';
import { Raycaster, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { unpackGlb } from '../src/client/viewers/glb-edits.js';
import { drillGlb, type GlbDrill } from '../src/client/viewers/gltf-geometry-edits.js';

test('drilling the bench vise makes a through-hole and preserves other meshes', async () => {
  const raw = await readFile(new URL('./fixtures/artifacts/bench-vise.glb', import.meta.url));
  const source = Uint8Array.from(raw).buffer;
  const engine = await ManifoldModule();
  engine.setup();
  const target = { node: 1, primitive: 0 };
  const drill: GlbDrill = { axis: 'x', center: [-1.8, 0.35, 0], radius: 0.15, depth: 1.4 };
  const edited = drillGlb(source, target, drill, engine);
  const before = unpackGlb(source);
  const after = unpackGlb(edited);
  assert.deepEqual(after.tail.subarray(8, before.tail.length), before.tail.subarray(8));
  assert.deepEqual(after.document.nodes[0], before.document.nodes[0]);
  assert.deepEqual(after.document.nodes[2], before.document.nodes[2]);
  assert.deepEqual(after.document.materials, before.document.materials);
  assert.notEqual(before.document.nodes[1].mesh, after.document.nodes[1].mesh);
  const loader = new GLTFLoader();
  const originalScene = (await loader.parseAsync(source, '')).scene;
  const editedScene = (await loader.parseAsync(edited, '')).scene;
  originalScene.updateMatrixWorld(true);
  editedScene.updateMatrixWorld(true);
  const ray = new Raycaster(new Vector3(-3, 0.35, 0), new Vector3(1, 0, 0));
  assert.ok(ray.intersectObject(originalScene.children[1]).length);
  assert.equal(ray.intersectObject(editedScene.children[1]).length, 0);
  ray.ray.origin.z = 0.5;
  assert.ok(ray.intersectObject(editedScene.children[1]).length);
  assert.throws(
    () => drillGlb(source, target, { ...drill, center: [-1.8, 3, 0] }, engine),
    /does not intersect/,
  );
});
