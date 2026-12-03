import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { BufferSource, FLAC, Input, MP4 } from 'mediabunny';
import { applyMediaFormatAction } from '../src/client/media-format-actions.js';
import { readChunks } from '../src/client/viewers/chunked-media.js';

const fixture = async (path: string) =>
  Uint8Array.from(await readFile(new URL(path, import.meta.url))).buffer;
const signal = new AbortController().signal;

test('AIFF trimming counts sample frames and gain preserves the surrounding chunks', async () => {
  const source = await fixture('./fixtures/media/sample.aiff');
  const clipped = await applyMediaFormatAction(
    'aiff',
    source,
    { kind: 'trim_aiff', start: 0.01, end: 0.05 },
    signal,
  );
  const original = new DataView(source);
  const trimmed = new DataView(new Uint8Array(clipped).buffer);
  const chunks = (view: DataView) => [...readChunks(view, 12, view.byteLength, false)];
  const originalSound = chunks(original).find(({ id }) => id === 'SSND')!.content + 8;
  const trimmedSound = chunks(trimmed).find(({ id }) => id === 'SSND')!.content + 8;
  const common = chunks(trimmed).find(({ id }) => id === 'COMM')!;
  assert.equal(trimmed.getUint32(common.content + 2), 1764);
  assert.deepEqual(
    new Uint8Array(trimmed.buffer, trimmedSound, 1764 * 2),
    new Uint8Array(source, originalSound + 441 * 2, 1764 * 2),
  );
  const muted = new Uint8Array(
    await applyMediaFormatAction(
      'aiff',
      clipped instanceof ArrayBuffer ? clipped : clipped.buffer,
      { kind: 'set_audio_gain', decibels: -6.020599913279624 },
      signal,
    ),
  );
  assert.deepEqual(
    muted.subarray(0, trimmedSound),
    new Uint8Array(trimmed.buffer, 0, trimmedSound),
  );
  assert.equal(
    new DataView(muted.buffer).getInt16(trimmedSound),
    Math.round(trimmed.getInt16(trimmedSound) / 2),
  );
});

test('legacy media titles preserve video payloads', async () => {
  const title = 'Tesseract test title';
  for (const format of ['avi', 'wmv'] as const) {
    const data = await fixture(`./fixtures/media/sample.${format}`);
    const result = await applyMediaFormatAction(
      format,
      data,
      { kind: 'set_media_title', title },
      signal,
    );
    const original = Buffer.from(data);
    const edited = Buffer.from(new Uint8Array(result));
    const titleBytes = Buffer.from(title, format === 'avi' ? 'ascii' : 'utf16le');
    assert.ok(edited.includes(titleBytes));
    const payload =
      format === 'avi'
        ? Buffer.from('movi')
        : Buffer.from('3626b2758e66cf11a6d900aa0062ce6c', 'hex');
    const start = original.indexOf(payload);
    assert.ok(start >= 0);
    assert.deepEqual(
      edited.subarray(edited.indexOf(payload), edited.indexOf(payload) + 1024),
      original.subarray(start, start + 1024),
    );
  }
});

test('MPEG aspect edit only changes video aspect bits inside the program stream', async () => {
  const data = await fixture('./fixtures/media/sample.mpg');
  const result = new Uint8Array(
    await applyMediaFormatAction(
      'mpeg',
      data,
      { kind: 'set_mpeg_aspect_ratio', ratio: '4:3' },
      signal,
    ),
  );
  const source = new Uint8Array(data);
  assert.equal(result.length, source.length);
  const changed = result.reduce<number[]>((list, byte, i) => {
    if (byte !== source[i]) list.push(i);
    return list;
  }, []);
  assert.deepEqual(changed, [50]);
  assert.equal(result[50] >> 4, 2);
  assert.equal(result[50] & 15, source[50] & 15);
});

test('MP4 rotation preserves encoded media and FLAC title reopens', async () => {
  const video = await fixture('./fixtures/artifacts/video.mp4');
  const rotated = await applyMediaFormatAction(
    'mp4',
    video,
    { kind: 'rotate_video', turns: 1 },
    signal,
  );
  const source = Buffer.from(video);
  const edited = Buffer.from(new Uint8Array(rotated));
  const mdat = source.indexOf('mdat');
  assert.ok(mdat >= 0);
  const end = mdat - 4 + source.readUInt32BE(mdat - 4);
  assert.deepEqual(edited.subarray(mdat, end), source.subarray(mdat, end));
  const reader = new Input({ formats: [MP4], source: new BufferSource(edited) });
  try {
    assert.equal(await (await reader.getPrimaryVideoTrack())?.getRotation(), 90);
  } finally {
    reader.dispose();
  }

  const original = await fixture('./fixtures/media/sample.flac');
  const result = await applyMediaFormatAction(
    'flac',
    original,
    { kind: 'set_media_title', title: 'Edited title' },
    signal,
  );
  const output = new Input({ formats: [FLAC], source: new BufferSource(result) });
  try {
    assert.equal((await output.getMetadataTags()).title, 'Edited title');
    assert.equal(await output.computeDuration(), 0.2);
  } finally {
    output.dispose();
  }
});
