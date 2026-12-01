// Add an empty description to the bundled ADD fixture so tests can exercise both layouts.
export function withTfliteDescriptionField(original: Uint8Array): ArrayBuffer {
  const view = new DataView(original.buffer, original.byteOffset, original.byteLength);
  const root = view.getUint32(0, true);
  const vtable = root - view.getInt32(root, true);
  const size = view.getUint16(vtable + 2, true);
  const field = root + size;
  const fixture = new Uint8Array(original.length + 16);
  fixture.set(original.subarray(0, field));
  fixture.set(original.subarray(field), field + 8);
  const layout = new DataView(fixture.buffer);
  layout.setUint16(vtable + 2, size + 4, true);
  layout.setUint16(vtable + 10, size, true);
  for (const slot of [1, 2, 4]) {
    const pointer = root + layout.getUint16(vtable + 4 + slot * 2, true);
    layout.setUint32(pointer, layout.getUint32(pointer, true) + 8, true);
  }
  layout.setUint32(field, original.length + 8 - field, true);
  return fixture.buffer;
}
