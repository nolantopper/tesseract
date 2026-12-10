import { modelLimits } from '../../shared/preview-limits';
import * as T from 'three';
import { ModelMemoryBudget } from './model-memory';
import { bakedPartBounds, partBounds } from './model-bounds';
import {
  modelTextureSlots,
  restoreModelTexture,
  serializeModelTexture,
  type ModelTextureMaps,
} from './model-textures';

export const jointAttachment = Symbol('joint attachment');
export const cadSurfaces = Symbol('CAD surfaces');

type Material = {
  color: [number, number, number];
  mappedColor?: [number, number, number];
  opacity: number;
  metalness: number;
  roughness: number;
  maps?: ModelTextureMaps;
  emissive?: [number, number, number];
  normalScale?: [number, number];
  alphaTest?: number;
  transparent?: boolean;
};
const attributeNames = ['position', 'normal', 'color', 'uv', 'uv1', 'uv2'];
export interface Part {
  name: string;
  points: boolean;
  bounds?: number[];
  lines?: true;
  attributes: Record<string, { array: Float32Array; itemSize: number }>;
  index?: Uint16Array | Uint32Array;
  jointId?: string;
  usdPrimPath?: string;
  rhinoObjectId?: string;
  surfaces?: { first: number; last: number }[];
  materials?: Material[];
  groups?: { start: number; count: number; materialIndex?: number }[];
}

