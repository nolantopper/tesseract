import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { USDCParser } from 'three/examples/jsm/loaders/usd/USDCParser.js';
import { editUsdPrim } from '../src/client/viewers/usd-edits';
import { editUsdcNumeric } from '../src/client/viewers/usdc-edits';
import { parseUsd } from '../src/client/viewers/usd';

const sample = new Uint8Array(readFileSync('test/fixtures/geometry/numeric.usdc')).buffer;
const unavailable = async () => {
  throw new Error('Expected a self-contained binary USD stage.');
};

test('USDC edits the authored translation and sphere radius as native binary data', async () => {
  const translated = await editUsdPrim(
    sample,
    'numeric.usdc',
    {
      kind: 'set_usdc_numeric',
      primPath: '/Rig',
      property: 'xformOp:translate',
      value: [10, 11, 12],
    },
    unavailable,
  );
  const edited = editUsdcNumeric(translated.buffer, {
    kind: 'set_usdc_numeric',
    primPath: '/Rig/Ball',
    property: 'radius',
    value: 2.1,
  });
  assert.equal(edited.byteLength, sample.byteLength);
  const before = new USDCParser().parseData(sample).specsByPath;
  const after = new USDCParser().parseData(edited).specsByPath;
  before['/Rig.xformOp:translate'].fields.default = [10, 11, 12];
  before['/Rig/Ball.radius'].fields.default = 2.1;
  assert.deepEqual(after, before);
  const preview = await parseUsd(edited, unavailable, 'numeric.usdc');
  assert.deepEqual(preview.object.getObjectByName('Rig')?.position.toArray(), [10, 11, 12]);
});

test('USDC rejects inline and missing unsupported values instead of rewriting the crate', () => {
  assert.throws(
    () =>
      editUsdcNumeric(sample, {
        kind: 'set_usdc_numeric',
        primPath: '/Rig/Inlined',
        property: 'radius',
        value: 4.2,
      }),
    /uncompressed numeric payload/,
  );
  assert.throws(
    () =>
      editUsdcNumeric(sample, {
        kind: 'set_usdc_numeric',
        primPath: '/Rig/Other',
        property: 'size',
        value: 2.1,
      }),
    /locally authored/,
  );
});
