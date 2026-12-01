import { zipSync } from 'fflate';
import type { ManifoldToplevel } from 'manifold-3d';
import { readStlSolid, writeStlSolid } from './stl-geometry-edits';
import type { StlPoint } from './stl-mesh';

type SplitPlane = { point: StlPoint; normal: StlPoint };
type StlSplit = { positive: ArrayBuffer; negative: ArrayBuffer };

export function splitStl(
  source: ArrayBuffer,
  { point, normal }: SplitPlane,
  engine: ManifoldToplevel,
): StlSplit {
  if (!point.every((value) => Number.isFinite(Math.fround(value))))
    throw new Error('Use a finite point on the split plane.');
  const length = Math.hypot(...normal);
  if (!Number.isFinite(length) || length === 0)
    throw new Error('Use a nonzero finite plane normal.');
  const direction: StlPoint = [normal[0] / length, normal[1] / length, normal[2] / length];
  const offset = point[0] * direction[0] + point[1] * direction[1] + point[2] * direction[2];

  const solid = readStlSolid(source, engine);
  try {
    const [positive, negative] = solid.splitByPlane(direction, offset);
    try {
      const positiveVolume = positive.volume();
      const negativeVolume = negative.volume();
      const total = solid.volume();
      if (
        [positive, negative].some((part) => part.status() !== 'NoError' || part.isEmpty()) ||
        [positiveVolume, negativeVolume].some((volume) => !Number.isFinite(volume) || volume <= 0)
      )
        throw new Error('The plane must divide the STL into two nonempty solids.');
      if (Math.abs(positiveVolume + negativeVolume - total) > total * 1e-6)
        throw new Error('The split did not preserve the original volume.');
      return { positive: writeStlSolid(positive), negative: writeStlSolid(negative) };
    } finally {
      negative.delete();
      positive.delete();
    }
  } finally {
    solid.delete();
  }
}

export function bundleStlSplit(
  parts: StlSplit,
  sourceName: string,
  extension: 'stl' | 'obj' = 'stl',
): ArrayBuffer {
  const name = (sourceName.split(/[\\/]/).at(-1) ?? '')
    .replace(/\.(?:stl|obj)$/i, '')
    .replace(/[<>:"|?*\x00-\x1f]/g, '_')
    .replace(/^[. ]+|[. ]+$/g, '');
  const stem = [...name].slice(0, 120).join('') || 'mesh';
  return zipSync(
    {
      [`${stem}-positive.${extension}`]: new Uint8Array(parts.positive),
      [`${stem}-negative.${extension}`]: new Uint8Array(parts.negative),
    },
    { level: 0 },
  ).buffer;
}
