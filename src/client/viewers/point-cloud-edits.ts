const maxBytes = 64 * 1024 * 1024;

// LAS and LASzip use a common header. Translating its origin preserves the
// quantized coordinates and point records as well as their attached attributes.
export function translateLas(
  source: ArrayBuffer,
  format: string,
  offset: [number, number, number],
) {
  if (
    source.byteLength < 227 ||
    source.byteLength > maxBytes ||
    new TextDecoder().decode(source.slice(0, 4)) !== 'LASF'
  )
    throw new Error('Invalid LAS file or file exceeds 64 MiB.');
  const data = new DataView(source);
  const minorVersion = data.getUint8(25);
  const headerSize = data.getUint16(94, true);
  const recordsAt = data.getUint32(96, true);
  const pointFormat = data.getUint8(104);
  const stride = data.getUint16(105, true);
  const compressionFlag = pointFormat & 0xc0;
  const minimumHeader = minorVersion >= 4 ? 375 : minorVersion === 3 ? 235 : 227;
  if (
    data.getUint8(24) !== 1 ||
    minorVersion > 4 ||
    headerSize < minimumHeader ||
    recordsAt < headerSize ||
    recordsAt >= source.byteLength ||
    (pointFormat & 0x3f) > 10 ||
    (format === 'las' && compressionFlag !== 0) ||
    (format === 'laz' && compressionFlag !== 128)
  )
    throw new Error('LAS header has an unsupported layout.');
  const count =
    minorVersion >= 4 && data.getBigUint64(247, true)
      ? data.getBigUint64(247, true)
      : BigInt(data.getUint32(107, true));
  if (
    count < 1n ||
    count > 6_000_000n ||
    stride < 12 ||
    (!compressionFlag && recordsAt + Number(count) * stride > source.byteLength)
  )
    throw new Error('LAS point records are invalid or exceed the preview limit.');

  const output = source.slice(0);
  const edited = new DataView(output);
  for (let axis = 0; axis < 3; axis++) {
    const scale = data.getFloat64(131 + axis * 8, true);
    const originAt = 155 + axis * 8;
    const maxAt = 179 + axis * 16;
    const minAt = maxAt + 8;
    const min = data.getFloat64(minAt, true);
    const max = data.getFloat64(maxAt, true);
    if (
      !Number.isFinite(scale) ||
      scale <= 0 ||
      !Number.isFinite(min) ||
      !Number.isFinite(max) ||
      min > max
    )
      throw new Error('LAS coordinate scale or bounds are invalid.');
    if (offset[axis] === 0) continue;
    for (const coordinate of [originAt, maxAt, minAt]) {
      const next = data.getFloat64(coordinate, true) + offset[axis];
      if (!Number.isFinite(Math.fround(next)))
        throw new Error('The translated LAS coordinates are outside the preview range.');
      edited.setFloat64(coordinate, next, true);
    }
  }
  return output;
}
