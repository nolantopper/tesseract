const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const magic = '#ROSBAG V2.0\n';

export function renameRosbagTopic(source: ArrayBuffer, topic: string, name: string) {
  const replacement = encoder.encode(name);
  if (!/^\/[a-zA-Z_][a-zA-Z0-9_]*(?:\/[a-zA-Z_][a-zA-Z0-9_]*)*$/.test(name))
    throw new Error('Enter an absolute ROS topic name.');
  if (replacement.length !== encoder.encode(topic).length)
    throw new Error('A ROS bag topic rename requires the same UTF-8 byte length.');
  const input = new Uint8Array(source);
  const view = new DataView(source);
  if (decoder.decode(input.subarray(0, magic.length)) !== magic)
    throw new Error('Only ROS1 version 2 bags can be edited.');
  const invalid = () => new Error('Invalid ROS bag record.');
  const output = new Uint8Array(source.slice(0));
  const names = new Map<number, string>();
  const selected = new Set<number>();
  const indexed = new Set<number>();
  function fields(start: number, end: number) {
    const result = new Map<string, Uint8Array>();
    for (let offset = start; offset < end;) {
      if (offset + 4 > end) throw invalid();
      const length = view.getUint32(offset, true);
      offset += 4;
      if (length > end - offset) throw invalid();
      const definition = input.subarray(offset, offset + length);
      const equals = definition.indexOf(61);
      if (equals < 1) throw invalid();
      const key = decoder.decode(definition.subarray(0, equals));
      if (result.has(key)) throw invalid();
      result.set(key, definition.subarray(equals + 1));
      offset += length;
    }
    return result;
  }
  function uint(bytes: Uint8Array | undefined, size = 4) {
    if (bytes?.length !== size) throw invalid();
    const value = new DataView(source, bytes.byteOffset, size);
    return size === 4 ? value.getUint32(0, true) : Number(value.getBigUint64(0, true));
  }
  let indexStart = -1;
  function scan(start: number, end: number, inChunk = false) {
    for (let offset = start; offset < end;) {
      if (offset + 8 > end) throw invalid();
      const fieldsEnd = offset + 4 + view.getUint32(offset, true);
      if (fieldsEnd + 4 > end) throw invalid();
      const header = fields(offset + 4, fieldsEnd);
      const dataStart = fieldsEnd + 4;
      const next = dataStart + view.getUint32(fieldsEnd, true);
      if (next > end) throw invalid();

      const operation = header.get('op');
      if (operation?.length !== 1) throw invalid();
      const opcode = operation[0];
      if (opcode === 3 && offset === magic.length && !inChunk) {
        indexStart = uint(header.get('index_pos'), 8);
        if (!Number.isSafeInteger(indexStart) || indexStart < next || indexStart >= end)
          throw new Error('Only indexed ROS1 bags can be edited.');
      } else if (indexStart < 0) throw invalid();
      else if (opcode === 5 && !inChunk && offset < indexStart) {
        if (decoder.decode(header.get('compression')) !== 'none')
          throw new Error('ROS bag topic edits require uncompressed chunks.');
        if (uint(header.get('size')) !== next - dataStart) throw invalid();
        scan(dataStart, next, true);
      } else if (opcode === 7) {
        const conn = uint(header.get('conn'));
        const field = header.get('topic');
        if (!field) throw invalid();
        const current = decoder.decode(field);
        const prior = names.get(conn);
        if (prior !== undefined && prior !== current) throw invalid();
        names.set(conn, current);
        if (!inChunk && offset >= indexStart) indexed.add(conn);
        if (current === topic) {
          selected.add(conn);
          output.set(replacement, field.byteOffset);
          const embedded = fields(dataStart, next).get('topic');
          if (embedded && decoder.decode(embedded) === topic)
            output.set(replacement, embedded.byteOffset);
        } else if (current === name) throw new Error('The ROS bag already contains that topic.');
      } else if ((inChunk && opcode !== 2) || (!inChunk && ![2, 4, 6].includes(opcode))) {
        throw new Error('Unsupported ROS bag record layout.');
      }
      offset = next;
    }
  }
  scan(magic.length, input.length);
  if (!selected.size || [...selected].some((conn) => !indexed.has(conn)))
    throw new Error('The selected ROS bag topic is unavailable.');
  return output.buffer;
}