export function partsFromObject(root: T.Object3D): Part[] {
  const parts: Part[] = [];
  let vertices = 0;
  const memory = new ModelMemoryBudget();
  root.updateMatrixWorld(true);
  root.traverseVisible((object) => {
    if (!(
      object instanceof T.Mesh ||
      object instanceof T.Points ||
      object instanceof T.LineSegments
    ))
      return;
    const geometry = new T.BufferGeometry();
    try {
      const source: T.BufferGeometry = object.geometry;
      const sourcePosition = source.getAttribute('position');
      vertices += sourcePosition?.count ?? 0;
      if (!sourcePosition?.count || sourcePosition.itemSize !== 3)
        throw new Error('Scene contains invalid vertex positions.');
      if (vertices > modelLimits.vertices) throw new Error('Scene exceeds 6 million vertices.');
      const components = attributeNames.reduce(
        (sum, key) => sum + (source.getAttribute(key)?.itemSize ?? 0),
        0,
      );
      const generatedNormals = object instanceof T.Mesh && !source.getAttribute('normal') ? 3 : 0;
      memory.baked(
        source,
        components + generatedNormals,
        Array.isArray(object.material) ? object.material.length : 1,
      );
      for (const name of attributeNames) {
        const attribute = source.getAttribute(name);
        if (!attribute) continue;
        if (
          attribute.count !== sourcePosition.count ||
          attribute.itemSize < 1 ||
          attribute.itemSize > 4
        )
          throw new Error('Scene contains mismatched vertex attributes.');
        const array = new Float32Array(attribute.count * attribute.itemSize);
        for (let vertex = 0; vertex < attribute.count; vertex++)
          for (let channel = 0; channel < attribute.itemSize; channel++)
            array[vertex * attribute.itemSize + channel] = attribute.getComponent(vertex, channel);
        geometry.setAttribute(name, new T.BufferAttribute(array, attribute.itemSize));
      }
      if (source.index) {
        if (
          source.index.count > 18_000_000 ||
          source.index.array.some(
            (index) => !Number.isSafeInteger(index) || index < 0 || index >= sourcePosition.count,
          )
        )
          throw new Error('Scene contains invalid mesh indices.');
        geometry.setIndex(source.index.clone());
      }
      geometry.groups = source.groups.map((group) => ({ ...group }));
      geometry.applyMatrix4(object.matrixWorld);
      const position = geometry.getAttribute('position');
      if (!geometry.getAttribute('normal') && object instanceof T.Mesh)
        geometry.computeVertexNormals();
      const attributes: Part['attributes'] = {};
      for (const name of attributeNames) {
        const attribute = geometry.getAttribute(name);
        if (!attribute) continue;
        const array = attribute.array as Float32Array;
        if (array.some((value) => !Number.isFinite(value)))
          throw new Error('Scene contains invalid coordinates.');
        attributes[name] = { array, itemSize: attribute.itemSize };
      }
      const materials = (Array.isArray(object.material) ? object.material : [object.material]).map(
        (material: T.Material) => {
          const surface = material as T.MeshStandardMaterial;
          const maps: ModelTextureMaps = {};
          for (const slot of modelTextureSlots) {
            const texture = serializeModelTexture(surface[slot], slot);
            if (texture && attributes[texture.channel ? `uv${texture.channel}` : 'uv'])
              maps[slot] = texture;
          }
          return {
            color:
              surface.userData.usdFallbackColor ??
              ((surface.color ?? new T.Color(0x94a8bb)).toArray() as [number, number, number]),
            ...(maps.map &&
              surface.userData.usdFallbackColor && { mappedColor: surface.color.toArray() }),
            opacity: surface.opacity ?? 1,
            metalness: surface.metalness ?? 0.12,
            roughness: surface.roughness ?? 0.48,
            ...(Object.keys(maps).length && {
              maps,
              emissive: surface.emissive?.toArray() as [number, number, number] | undefined,
              normalScale: surface.normalScale?.toArray(),
              alphaTest: surface.alphaTest,
              transparent: surface.transparent,
            }),
          };
        },
      );
      let joint: T.Object3D | null = object;
      while (joint && !Reflect.has(joint.userData, jointAttachment)) joint = joint.parent;
      let usdPrim: T.Object3D | null = object;
      while (usdPrim && !usdPrim.userData.usdPrimPath) usdPrim = usdPrim.parent;
      parts.push({
        name: (object.name || object.parent?.name || 'Part').slice(0, 200),
        points: object instanceof T.Points,
        bounds: partBounds(object).premultiply(object.matrixWorld).toArray(),
        lines: object instanceof T.LineSegments ? true : undefined,
        attributes,
        index: geometry.index ? Uint32Array.from(geometry.index.array) : undefined,
        jointId: joint ? Reflect.get(joint.userData, jointAttachment) : undefined,
        usdPrimPath: usdPrim?.userData.usdPrimPath,
        rhinoObjectId: object.userData.rhinoObjectId,
        materials,
        groups: geometry.groups.map((group) => ({ ...group })),
      });
    } finally {
      geometry.dispose();
    }
  });
  if (!parts.length) throw new Error('No renderable geometry found.');
  return parts;
}

export type TextureBindings = Map<string, Array<(image: ImageBitmap) => void>>;

export function objectFromParts(
  parts: Part[],
  images?: ReadonlyMap<string, ImageBitmap>,
  pending?: TextureBindings,
): T.Group {
  const group = new T.Group();
  const add = partBuilder(group, images, pending);
  for (const part of parts) add(part);
  return group;
}

// Yield between batches so the Cancel button can interrupt large worker results.
export async function previewObjectFromParts(
  parts: Part[],
  pending: TextureBindings,
  signal: AbortSignal,
) {
  const group = new T.Group();
  const add = partBuilder(group, undefined, pending);
  let deadline = performance.now() + 12;
  try {
    signal.throwIfAborted();
    for (const part of parts) {
      add(part);
      if (performance.now() >= deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        signal.throwIfAborted();
        deadline = performance.now() + 12;
      }
    }
    return group;
  } catch (error) {
    pending.clear();
    disposeModel(group);
    throw error;
  }
}

