import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { McapIndexedReader } from '@mcap/core';
import { parquetMetadata, parquetReadObjects } from 'hyparquet';
import { applyDataFormatAction } from '../src/client/data-format-actions.js';

const fixture = async (name: string) =>
  Uint8Array.from(await readFile(new URL(`./fixtures/structured/${name}`, import.meta.url))).buffer;

test('Parquet custom metadata preserves existing entries and row pages', async () => {
  const source = await fixture('rows.parquet');
  const original = parquetMetadata(source);
  const key = 'project.description';
  const first = await applyDataFormatAction('parquet', source, {
    kind: 'set_parquet_metadata',
    key,
    value: 'First description',
  });
  const result = (await applyDataFormatAction('parquet', first as ArrayBuffer, {
    kind: 'set_parquet_metadata',
    key,
    value: 'Updated label 🚲',
  })) as ArrayBuffer;
  assert.deepEqual(parquetMetadata(result), {
    ...original,
    metadata_length: parquetMetadata(result).metadata_length,
    key_value_metadata: [
      ...(original.key_value_metadata ?? []),
      { key, value: 'Updated label 🚲' },
    ],
  });
  const read = (bytes: ArrayBuffer) =>
    parquetReadObjects({
      file: { byteLength: bytes.byteLength, slice: (start, end) => bytes.slice(start, end) },
    });
  assert.deepEqual(await read(result), await read(source));
  await assert.rejects(
    applyDataFormatAction('parquet', source, {
      kind: 'set_parquet_metadata',
      key: 'ARROW:schema',
      value: '',
    }),
    /reserved/,
  );
});

test('Shapefile feature translation preserves record layout and updates file bounds', async () => {
  const source = await fixture('stations.shp');
  const result = (await applyDataFormatAction('shp', source, {
    kind: 'translate_shapefile',
    x: 0.1,
    y: -0.2,
    featureId: 'feature-0',
  })) as ArrayBuffer;
  const original = new DataView(source);
  const saved = new DataView(result);
  assert.equal(result.byteLength, source.byteLength);
  assert.deepEqual(result.slice(128), source.slice(128));
  const oldX = original.getFloat64(112, true),
    oldY = original.getFloat64(120, true);
  assert.equal(saved.getFloat64(112, true), oldX + 0.1);
  assert.equal(saved.getFloat64(120, true), oldY - 0.2);
  assert.equal(saved.getFloat64(36, true), original.getFloat64(140, true));
  assert.equal(saved.getFloat64(44, true), oldY - 0.2);
  assert.equal(saved.getFloat64(52, true), oldX + 0.1);
  assert.equal(saved.getFloat64(60, true), original.getFloat64(148, true));
  await assert.rejects(
    applyDataFormatAction('shp', source, {
      kind: 'translate_shapefile',
      x: 1,
      y: 0,
      featureId: 'feature-2',
    }),
    /unavailable/,
  );
});

test('MCAP trim keeps exact payloads, times, metadata and just the chosen channel', async () => {
  const source = Uint8Array.from(
    await readFile(new URL('./fixtures/artifacts/robot.mcap', import.meta.url)),
  );
  const open = (bytes: Uint8Array) =>
    McapIndexedReader.Initialize({
      readable: {
        size: async () => BigInt(bytes.length),
        read: async (offset, length) => bytes.subarray(Number(offset), Number(offset + length)),
      },
    });
  const before = await open(source);
  const messages = await Array.fromAsync(before.readMessages());
  const id = messages[0].channelId;
  const start = messages[1].logTime;
  const end = messages.at(-2)!.logTime;
  const result = (await applyDataFormatAction('mcap', source.buffer, {
    kind: 'trim_recording',
    channelIds: [id],
    startNs: start.toString(),
    endNs: end.toString(),
  })) as Uint8Array;
  const after = await open(result);
  const withoutChannel = ({ channelId, ...rest }: (typeof messages)[number]) => rest;
  assert.deepEqual(
    [...after.channelsById.values()].map((channel) => channel.topic),
    [before.channelsById.get(id)!.topic],
  );
  assert.deepEqual(
    (await Array.fromAsync(after.readMessages({ validateCrcs: true }))).map(withoutChannel),
    messages
      .filter(
        (message) => message.channelId === id && message.logTime >= start && message.logTime <= end,
      )
      .map(withoutChannel),
  );
  assert.deepEqual(
    await Array.fromAsync(after.readMetadata()),
    await Array.fromAsync(before.readMetadata()),
  );
});

