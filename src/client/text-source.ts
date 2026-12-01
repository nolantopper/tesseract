export const textLimit = 256 * 1024;

export function modelSourceRoot(format: string) {
  if (format === 'urdf') return 'robot';
  if (format === 'mjcf') return 'mujoco';
}

const invalidText = 'Text edits require UTF-8 with consistent LF or CRLF line endings.';

export function decodeTextSource(bytes: ArrayBuffer) {
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(invalidText);
  }
  const bom = source.startsWith('\uFEFF');
  const content = bom ? source.slice(1) : source;
  const crlf = content.includes('\r\n');
  if (content.includes('\0') || /\r(?!\n)/.test(content) || (crlf && /(?<!\r)\n/.test(content)))
    throw new Error(invalidText);
  return { text: content.replaceAll('\r\n', '\n'), bom, crlf };
}

export function encodeTextSource(text: string, { bom, crlf }: ReturnType<typeof decodeTextSource>) {
  if (text.includes('\0') || text.includes('\r')) throw new Error(invalidText);
  const result = new TextEncoder().encode(
    (bom ? '\uFEFF' : '') + (crlf ? text.replaceAll('\n', '\r\n') : text),
  );
  if (result.byteLength > textLimit) throw new Error('Edited text exceeds 256 KiB.');
  return result;
}
