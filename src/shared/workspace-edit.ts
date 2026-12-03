export const fileReplacementLimit = 64 * 1024 * 1024;

export const workspaceChunkSize = 1024 * 1024;

export interface DroppedFileMatch {
  name: string;
  size: number;
  sha256: string;
}
