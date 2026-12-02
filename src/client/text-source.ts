export { decodeTextSource, encodeTextSource, textLimit } from '../shared/text-source';

export function modelSourceRoot(format: string) {
  if (format === 'urdf') return 'robot';
  if (format === 'mjcf') return 'mujoco';
}
