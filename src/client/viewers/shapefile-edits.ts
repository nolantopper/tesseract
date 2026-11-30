const pointKinds = [1, 11, 21];
const multiPointKinds = [8, 18, 28];
const lineKinds = [3, 5, 13, 15, 23, 25];

export function translateShapefile(source: ArrayBuffer, x: number, y: number, featureId?: string) {
  const invalid = () => new Error('Invalid Shapefile geometry.');
  const input = new DataView(source);
  if (
    input.byteLength < 100 ||
    input.getUint32(0) !== 9994 ||
    input.getUint32(24) * 2 !== input.byteLength ||
    input.getUint32(28, true) !== 1000
  )
    throw invalid();
  const shape = input.getUint32(32, true);
  const point = pointKinds.includes(shape);
  const multiPoint = multiPointKinds.includes(shape);
  if (!point && !multiPoint && !lineKinds.includes(shape))
    throw new Error('This Shapefile geometry type cannot be moved.');
  const output = source.slice(0);
  const file = new DataView(output);
  const wanted = featureId === undefined ? undefined : Number(featureId.slice(8));
  let matched = false;
  const bounds = [Infinity, Infinity, -Infinity, -Infinity];
  function storeBounds(offset: number, box: number[]) {
    for (let i = 0; i < 4; i++) file.setFloat64(offset + i * 8, box[i], true);
  }
  function extend(box: number[], px: number, py: number) {
    box[0] = Math.min(box[0], px);
    box[1] = Math.min(box[1], py);
    box[2] = Math.max(box[2], px);
    box[3] = Math.max(box[3], py);
  }
  for (let offset = 100, index = 0; offset < input.byteLength; index++) {
    if (offset + 12 > input.byteLength) throw invalid();
    const start = offset + 8;
    const end = start + input.getUint32(offset + 4) * 2;
    if (end < start + 4 || end > input.byteLength) throw invalid();
    offset = end;
    const type = input.getUint32(start, true);
    if (type === 0 && end === start + 4) continue;
    if (type !== shape) throw invalid();
    const move = wanted === undefined || wanted === index;
    matched ||= move;
    let count = 1;
    let first = start + 4;
    if (!point) {
      const headerSize = multiPoint ? 40 : 44;
      if (start + headerSize > end) throw invalid();
      const parts = multiPoint ? 0 : input.getInt32(start + 36, true);
      count = input.getInt32(start + (multiPoint ? 36 : 40), true);
      first = start + headerSize + parts * 4;
      if (count <= 0 || (!multiPoint && parts < 1) || parts > count) throw invalid();
    }
    const xyEnd = first + count * 16;
    const zBytes = [11, 13, 15, 18].includes(shape) ? (point ? 8 : 16 + count * 8) : 0;
    const mBytes = point ? 8 : 16 + count * 8;
    const hasM = zBytes > 0 || [21, 23, 25, 28].includes(shape);
    if (end !== xyEnd + zBytes && (!hasM || end !== xyEnd + zBytes + mBytes)) throw invalid();

    const box = [Infinity, Infinity, -Infinity, -Infinity];
    for (let position = first; position < xyEnd; position += 16) {
      const px = input.getFloat64(position, true) + (move ? x : 0);
      const py = input.getFloat64(position + 8, true) + (move ? y : 0);
      if (!Number.isFinite(px) || !Number.isFinite(py)) throw invalid();
      if (move) {
        file.setFloat64(position, px, true);
        file.setFloat64(position + 8, py, true);
      }
      extend(box, px, py);
    }
    if (!point && move) storeBounds(start + 4, box);
    extend(bounds, box[0], box[1]);
    extend(bounds, box[2], box[3]);
  }
  if (!matched) throw new Error('The selected Shapefile feature is unavailable.');
  storeBounds(36, bounds);
  return output;
}