function partBuilder(
  group: T.Group,
  images?: ReadonlyMap<string, ImageBitmap>,
  pending?: TextureBindings,
) {
  const textures = new Map<string, T.Texture>();
  return (part: Part) => {
    const geometry = new T.BufferGeometry();
    for (const [name, attribute] of Object.entries(part.attributes))
      geometry.setAttribute(name, new T.BufferAttribute(attribute.array, attribute.itemSize));
    if (part.index) geometry.setIndex(new T.BufferAttribute(part.index, 1));
    for (const entry of part.groups ?? [])
      geometry.addGroup(entry.start, entry.count, entry.materialIndex);
    const materials = part.materials?.map((surface) => {
      const material = new T.MeshStandardMaterial({
        color: new T.Color(...surface.color),
        opacity: surface.opacity,
        transparent: surface.transparent ?? surface.opacity < 1,
        ...(surface.alphaTest && { alphaTest: surface.alphaTest }),
        metalness: surface.metalness,
        roughness: surface.roughness,
        vertexColors: !!part.attributes.color,
      });
      if (surface.emissive) material.emissive.fromArray(surface.emissive);
      if (surface.normalScale) material.normalScale.fromArray(surface.normalScale);
      if ((images || pending) && surface.maps && !part.points && !part.lines) {
        for (const slot of modelTextureSlots) {
          const binding = surface.maps[slot];
          if (!binding) continue;
          const apply = (image: ImageBitmap) => {
            const key = JSON.stringify(binding);
            let texture = textures.get(key);
            if (!texture) {
              texture = restoreModelTexture(binding, image);
              textures.set(key, texture);
            }
            if (slot === 'map' && surface.mappedColor)
              material.color.fromArray(surface.mappedColor);
            material[slot] = texture;
            material.needsUpdate = true;
          };
          const image = images?.get(binding.image);
          if (image) apply(image);
          else if (pending) {
            const bindings = pending.get(binding.image) ?? [];
            bindings.push(apply);
            pending.set(binding.image, bindings);
          }
        }
      }
      return material;
    }) ?? [
      new T.MeshStandardMaterial({
        color: part.attributes.color ? 0xffffff : 0x94a8bb,
        metalness: 0.12,
        roughness: 0.48,
        vertexColors: !!part.attributes.color,
      }),
    ];
    const object = part.points
      ? new T.Points(geometry, new T.PointsMaterial())
      : part.lines
        ? new T.LineSegments(
            geometry,
            new T.LineBasicMaterial({ color: materials[0].color, toneMapped: false }),
          )
        : new T.Mesh(geometry, materials.length === 1 ? materials[0] : materials);
    if (part.points || part.lines) for (const material of materials) material.dispose();
    object.name = part.name;
    if (part.bounds) bakedPartBounds.set(object, new T.Matrix4().fromArray(part.bounds));
    if (part.jointId) Reflect.set(object.userData, jointAttachment, part.jointId);
    if (part.usdPrimPath) object.userData.usdPrimPath = part.usdPrimPath;
    if (part.rhinoObjectId) object.userData.rhinoObjectId = part.rhinoObjectId;
    if (part.surfaces) Reflect.set(object.userData, cadSurfaces, part.surfaces);
    group.add(object);
  };
}

export function disposeModel(root: T.Object3D) {
  const textures = new Set<T.Texture>();
  const images = new Set<ImageBitmap>();
  root.traverse((object) => {
    if (!(object instanceof T.Mesh || object instanceof T.Points || object instanceof T.Line))
      return;
    object.geometry.dispose();
    for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
      for (const value of Object.values(material))
        if (value instanceof T.Texture && !textures.has(value)) {
          textures.add(value);
          if (typeof ImageBitmap !== 'undefined' && value.image instanceof ImageBitmap)
            images.add(value.image);
          value.dispose();
        }
      material.dispose();
    }
  });
  for (const image of images) image.close();
}

export function lineSegments(points: ArrayLike<number>) {
  const result = new Float32Array(Math.max(0, points.length - 3) * 2);
  for (let i = 0; i + 5 < points.length; i += 3)
    for (let j = 0; j < 6; j++) result[i * 2 + j] = points[i + j];
  return new T.BufferGeometry().setAttribute('position', new T.BufferAttribute(result, 3));
}
