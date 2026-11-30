const maxFooter = 16 * 1024 * 1024;
const magic = 0x50415231; // PAR1
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function unsigned(value: number) {
  const bytes: number[] = [];
  while (value >= 128) {
    bytes.push((value & 127) | 128);
    value >>>= 7;
  }
  bytes.push(value);
  return bytes;
}

export function setParquetMetadata(source: ArrayBuffer, key: string, value: string) {
  if (/^(ARROW:schema|pandas|geo|org\.apache\.spark\..*|iceberg\..*)$/i.test(key))
    throw new Error('This Parquet metadata key is reserved for schema or geometry information.');
  const input = new DataView(source);
  const end = source.byteLength - 8;
  if (end < 4 || input.getUint32(0) !== magic || input.getUint32(end + 4) !== magic)
    throw new Error('Only standard, unencrypted Parquet files can be edited.');
  const size = input.getUint32(end, true);
  if (size > maxFooter || size > end - 4) throw new Error('Invalid Parquet footer size.');
  const offset = end - size;
  const footer = new Uint8Array(source, offset, size);
  let cursor = 0;
  const invalid = () => new Error('Invalid Parquet metadata.');
  const take = (length: number) => {
    const start = cursor;
    cursor += length;
    if (cursor > footer.length) throw invalid();
    return start;
  };
  const byte = () => footer[take(1)];
  function readVarint(limit: number) {
    let value = 0;
    for (let shift = 0; shift < limit * 7; shift += 7) {
      const digit = byte();
      value += (digit & 127) * 2 ** shift;
      if (digit < 128) return value;
    }
    throw invalid();
  }
  const binary = () => {
    const length = readVarint(5);
    const start = take(length);
    return footer.subarray(start, start + length);
  };
  function list() {
    const header = byte();
    const count = header >> 4;
    const length = count === 15 ? readVarint(5) : count;
    if (length > footer.length - cursor) throw invalid();
    return { type: header & 15, length };
  }
  function fields(visit: (id: number, type: number, start: number) => void) {
    let id = 0;
    while (true) {
      const start = cursor;
      const header = byte();
      if (!header) return start;
      const delta = header >> 4;
      const type = header & 15;
      if (delta) id += delta;
      else {
        const encoded = readVarint(5);
        id = (encoded >>> 1) ^ -(encoded & 1);
      }
      visit(id, type, start);
    }
  }
  function skip(type: number, depth = 0, inList = false) {
    if (depth > 64) throw invalid();
    switch (type) {
      case 1:
      case 2:
        if (inList && ![1, 2].includes(byte())) throw invalid();
        break;
      case 3:
        take(1);
        break;
      case 4:
      case 5:
      case 6:
        readVarint(10);
        break;
      case 7:
        take(8);
        break;
      case 8:
        binary();
        break;
      case 9:
      case 10: {
        const collection = list();
        for (let i = 0; i < collection.length; i++) skip(collection.type, depth + 1, true);
        break;
      }
      case 12:
        fields((_, child) => skip(child, depth + 1));
        break;
      default:
        throw new Error('This Parquet footer uses an unsupported metadata type.');
    }
  }
  let listStart = -1;
  let entriesStart = 0;
  let listEnd = 0;
  let entryCount = 0;
  let match: { entryStop: number; valueStart?: number; valueEnd?: number } | undefined;
  const stop = fields((id, type) => {
    if (id !== 5) return skip(type);
    if (type !== 9 || listStart !== -1) throw invalid();
    listStart = cursor;
    const entries = list();
    if (entries.type !== 12 && entries.length) throw invalid();
    entryCount = entries.length;
    entriesStart = cursor;
    for (let i = 0; i < entryCount; i++) {
      let current: string | undefined;
      let valueStart: number | undefined;
      let valueEnd: number | undefined;
      const entryStop = fields((field, next) => {
        if (field === 1 && next === 8 && current === undefined) current = decoder.decode(binary());
        else if (field === 2 && next === 8 && valueStart === undefined) {
          valueStart = cursor;
          binary();
          valueEnd = cursor;
        } else {
          // KeyValue has only two defined fields. Refuse unknown fields so inserting
          // an optional value never changes delta-encoded field IDs.
          throw invalid();
        }
      });
      if (current === undefined) throw invalid();
      if (current === key) {
        if (match) throw new Error('This Parquet metadata key appears more than once.');
        match = { entryStop, valueStart, valueEnd };
      }
    }
    listEnd = cursor;
  });
  if (cursor !== size) throw invalid();
  const keyBytes = encoder.encode(key);
  const valueBytes = encoder.encode(value);
  const valueLength = unsigned(valueBytes.length);
  const entry = [
    Uint8Array.of(0x18, ...unsigned(keyBytes.length)),
    keyBytes,
    Uint8Array.of(0x18, ...valueLength),
    valueBytes,
    Uint8Array.of(0),
  ];
  const listHeader = (length: number) =>
    length < 15 ? Uint8Array.of((length << 4) | 12) : Uint8Array.of(0xfc, ...unsigned(length));
  let chunks: Uint8Array[];
  if (match) {
    const start = match.valueStart ?? match.entryStop;
    const finish = match.valueEnd ?? start;
    chunks = [
      footer.subarray(0, start),
      Uint8Array.of(...(match.valueStart === undefined ? [0x18] : []), ...valueLength),
      valueBytes,
      footer.subarray(finish),
    ];
  } else if (listStart === -1) {
    // Field 5 can follow the existing fields using its absolute zigzag-encoded ID.
    chunks = [
      footer.subarray(0, stop),
      Uint8Array.of(0x09, 10),
      listHeader(1),
      ...entry,
      footer.subarray(stop),
    ];
  } else {
    chunks = [
      footer.subarray(0, listStart),
      listHeader(entryCount + 1),
      footer.subarray(entriesStart, listEnd),
      ...entry,
      footer.subarray(listEnd),
    ];
  }
  const newSize = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  if (newSize > maxFooter) throw new Error('Edited Parquet metadata exceeds 16 MiB.');
  const output = new Uint8Array(offset + newSize + 8);
  output.set(new Uint8Array(source, 0, offset));
  let target = offset;
  for (const chunk of chunks) {
    output.set(chunk, target);
    target += chunk.length;
  }
  const result = new DataView(output.buffer);
  result.setUint32(target, newSize, true);
  result.setUint32(target + 4, magic);
  return output.buffer;
}
