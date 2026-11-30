import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { decompress } from 'fzstd';
import bzip from 'seek-bzip';
import xzDecoder from 'xz-decompress';
import createArchive from 'libarchive.js/src/webworker/wasm-gen/libarchive.js';
import { applyDataFormatAction } from '../src/client/data-format-actions.js';
import {
  encodeLibarchiveRaw,
  encodeZstdRaw,
  replaceCompressedText,
} from '../src/client/viewers/archive-codec-edits.js';

const codec = async () =>
  createArchive({
    wasmBinary: Uint8Array.from(
      await readFile(
        new URL('../node_modules/libarchive.js/dist/libarchive.wasm', import.meta.url),
      ),
    ).buffer,
  });
const fixture = async (path: string) =>
  Uint8Array.from(await readFile(new URL(`./fixtures/archives/${path}`, import.meta.url))).buffer;

async function contents(source: Uint8Array, path: string) {
  const archive = await codec();
  const pointer = archive._malloc(source.length);
  archive.HEAPU8.set(source, pointer);
  const handle = archive.cwrap('archive_open', 'number', ['number', 'number', 'string', 'string'])(
    pointer,
    source.length,
    null,
    'en_US.UTF-8',
  );
  assert.ok(handle);
  try {
    const getPath = archive.cwrap('archive_entry_pathname', 'string', ['number']);
    for (let entry; (entry = archive._get_next_entry(handle));) {
      if (getPath(entry) !== path) {
        archive._archive_read_data_skip(handle);
        continue;
      }
      const size = archive._archive_entry_size(entry);
      const data = archive._get_filedata(handle, size);
      assert.ok(data > 0);
      const payload = archive.HEAPU8.slice(data, data + size);
      archive._free(data);
      return payload;
    }
    return undefined;
  } finally {
    archive._archive_close(handle);
    archive._free(pointer);
  }
}

for (const format of ['7z', 'rar', 'cab']) {
  test(`${format} entry rename preserves archived payloads and validates the directory`, async () => {
    const original = await fixture(`notes.${format}`);
    const path = 'notes.txt';
    const name = 'draft.txt';
    const result = (await applyDataFormatAction(format, original, {
      kind: 'rename_extended_archive_entry',
      path,
      name,
    })) as Uint8Array;
    const payload = await contents(new Uint8Array(original), path);
    assert.ok(payload?.length);
    assert.equal(result.length, original.byteLength);
    assert.deepEqual(await contents(result, name), payload);
    assert.equal(await contents(result, path), undefined);
    await assert.rejects(
      applyDataFormatAction(format, original, {
        kind: 'rename_extended_archive_entry',
        path,
        name: 'longer.txt',
      }),
      /same number/,
    );
  });
}

test('ISO label edit touches only the label field and preserves entries', async () => {
  const source = await fixture('notes.iso');
  const label = 'TEST_DISC';
  const result = (await applyDataFormatAction('iso', source, {
    kind: 'set_iso_label',
    label,
  })) as Uint8Array;
  const start = 16 * 2048 + 40;
  assert.equal(new TextDecoder().decode(result.subarray(start, start + 32)).trimEnd(), label);
  assert.deepEqual(result.slice(0, start), new Uint8Array(source, 0, start));
  assert.deepEqual(result.slice(start + 32), new Uint8Array(source, start + 32));
  const payload = await contents(new Uint8Array(source), 'NOTES.TXT');
  assert.ok(payload?.length);
  assert.deepEqual(await contents(result, 'NOTES.TXT'), payload);
});

test('the bundled XZ and Bzip2 encoders round-trip edited UTF-8 payloads', async () => {
  const source = new TextEncoder().encode('\uFEFForiginal \r\nnotes\r\n');
  const edited = replaceCompressedText(source, { find: 'original', replacement: 'revised café' });
  const module = await codec();
  const xz = encodeLibarchiveRaw(module, edited, 'xz');
  const bz2 = encodeLibarchiveRaw(module, edited, 'bz2');
  const xzStream = new xzDecoder.XzReadableStream(new Blob([Uint8Array.from(xz)]).stream());
  const xzBytes = new Uint8Array(await new Response(xzStream).arrayBuffer());
  const bz2Bytes: number[] = [];
  bzip.decode(bz2, { writeByte: (byte) => bz2Bytes.push(byte) }, true);
  assert.deepEqual(xzBytes, edited);
  assert.deepEqual(Uint8Array.from(bz2Bytes), edited);
  assert.equal(
    new TextDecoder('utf-8', { ignoreBOM: true }).decode(edited),
    '\uFEFFrevised café \r\nnotes\r\n',
  );
});

test('raw Zstandard output handles empty and multi-block frames', () => {
  for (const size of [0, 9, 200_000]) {
    const data = Uint8Array.from({ length: size }, (_, index) => index & 255);
    assert.deepEqual(decompress(encodeZstdRaw(data)), data);
  }
});