test('NPZ scalar editing preserves a compressed archive’s neighboring arrays', async () => {
  const { zipSync, unzipSync } = await import('fflate');
  const { inspectNpy } = await import('../src/shared/numpy.js');
  const data = Uint8Array.from(
    await readFile(new URL('./fixtures/artifacts/scientific/array.npy', import.meta.url)),
  );
  const source = Uint8Array.from(zipSync({ 'first.npy': data, 'second.npy': data }));
  const result = (await applyDataFormatAction('npz', source.buffer, {
    kind: 'set_npz_value',
    array: 'first.npy',
    index: 0,
    value: '123.5',
  })) as Uint8Array;
  const first = unzipSync(result);
  assert.equal(inspectNpy(Uint8Array.from(first['first.npy']).buffer).preview[0], 123.5);
  assert.deepEqual(first['second.npy'], data);
  assert.deepEqual(unzipSync(source)['first.npy'], data);
});

test('ROS bag topic rename preserves index offsets and decoded message data', async () => {
  const { Bag } = await import('@foxglove/rosbag');
  const file = Uint8Array.from(
    await readFile(new URL('./fixtures/artifacts/scientific/telemetry.bag', import.meta.url)),
  );
  const topic = '/temperature';
  const name = '/temp_readng';
  const result = (await applyDataFormatAction('bag', file.buffer, {
    kind: 'rename_rosbag_topic',
    topic,
    name,
  })) as ArrayBuffer;
  const open = async (bytes: Uint8Array) => {
    const bag = new Bag({
      size: () => bytes.length,
      read: async (offset, length) => bytes.subarray(offset, offset + length),
    });
    await bag.open();
    return bag;
  };
  assert.equal(result.byteLength, file.byteLength);
  const before = await open(file);
  const after = await open(new Uint8Array(result));
  assert.deepEqual(after.chunkInfos, before.chunkInfos);
  const old = await Array.fromAsync(before.messageIterator());
  const saved = await Array.fromAsync(after.messageIterator());
  assert.ok(old.length);
  const plain = ({ message, ...record }: (typeof saved)[number]) => ({
    ...record,
    message: { ...(message as Record<string, unknown>) },
  });
  assert.deepEqual(
    saved.map(plain),
    old.map((message) => plain({ ...message, topic: name })),
  );
  await assert.rejects(
    applyDataFormatAction('bag', file.buffer, {
      kind: 'rename_rosbag_topic',
      topic,
      name: '/short',
    }),
    /same UTF-8 byte length/,
  );
});

test('E57 scan name edits preserve binary packets and remain readable across pages', async () => {
  const file = Uint8Array.from(
    await readFile(new URL('./fixtures/artifacts/scientific/scan.e57', import.meta.url)),
  );
  const name = 'New & improved scan 🗺️ '.repeat(30);
  const result = (await applyDataFormatAction('e57', file.buffer, {
    kind: 'rename_e57_scan',
    name,
    scanIndex: 0,
  })) as ArrayBuffer;
  const view = new DataView(result);
  const offset = Number(view.getBigUint64(24, true));
  assert.ok(offset >= file.length);
  assert.deepEqual(new Uint8Array(result, 48, 1020 - 48), file.subarray(48, 1020));
  assert.deepEqual(new Uint8Array(result, 1024, file.length - 1024), file.subarray(1024));
  const length = Number(view.getBigUint64(32, true));
  const xml = new Uint8Array(length);
  for (let from = 0; from < length; from += 1020)
    xml.set(
      new Uint8Array(result, offset + (from / 1020) * 1024, Math.min(1020, length - from)),
      from,
    );
  assert.match(new TextDecoder().decode(xml), /<name type="String">New &amp; improved scan/);
  // The next edit verifies the checksum of the header and every edited page.
  const revision = await applyDataFormatAction('e57', result, {
    kind: 'rename_e57_scan',
    name: 'Second name',
    scanIndex: 0,
  });
  assert.equal(revision.byteLength, result.byteLength);
});
