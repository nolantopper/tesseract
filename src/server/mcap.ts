import type { FileHandle } from 'node:fs/promises';
import { inspectMcapSummary } from '../shared/mcap.js';

export function inspectMcap(handle: FileHandle, size: number) {
  return inspectMcapSummary(size, async (offset, length) => {
    const data = Buffer.alloc(length);
    const { bytesRead } = await handle.read(data, 0, length, offset);
    return data.subarray(0, bytesRead);
  });
}
