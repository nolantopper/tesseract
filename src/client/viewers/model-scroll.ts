import { MathUtils, Vector3, type PerspectiveCamera } from 'three';

export const wheelScrollGain = 0.00104;
export const wheelEasingMs = 80;
const interiorScrollScale = 0.0006 / wheelScrollGain;
const wallScrollScale = 0.00024 / wheelScrollGain;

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

export function scrollSurfaceClearance(distance: number, range: number) {
  return MathUtils.smoothstep(distance, 0, range);
}

export function recoverScrollClearance(clearance: number, elapsedMs: number) {
  return Math.min(1, clearance + elapsedMs / wheelEasingMs);
}

export function scrollTravelScale(
  clearance: number,
  distanceOutsideBounds: number,
  transitionRange: number,
) {
  const exterior = MathUtils.smoothstep(distanceOutsideBounds, 0, transitionRange);
  const openSpaceScale = MathUtils.lerp(interiorScrollScale, 1, exterior);
  return MathUtils.lerp(wallScrollScale, openSpaceScale, clearance);
}
