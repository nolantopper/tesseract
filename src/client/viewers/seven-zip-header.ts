import { zipChecksum } from '../../shared/zip';

export function sevenZipDirectory(input: Uint8Array) {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const invalid = () => new Error('Invalid 7-Zip header.');
  if (
    input.length < 32 ||
    ![55, 122, 188, 175, 39, 28, 0].every((value, index) => input[index] === value) ||
    zipChecksum(input.subarray(12, 32)) !== view.getUint32(8, true)
  )
    throw invalid();
  const start = 32 + Number(view.getBigUint64(12, true));
  const size = Number(view.getBigUint64(20, true));
  if (
    start > input.length ||
    size < 1 ||
    size > 8 * 1024 * 1024 ||
    start + size !== input.length ||
    zipChecksum(input.subarray(start)) !== view.getUint32(28, true)
  )
    throw invalid();
  let offset = start;
  const move = (length: number) => {
    const from = offset;
    offset += length;
    if (offset > input.length) throw invalid();
    return from;
  };
  const byte = () => input[move(1)];
  function integer() {
    const first = byte();
    let mask = 128;
    let n = 0;
    while (n < 8 && first & mask) {
      mask >>= 1;
      n++;
    }
    let value = (first & (mask - 1)) * 256 ** n;
    if (n === 8) value = 0;
    for (let j = 0; j < n; j++) value += byte() * 256 ** j;
    if (!Number.isSafeInteger(value)) throw invalid();
    return value;
  }
  const count = () => {
    const value = integer();
    if (value > 2000) throw new Error('7-Zip edit exceeds 2,000 entries or streams.');
    return value;
  };
  function crcFlags(length: number) {
    const mask = byte() ? undefined : move(Math.ceil(length / 8));
    const flags = Array.from(
      { length },
      (_, index) =>
        mask === undefined || Boolean(input[mask + (index >> 3)] & (128 >> (index & 7))),
    );
    move(flags.filter(Boolean).length * 4);
    return flags;
  }
  const fields = (handler: (field: number) => void) => {
    for (let field; (field = byte()) !== 0;) handler(field);
  };
  if (byte() !== 1) throw new Error('7-Zip rename requires a plain file directory header.');
  let field = byte();
  if (field === 2) {
    fields(() => move(integer()));
    field = byte();
  }
  if (field === 4) {
    let folders = 0;
    let folderCrcs: boolean[] = [];
    fields((section) => {
      if (section === 6) {
        integer(); // Pack position.
        const streams = count();
        fields((property) => {
          if (property === 9) for (let i = 0; i < streams; i++) integer();
          else if (property === 10) crcFlags(streams);
          else throw invalid();
        });
      } else if (section === 7) {
        if (byte() !== 11) throw invalid();
        folders = count();
        if (byte() !== 0) throw new Error('External 7-Zip folder headers are unsupported.');
        for (let i = 0; i < folders; i++) {
          const coders = count();
          const flags = byte();
          const methodLength = flags & 15;
          if (coders !== 1 || flags & ~0x2f || !methodLength)
            throw new Error('This 7-Zip coder layout cannot be edited.');
          const method = move(methodLength);
          if (methodLength === 4 && view.getUint32(method) === 0x06f10701)
            throw new Error('Encrypted 7-Zip archives cannot be edited.');
          if (flags & 0x20) move(integer());
        }
        if (byte() !== 12) throw invalid();
        for (let i = 0; i < folders; i++) integer();
        fields((property) => {
          if (property !== 10 || folderCrcs.length) throw invalid();
          folderCrcs = crcFlags(folders);
        });
      } else if (section === 8) {
        const substreams = new Array<number>(folders).fill(1);
        fields((property) => {
          if (property === 13) {
            for (let i = 0; i < folders; i++) substreams[i] = count();
          } else if (property === 9) {
            const lengths = substreams.reduce((sum, n) => sum + Math.max(n - 1, 0), 0);
            if (lengths > 2000) throw invalid();
            for (let i = 0; i < lengths; i++) integer();
          } else if (property === 10) {
            const crcs = substreams
              .filter((n, index) => n !== 1 || !folderCrcs[index])
              .reduce((sum, n) => sum + n, 0);
            if (crcs > 2000) throw invalid();
            crcFlags(crcs);
          } else throw invalid();
        });
      } else throw invalid();
    });
    field = byte();
  }
  if (field !== 5) throw new Error('This 7-Zip file directory layout cannot be edited.');
  const files = count();
  const names: { start: number; end: number }[] = [];
  fields((property) => {
    const length = integer();
    const end = offset + length;
    if (property !== 17) {
      move(length);
      return;
    }
    if (!length || byte() !== 0 || names.length)
      throw new Error('External 7-Zip name tables are unsupported.');
    for (let i = 0; i < files; i++) {
      const start = offset;
      while (offset + 2 <= end && view.getUint16(offset, true) !== 0) move(2);
      if (offset + 2 > end || start === offset) throw invalid();
      names.push({ start, end: offset });
      move(2);
    }
    if (offset !== end) throw invalid();
  });
  if (!names.length || byte() !== 0 || offset !== input.length) throw invalid();
  return { start, names };
}
