import { z } from 'zod';

const fragment = z
  .string()
  .max(21848)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
export const byteEdits = z
  .array(
    z.strictObject({
      offset: z.number().int().nonnegative(),
      expectedBase64: fragment,
      replacementBase64: fragment,
    }),
  )
  .min(1)
  .max(64);

export function spliceFileBytes(source: ArrayBuffer, edits: z.infer<typeof byteEdits>) {
  const input = new Uint8Array(source);
  const decode = (value: string) => Uint8Array.from(atob(value), (ch) => ch.charCodeAt(0));
  let previousEnd = 0;
  let previousOffset = -1;
  let size = input.length;
  const chunks = edits.map(({ offset, expectedBase64, replacementBase64 }) => {
    const before = decode(expectedBase64);
    const after = decode(replacementBase64);
    if (offset <= previousOffset || offset < previousEnd || offset + before.length > input.length)
      throw new Error('Use ascending, nonoverlapping offsets in the current draft.');
    if (!before.every((v, i) => input[offset + i] === v))
      throw new Error('The bytes at this offset have changed.');
    previousOffset = offset;
    previousEnd = offset + before.length;
    size += after.length - before.length;
    return { offset, end: previousEnd, after };
  });
  if (size < 1 || size > 64 * 1024 * 1024)
    throw new Error('A draft must be between 1 byte and 64 MiB.');
  const output = new Uint8Array(size);
  let written = 0;
  let read = 0;
  for (const { offset, end, after } of chunks) {
    output.set(input.subarray(read, offset), written);
    written += offset - read;
    output.set(after, written);
    written += after.length;
    read = end;
  }
  output.set(input.subarray(read), written);
  return output.buffer;
}
