export function fourCC(view: DataView, offset: number) {
  return String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + offset, 4));
}

export function writeFourCC(bytes: Uint8Array, offset: number, tag: string) {
  for (let i = 0; i < 4; i++) bytes[offset + i] = tag.charCodeAt(i);
}

export type MediaChunk = {
  offset: number;
  id: string;
  content: number;
  size: number;
  next: number;
};

export function* readChunks(
  view: DataView,
  start: number,
  end: number,
  little: boolean,
): Generator<MediaChunk> {
  let count = 0;
  for (let offset = start; offset < end;) {
    if (++count > 10000) throw new Error('This media file has too many chunks.');
    if (end - offset < 8) throw new Error('Truncated media chunk header.');
    const size = view.getUint32(offset + 4, little);
    const content = offset + 8;
    const next = content + size + (size % 2);
    if (next > end) throw new Error('Truncated media chunk.');
    yield { offset, id: fourCC(view, offset), content, size, next };
    offset = next;
  }
}
