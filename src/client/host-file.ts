import { previewInputLimit, maxPreviewReadBytes } from '../shared/preview-limits';
import { detectFormat, formatProbeSize } from '../shared/formats';
import type { ReadResourceResult } from '@modelcontextprotocol/server';

import { fileReplacementLimit } from '../shared/workspace-edit';

export const hostPreviewLimit = fileReplacementLimit;

// The URI is opaque. Read only the response to the host-authorized request;
// hosts may return a canonical URI rather than echoing the requested URI.
export function hostResourceContent(resource: ReadResourceResult, uri: string) {
  const content =
    resource.contents.find((item) => item.uri === uri) ??
    (resource.contents.length === 1 ? resource.contents[0] : undefined);
  if (!content) throw new Error('The host did not return a unique opened-file resource.');
  return content;
}

export function hostResourceFile(resource: ReadResourceResult, uri: string, name: string): File {
  const content = hostResourceContent(resource, uri);
  let limit = previewInputLimit(detectFormat(name, new Uint8Array()));
  let data: BlobPart;
  if ('blob' in content) {
    if (content.blob.length > 4 * Math.ceil(maxPreviewReadBytes / 3))
      throw new Error(`Preview limit is ${limit / 1024 / 1024} MiB.`);
    // Decode aligned chunks to avoid a file-sized array of individual characters.
    const encoded = content.blob.replace(/[ \t\f\r\n]+/g, '');
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    const stride = 4 * 256 * 1024;
    try {
      for (let offset = 0; offset < encoded.length; offset += stride) {
        const chunk = encoded.slice(offset, offset + stride);
        if (chunk.endsWith('=') && offset + stride < encoded.length) throw new Error();
        const binary = atob(chunk);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
        if (offset === 0)
          limit = previewInputLimit(detectFormat(name, bytes.subarray(0, formatProbeSize(name))));
        chunks.push(bytes);
        if (content.blob.length > 4 * Math.ceil(limit / 3)) break;
      }
    } catch {
      throw new Error('The host returned invalid base64 file bytes.');
    }
    if (content.blob.length > 4 * Math.ceil(limit / 3))
      throw new Error(`Preview limit is ${limit / 1024 / 1024} MiB.`);
    data = new Blob(chunks);
  } else {
    // Never turn a lossy UTF-8 rendering of binary MCAP into a different file.
    if (/\.mcap$/i.test(name))
      throw new Error('The host returned text for a binary MCAP; base64 blob bytes are required.');
    data = content.text;
  }
  const file = new File([data], name, { type: content.mimeType });
  if (file.size > limit) throw new Error(`Preview limit is ${limit / 1024 / 1024} MiB.`);
  return file;
}
