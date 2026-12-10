import type { BufferGeometry, Material } from 'three';
import { modelLimits } from '../../shared/preview-limits';

// Allow for Object3D, geometry wrappers, matrices and viewer bookkeeping per instance.
// Geometry buffer estimates include the retained CPU data and its GPU upload.
export const modelNodeBytes = 2048;
const materialBytes = 1024;
export function checkModelMemory(bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > modelLimits.sceneBytes)
    throw new Error('Model exceeds the 512 MiB scene memory budget.');
}

export class ModelMemoryBudget {
  private bytes = 0;
  private buffers = new WeakSet<ArrayBufferLike>();
  private materials = new WeakSet<Material>();

  reserve(bytes: number) {
    this.bytes += bytes;
    checkModelMemory(this.bytes);
  }

  // A worker bakes a fresh set of world-space attributes for every drawable.
  baked(geometry: BufferGeometry, components: number, materials: number) {
    const vertices = geometry.getAttribute('position')?.count ?? 0;
    this.reserve(
      modelNodeBytes +
        materials * materialBytes +
        geometry.groups.length * 64 +
        (vertices * components + (geometry.index?.count ?? 0)) * 8,
    );
  }

  buffer(buffer: ArrayBufferLike) {
    if (this.buffers.has(buffer)) return;
    this.buffers.add(buffer);
    this.reserve(buffer.byteLength * 2);
  }

  drawable(geometry: BufferGeometry, material: Material | Material[]) {
    this.reserve(modelNodeBytes + geometry.groups.length * 64);
    for (const item of Array.isArray(material) ? material : [material]) {
      if (this.materials.has(item)) continue;
      this.materials.add(item);
      this.reserve(materialBytes);
    }
    const attributes = [
      ...Object.values(geometry.attributes),
      geometry.index,
      ...Object.values(geometry.morphAttributes).flatMap((list) => list ?? []),
    ];
    for (const attribute of attributes) {
      if (!attribute) continue;
      this.buffer(attribute.array.buffer);
    }
  }
}
