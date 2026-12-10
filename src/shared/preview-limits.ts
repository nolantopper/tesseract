import { rasterIds } from './formats.js';
import type { Format } from './types.js';

const MiB = 1024 * 1024;
export const maxPreviewReadBytes = 128 * MiB;
export const rasterLimits = {
  inputBytes: maxPreviewReadBytes,
  framePixels: 16 * 1024 * 1024,
  volumeBytes: 128 * MiB,
} as const;
export const tableLimits = { readBytes: maxPreviewReadBytes, decodedPageBytes: 64 * MiB } as const;

// Count encoded assets, expanded layers and decoded pixels independently.
export const modelLimits = {
  inputBytes: maxPreviewReadBytes,
  assetBytes: 256 * MiB,
  assets: 512,
  texturePixels: 64 * 1024 * 1024,
  sceneBytes: 512 * MiB,
  vertices: 6_000_000,
  parseTimeoutMs: 90_000,
} as const;

export function previewInputLimit(format: Format) {
  if (format.id === 'zip') return maxPreviewReadBytes;
  if (format.kind === 'model') return modelLimits.inputBytes;
  if (rasterIds.includes(format.id)) return rasterLimits.inputBytes;
  if (format.id === 'sqlite' || format.id === 'parquet') return tableLimits.readBytes;
  return 64 * MiB;
}
