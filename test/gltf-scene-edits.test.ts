import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Mesh } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { unpackGlb } from '../src/client/viewers/glb-edits.js';
import { editGltfScene } from '../src/client/viewers/gltf-scene-edits.js';

const encode = (document: unknown) => new TextEncoder().encode(JSON.stringify(document)).buffer;
const decode = (bytes: ArrayBuffer) => JSON.parse(new TextDecoder().decode(bytes));

test('a single bench vise batch duplicates, moves, and recolors a jaw in a reopenable GLB', async () => {
  const source = Uint8Array.from(readFileSync('test/fixtures/artifacts/bench-vise.glb')).buffer;
  const { document: original, tail } = unpackGlb(source);
  const bytes = editGltfScene(source, 'glb', [
    { kind: 'duplicate', node: 1, as: 'newJaw', name: 'New fixed jaw' },
    { kind: 'translate', node: 'newJaw', offset: [0.02, 0, 0] },
    { kind: 'set_color', node: 'newJaw', color: '#0066ff' },
  ]);
  const edited = unpackGlb(bytes);
  assert.deepEqual(edited.tail, tail);
  assert.deepEqual(edited.document.nodes.slice(0, 4), original.nodes);
  assert.deepEqual(edited.document.scenes?.[0].nodes, [0, 1, 2, 3, 4]);
  assert.deepEqual(
    edited.document.materials?.slice(0, original.materials?.length),
    original.materials,
  );

  const { scene } = await new GLTFLoader().parseAsync(bytes, '');
  assert.equal(scene.children.length, 5);
  const jaw = scene.children[4];
  assert.ok(jaw instanceof Mesh);
  assert.equal(jaw.userData.name, 'New fixed jaw');
  assert.deepEqual(jaw.position.toArray(), [0.02, 0, 0]);
  assert.equal(jaw.material.color.getHexString(), '0066ff');
});

test('glTF duplicates nested nodes without changing the materials of the source or linked resources', () => {
  const source = {
    asset: { version: '2.0' },
    buffers: [{ uri: 'geometry.bin', byteLength: 24 }],
    images: [{ uri: 'surface.png' }],
    scenes: [{ nodes: [0] }, { nodes: [0] }],
    nodes: [
      { name: 'Assembly', children: [1] },
      { name: 'Component', mesh: 0 },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
  };
  const document = decode(
    editGltfScene(encode(source), 'gltf', [
      { kind: 'set_color', node: 1, color: '#ff0000' },
      { kind: 'duplicate', node: 0, as: 'assembly' },
      { kind: 'set_color', node: 1, color: '#0000ff' },
      { kind: 'set_visibility', node: 'assembly', visible: false },
      { kind: 'rename', node: 'assembly', name: 'Hidden duplicate' },
      { kind: 'rotate', node: 'assembly', degrees: [0, 90, 0] },
      { kind: 'scale', node: 'assembly', factor: [2, 3, 4] },
      { kind: 'set_material', node: 3, roughness: 0.4, metallic: 0.6, opacity: 0.5 },
    ]),
  );
  assert.deepEqual(document.buffers, source.buffers);
  assert.deepEqual(document.images, source.images);
  assert.deepEqual(document.scenes, [{ nodes: [0, 2] }, { nodes: [0, 2] }]);
  assert.deepEqual(document.nodes[0], source.nodes[0]);
  assert.deepEqual(document.nodes[2], {
    name: 'Hidden duplicate',
    children: [3],
    extensions: { KHR_node_visibility: { visible: false } },
    rotation: [0, Math.sin(Math.PI / 4), 0, Math.cos(Math.PI / 4)],
    scale: [2, 3, 4],
  });
  assert.deepEqual(document.extensionsUsed, ['KHR_node_visibility']);
  const getMaterial = (node: number) =>
    document.materials[document.meshes[document.nodes[node].mesh].primitives[0].material];
  assert.deepEqual(getMaterial(1).pbrMetallicRoughness.baseColorFactor, [0, 0, 1, 1]);
  assert.deepEqual(getMaterial(3), {
    alphaMode: 'BLEND',
    pbrMetallicRoughness: {
      baseColorFactor: [1, 0, 0, 0.5],
      metallicFactor: 0.6,
      roughnessFactor: 0.4,
    },
  });
});

test('glTF keeps matrix-authored transforms and rejects late failures without modifying input', () => {
  const source = {
    asset: { version: '2.0' },
    scenes: [{ nodes: [0] }],
    nodes: [
      {
        name: 'Bracket',
        matrix: [1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 3, 0, 4, 5, 6, 1],
      },
    ],
  };
  const bytes = encode(source);
  const renamed = { kind: 'rename', node: 0, name: 'Renamed' } as const;
  assert.throws(
    () =>
      editGltfScene(bytes, 'gltf', [
        renamed,
        { kind: 'translate', node: 'missing', offset: [1, 0, 0] },
      ]),
    /no longer available/,
  );
  assert.deepEqual(decode(bytes), source);
  const edited = decode(
    editGltfScene(bytes, 'gltf', [
      renamed,
      { kind: 'translate', node: 0, offset: [1, 0, 0] },
      { kind: 'scale', node: 0, factor: [2, 1, 1] },
    ]),
  );
  assert.deepEqual(edited.nodes, [
    {
      name: 'Renamed',
      matrix: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 3, 0, 5, 5, 6, 1],
    },
  ]);
  const animatedBytes = encode({
    ...source,
    animations: [{ channels: [{ target: { node: 0 } }] }],
  });
  assert.throws(
    () => editGltfScene(animatedBytes, 'gltf', [{ kind: 'rotate', node: 0, degrees: [0, 10, 0] }]),
    /animated/,
  );
});
