import { createHash } from 'node:crypto';
import { fileReplacementLimit, workspaceChunkSize } from '../shared/workspace-edit.js';

export interface UploadChunk {
  id: string;
  offset: number;
  size: number;
  sha256: string;
}

interface Upload {
  owner: string;
  bytes: Buffer;
  received: number;
  sha256: string;
  timer: NodeJS.Timeout;
}

// The original is touched only after the entire, revision-bound upload verifies.
export class WorkspaceUploads {
  private active = new Map<string, Upload>();

  append(owner: string, chunk: UploadChunk, bytes: Buffer) {
    const { id, offset, size, sha256 } = chunk;
    if (
      !bytes.length ||
      bytes.length > workspaceChunkSize ||
      size > fileReplacementLimit ||
      offset < 0 ||
      offset + bytes.length > size
    )
      throw new Error('Invalid replacement chunk.');
    let upload = this.active.get(id);
    if (!upload) {
      if (offset !== 0) throw new Error('This upload expired. Retry the save.');
      if (this.active.size >= 2) throw new Error('Other files are saving. Retry shortly.');
      const timer = setTimeout(() => this.active.delete(id), 60_000);
      timer.unref();
      upload = { owner, bytes: Buffer.alloc(size), received: 0, sha256, timer };
      this.active.set(id, upload);
    }
    if (upload.owner !== owner || upload.bytes.length !== size || upload.sha256 !== sha256)
      throw new Error('Replacement does not match the pending upload.');
    if (offset !== upload.received) {
      if (
        offset + bytes.length <= upload.received &&
        bytes.equals(upload.bytes.subarray(offset, offset + bytes.length))
      )
        return { received: upload.received };
      throw new Error('Unexpected replacement chunk offset.');
    }
    bytes.copy(upload.bytes, offset);
    upload.received += bytes.length;
    upload.timer.refresh();
    if (upload.received < size) return { received: upload.received };
    clearTimeout(upload.timer);
    this.active.delete(id);
    if (createHash('sha256').update(upload.bytes).digest('hex') !== sha256)
      throw new Error('Replacement checksum mismatch. Retry the save.');
    return { bytes: upload.bytes };
  }
}
