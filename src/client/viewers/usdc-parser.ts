import { USDCParser } from 'three/examples/jsm/loaders/usd/USDCParser.js';

export class CrateArrayParser extends USDCParser {
  override _buildPathsFromCompressed(indices: Int32Array, tokens: Int32Array, jumps: Int32Array) {
    if (!indices.length) return;
    const pending = [{ index: 0, parent: '' }];
    const visited = new Uint8Array(indices.length);
    while (pending.length) {
      const { index, parent } = pending.pop()!;
      const slot = indices[index];
      if (index >= indices.length || slot < 0 || slot >= indices.length || visited[index])
        throw new Error('Invalid USD path table.');
      visited[index] = 1;
      const token = tokens[index];
      const element = this.tokens[Math.abs(token)] ?? '';
      const path = !parent
        ? '/'
        : token < 0
          ? parent + '.' + element
          : (parent === '/' ? '/' : parent + '/') + element;
      this.paths[slot] = path;
      const jump = jumps[index];
      if (jump >= 0) pending.push({ index: index + (jump || 1), parent: parent || '/' });
      if (jump > 0 || jump === -1) pending.push({ index: index + 1, parent: path });
    }
  }

  override _readInlinedValue(rep: { typeEnum: number; getInlinedValue(): number }) {
    // Crate Vec2d, Vec3d and Vec4d use signed-byte components when inlined.
    const length = ({ 19: 2, 23: 3, 27: 4 } as Record<number, number>)[rep.typeEnum];
    if (!length) return super._readInlinedValue(rep);
    const bits = rep.getInlinedValue();
    return Array.from({ length }, (_, i) => (bits << (24 - i * 8)) >> 24);
  }

  override _readArrayValue(rep: { payload: number }) {
    // A zero payload denotes an empty array. Offset zero contains the crate header.
    return rep.payload === 0 ? [] : super._readArrayValue(rep);
  }
}
