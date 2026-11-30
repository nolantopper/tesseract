import { Vector3, type PerspectiveCamera } from 'three';

export function scrollModelCamera(
  camera: PerspectiveCamera,
  target: Vector3,
  direction: Vector3,
  travel: number,
) {
  const forward = camera.getWorldDirection(new Vector3());
  // Keep a forward orbit pivot while allowing the camera to pass through it.
  const distance = Math.max(
    camera.near * 4,
    camera.position.distanceTo(target) - travel * direction.dot(forward),
  );
  camera.position.addScaledVector(direction, travel);
  target.copy(camera.position).addScaledVector(forward, distance);
}

export function surfaceScrollScale(distance: number, range: number) {
  if (distance >= range || range <= 0) return 1;
  const t = Math.max(0, distance / range);
  return 0.25 + 0.75 * t * t * (3 - 2 * t);
}
