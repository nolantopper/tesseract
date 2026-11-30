import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync, zipSync } from 'fflate';
import { readUsdPackage, writeUsdPackage } from '../src/client/viewers/usdz-edits.js';
import { indexZip } from '../src/shared/zip.js';

const layer = new TextEncoder().encode('#usda 1.0\ndef Xform "Part" {}\n');
const binary = Uint8Array.of(0, 255, 128, 0, 42);
const root = `layers/${'x'.repeat(21)}.usda`;
const source = new Map([
  [root, layer.buffer],
  ['123', binary.buffer],
  ['textures/表面.png', binary.buffer],
  ['nested/layer.usdc', new ArrayBuffer(0)],
]);

test('USDZ repackaging preserves file order and bytes with 64-byte aligned stored data', async () => {
  const bytes = writeUsdPackage(source);
  const view = new DataView(bytes.buffer);
  const read = async (offset: number, length: number) =>
    bytes.buffer.slice(offset, offset + length);
  const { entries } = await indexZip(bytes.length, read);
  assert.deepEqual([...entries.keys()], [...source.keys()]);
  for (const [path, entry] of entries) {
    assert.equal(entry.method, 0);
    const nameEnd = entry.localOffset + 30 + entry.nameBytes.length;
    const extraLength = view.getUint16(entry.localOffset + 28, true);
    assert.equal((nameEnd + extraLength) % 64, 0);
    if (extraLength) {
      assert.equal(view.getUint16(nameEnd, true), 0x1986);
      assert.equal(view.getUint16(nameEnd + 2, true), extraLength - 4);
    }
    assert.deepEqual(unzipSync(bytes)[path], new Uint8Array(source.get(path)!));
  }
  assert.deepEqual(await readUsdPackage(bytes.buffer), source);
});

test('USDZ editing accepts unaligned stored ZIP input and rejects corrupted data', async () => {
  const bytes = zipSync({ [root]: layer }, { level: 0 });
  assert.deepEqual(await readUsdPackage(bytes.slice().buffer), new Map([[root, layer.buffer]]));
  bytes[30 + root.length] ^= 1;
  await assert.rejects(readUsdPackage(bytes.slice().buffer), /checksum/);
});

test('USDZ editing rejects unsupported layouts and unsafe paths', async () => {
  const compressed = zipSync({ [root]: layer });
  await assert.rejects(readUsdPackage(compressed.slice().buffer), /uncompressed/);
  assert.throws(
    () => writeUsdPackage(new Map([['texture.png', binary.buffer]])),
    /begin with a USD/,
  );
  const unsafe = new Map(source).set('../texture.png', binary.buffer);
  assert.throws(() => writeUsdPackage(unsafe), /Unsafe archive entry path/);
  const normalized = zipSync({ [root]: layer, './texture.png': binary }, { level: 0 });
  await assert.rejects(readUsdPackage(normalized.slice().buffer), /canonical/);
});
