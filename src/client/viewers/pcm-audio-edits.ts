import { fourCC, readChunks, type MediaChunk } from './chunked-media';

function onlyChunk(chunks: MediaChunk[], id: string) {
  const matching = chunks.filter((chunk) => chunk.id === id);
  if (matching.length !== 1) throw new Error(`Expected one ${id} audio chunk.`);
  return matching[0];
}

function aiffLayout(view: DataView) {
  if (
    view.byteLength < 12 ||
    fourCC(view, 0) !== 'FORM' ||
    view.getUint32(4) + 8 !== view.byteLength
  )
    throw new Error('Invalid AIFF container.');
  const type = fourCC(view, 8);
  if (!['AIFF', 'AIFC'].includes(type)) throw new Error('Invalid AIFF container.');
  const chunks = [...readChunks(view, 12, view.byteLength, false)];
  const format = onlyChunk(chunks, 'COMM');
  const audio = onlyChunk(chunks, 'SSND');
  if (format.size < (type === 'AIFC' ? 23 : 18) || audio.size < 8)
    throw new Error('Truncated AIFF audio metadata.');
  const encoding = type === 'AIFC' ? fourCC(view, format.content + 18) : 'NONE';
  if (!['NONE', 'twos', 'sowt'].includes(encoding))
    throw new Error('This edit requires integer PCM audio.');
  const channels = view.getUint16(format.content);
  const frames = view.getUint32(format.content + 2);
  const bits = view.getUint16(format.content + 6);
  const exponent = view.getUint16(format.content + 8);
  const mantissa = Number(view.getBigUint64(format.content + 10));
  const rate = mantissa * 2 ** (exponent - 16383 - 63);
  const alignment = channels * (bits / 8);
  const displacement = view.getUint32(audio.content);
  const start = audio.content + 8 + displacement;
  const length = frames * alignment;
  if (
    !channels ||
    ![8, 16, 24, 32].includes(bits) ||
    rate < 1 ||
    rate > 1e7 ||
    length !== audio.size - 8 - displacement
  )
    throw new Error('Unsupported or invalid AIFF PCM layout.');
  return {
    format,
    audio,
    chunks,
    start,
    length,
    alignment,
    bits,
    frames,
    rate,
    little: encoding === 'sowt',
  };
}

function waveLayout(view: DataView) {
  if (
    view.byteLength < 12 ||
    fourCC(view, 0) !== 'RIFF' ||
    fourCC(view, 8) !== 'WAVE' ||
    view.getUint32(4, true) + 8 !== view.byteLength
  )
    throw new Error('Invalid RIFF/WAVE container.');
  const chunks = [...readChunks(view, 12, view.byteLength, true)];
  const format = onlyChunk(chunks, 'fmt ');
  const audio = onlyChunk(chunks, 'data');
  if (format.size < 16 || view.getUint16(format.content, true) !== 1)
    throw new Error('This edit requires integer PCM audio.');
  const channels = view.getUint16(format.content + 2, true);
  const bits = view.getUint16(format.content + 14, true);
  const alignment = view.getUint16(format.content + 12, true);
  if (
    !channels ||
    ![8, 16, 24, 32].includes(bits) ||
    alignment !== channels * (bits / 8) ||
    audio.size % alignment
  )
    throw new Error('Unsupported or invalid WAV PCM layout.');
  return { start: audio.content, length: audio.size, bits, little: true };
}

export function changePcmGain(data: ArrayBuffer, format: string, decibels: number) {
  const bytes = new Uint8Array(data.slice(0));
  const view = new DataView(bytes.buffer);
  const { start, length, bits, little } = format === 'wav' ? waveLayout(view) : aiffLayout(view);
  const stride = bits / 8;
  const unsigned = format === 'wav' && bits === 8;
  const minimum = -(2 ** (bits - 1));
  const maximum = -minimum - 1;
  const gain = 10 ** (decibels / 20);
  const sample = (value: number) => Math.min(maximum, Math.max(minimum, Math.round(value * gain)));
  for (let i = start; i < start + length; i += stride) {
    switch (bits) {
      case 8:
        if (unsigned) bytes[i] = sample(bytes[i] - 128) + 128;
        else view.setInt8(i, sample(view.getInt8(i)));
        break;
      case 16:
        view.setInt16(i, sample(view.getInt16(i, little)), little);
        break;
      case 24: {
        const base = little ? i : i + 2;
        const direction = little ? 1 : -1;
        const raw =
          bytes[base] | (bytes[base + direction] << 8) | (bytes[base + 2 * direction] << 16);
        const next = sample((raw << 8) >> 8);
        bytes[base] = next;
        bytes[base + direction] = next >> 8;
        bytes[base + 2 * direction] = next >> 16;
        break;
      }
      case 32:
        view.setInt32(i, sample(view.getInt32(i, little)), little);
        break;
    }
  }
  return bytes;
}

export function trimAiff(data: ArrayBuffer, start: number, end: number) {
  const view = new DataView(data);
  const layout = aiffLayout(view);
  const { rate, frames, audio, alignment } = layout;
  if (start < 0 || end <= start || end > frames / rate + 0.5 / rate)
    throw new Error('Choose a trim range within the audio duration.');
  const first = Math.round(start * rate);
  const last = Math.min(frames, Math.round(end * rate));
  if (first >= last || (first === 0 && last === frames))
    throw new Error('Choose a range that keeps some audio and trims at least one sample frame.');
  if (
    view.getUint32(audio.content + 4) ||
    layout.chunks.some(({ id }) => id === 'MARK' || id === 'INST')
  )
    throw new Error(
      'Trimming requires AIFF without sample markers, instruments, or block alignment.',
    );
  const source = new Uint8Array(data);
  const length = (last - first) * alignment;
  const newTail = audio.content + 8 + length + (length % 2);
  const bytes = new Uint8Array(newTail + source.length - audio.next);
  bytes.set(source.subarray(0, audio.content + 8));
  bytes.set(
    source.subarray(layout.start + first * alignment, layout.start + last * alignment),
    audio.content + 8,
  );
  bytes.set(source.subarray(audio.next), newTail);
  const output = new DataView(bytes.buffer);
  output.setUint32(4, bytes.length - 8);
  output.setUint32(audio.offset + 4, length + 8);
  output.setUint32(audio.content, 0);
  const frameField =
    layout.format.content + 2 + (layout.format.offset > audio.offset ? newTail - audio.next : 0);
  output.setUint32(frameField, last - first);
  return bytes;
}
