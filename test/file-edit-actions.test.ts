import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unzipSync, zipSync } from 'fflate';
import type { Artifact } from '../src/shared/types.js';
import { formats, detectFormat } from '../src/shared/formats.js';
import { fileEditActions, prepareFileEdit } from '../src/client/file-edit-actions.js';

function artifact(name: string, bytes: ArrayBuffer): Artifact {
  return {
    id: 'local-test',
    path: name,
    name,
    revision: '1',
    modified: 0,
    size: bytes.byteLength,
    format: detectFormat(name, new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 512))),
  };
}

test('agent text actions retain the BOM and CRLF and require an unambiguous match', async () => {
  const encode = new TextEncoder();
  const bytes = encode.encode('\uFEFFfirst\r\nsecond\r\n').buffer;
  const file = artifact('notes.txt', bytes);
  const renamed = await prepareFileEdit(
    file,
    { kind: 'replace_text_match', find: 'first\nsecond', replacement: 'entry\nentry' },
    undefined,
    bytes,
  );
  const decode = new TextDecoder('utf-8', { ignoreBOM: true });
  assert.equal(decode.decode(renamed), '\uFEFFentry\r\nentry\r\n');
  await assert.rejects(
    prepareFileEdit(
      file,
      { kind: 'replace_text_match', find: 'entry', replacement: 'row' },
      undefined,
      renamed,
    ),
    /Several matches/,
  );
  const updated = await prepareFileEdit(
    file,
    { kind: 'replace_text_match', find: 'entry', replacement: 'row', all: true },
    undefined,
    renamed,
  );
  assert.equal(decode.decode(updated), '\uFEFFrow\r\nrow\r\n');
  assert.equal(decode.decode(bytes), '\uFEFFfirst\r\nsecond\r\n');
});

test('agent format discovery excludes text replacement for model metadata and unsupported data', () => {
  const bytes = new ArrayBuffer(32);
  assert.deepEqual(fileEditActions(artifact('model.onnx', bytes)), ['set_model_description']);
  assert.deepEqual(fileEditActions(artifact('data.sqlite', bytes)), ['set_table_cell']);
  assert.deepEqual(fileEditActions(artifact('data.parquet', bytes)), ['set_parquet_metadata']);
});

test('agent archive drafts rename entries without changing the original archive', async () => {
  const data = new Uint8Array([1, 2, 3]);
  const sample = Uint8Array.from(zipSync({ 'folder/old.bin': data })).buffer;
  const file = artifact('fixture.zip', sample);
  const draft = await prepareFileEdit(
    file,
    { kind: 'rename_archive_entry', path: 'folder/old.bin', name: 'new.bin' },
    undefined,
    sample,
  );
  assert.deepEqual(unzipSync(new Uint8Array(draft))['folder/new.bin'], data);
  assert.deepEqual(unzipSync(new Uint8Array(sample))['folder/old.bin'], data);
});

test('ZIP edits preserve neighboring members across addition, replacement and removal', async () => {
  const source = Uint8Array.from(zipSync({ a: Uint8Array.of(1), b: Uint8Array.of(2) })).buffer;
  let draft = source;
  for (const [operation, path, text] of [
    ['add', 'c', 'third'],
    ['replace', 'a', 'first'],
    ['remove', 'b', undefined],
  ] as const) {
    draft = await prepareFileEdit(
      artifact('items.zip', draft),
      { kind: 'edit_zip_member', operation, path, text },
      undefined,
      draft,
    );
  }
  assert.deepEqual(Object.keys(unzipSync(new Uint8Array(draft))).sort(), ['a', 'c']);
  assert.equal(new TextDecoder().decode(unzipSync(new Uint8Array(draft)).a), 'first');
  assert.deepEqual(Object.keys(unzipSync(new Uint8Array(source))), ['a', 'b']);
});

test('checked byte edits can insert and delete in one immutable draft', async () => {
  const { spliceFileBytes } = await import('../src/client/byte-edits.js');
  const source = new TextEncoder().encode('abcdef').buffer;
  const edits = [
    { offset: 1, expectedBase64: btoa('bc'), replacementBase64: '' },
    { offset: 6, expectedBase64: '', replacementBase64: btoa('!') },
  ];
  assert.equal(new TextDecoder().decode(spliceFileBytes(source, edits)), 'adef!');
  assert.throws(() => spliceFileBytes(source, [{ ...edits[0], offset: 2 }]), /changed/);
});

test('legacy CAD edits target native source fields and keep each model readable', async () => {
  const { readFile } = await import('node:fs/promises');
  const { default: initOcct } = await import('occt-import-js');
  const occt = await initOcct();
  const cases = [
    [
      'node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.igs',
      { kind: 'label_iges_entity', sequence: 1, label: 'BODY' },
    ],
    [
      'node_modules/occt-import-js/test/testfiles/cax-if-brep/as1_pe_203.brep',
      { kind: 'position_brep_location', location: 1, position: [1, 2, 3] },
    ],
    [
      'test/fixtures/geometry/block.fbx',
      { kind: 'rename_fbx_model', modelId: '1001', name: 'Housing' },
    ],
    [
      'test/fixtures/geometry/block.3ds',
      { kind: 'translate_3ds_mesh', name: 'Fixture block', offset: [5, 0, 0] },
    ],
  ] as const;
  for (const [path, action] of cases) {
    const source = Uint8Array.from(await readFile(path)).buffer;
    const out = await prepareFileEdit(
      artifact(path, source),
      { ...action } as Parameters<typeof prepareFileEdit>[1],
      undefined,
      source,
    );
    assert.notDeepEqual(out, source);
    if (action.kind === 'label_iges_entity') {
      assert.match(new TextDecoder().decode(out), /BODY    /);
      assert.ok(occt.ReadIgesFile(new Uint8Array(out), null).success);
    } else if (action.kind === 'position_brep_location')
      assert.ok(occt.ReadBrepFile(new Uint8Array(out), null).success);
    else if (action.kind === 'rename_fbx_model')
      assert.match(new TextDecoder().decode(out), /Model::Housing/);
    else assert.equal(new DataView(out).getFloat32(46, true), 3);
  }
});

test('every registered format exposes a native agent edit or the dedicated glTF scene editor', () => {
  const sample = artifact('sample.txt', new ArrayBuffer(1));
  for (const format of formats) {
    const actions = fileEditActions({ ...sample, format, name: 'sample.' + format.extensions[0] });
    assert.ok(actions.length || format.id === 'glb', format.id);
  }
});
