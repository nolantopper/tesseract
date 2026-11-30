import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import initRhino from 'three/addons/libs/rhino3dm/rhino3dm.module.js';
import { renameRhinoObjectBytes } from '../src/client/viewers/rhino-edits.js';

const require = createRequire(import.meta.url);
const data = async (path: string | URL) => Uint8Array.from(await readFile(path)).buffer;

test('native Rhino rename preserves the archive version, UUID and geometry', async () => {
  const [file, wasm] = await Promise.all([
    data(new URL('./fixtures/geometry/block.3dm', import.meta.url)),
    data(require.resolve('three/addons/libs/rhino3dm/rhino3dm.wasm')),
  ]);
  const rhino = await initRhino({ wasmBinary: wasm });
  function info(bytes: ArrayBuffer) {
    const model = rhino.File3dm.fromByteArray(new Uint8Array(bytes));
    const objects = model.objects();
    const object = objects.get(0);
    const attributes = object.attributes();
    const geometry = object.geometry();
    try {
      return {
        version: model.archiveVersion,
        count: objects.count,
        id: attributes.id,
        name: attributes.name,
        mesh: geometry.toThreejsJSON(),
      };
    } finally {
      geometry.delete();
      attributes.delete();
      object.delete();
      objects.delete();
      model.delete();
    }
  }
  const original = info(file);
  const name = 'Machined block Δ';
  const action = { kind: 'rename_rhino_object', objectId: original.id, name } as const;
  assert.deepEqual(info(await renameRhinoObjectBytes(file, wasm, action)), { ...original, name });
  await assert.rejects(
    renameRhinoObjectBytes(file, wasm, {
      ...action,
      objectId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    }),
    /was not found/,
  );
});
