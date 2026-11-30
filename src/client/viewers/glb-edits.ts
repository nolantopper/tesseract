import { Color } from 'three';

export type GlbPaint = { node: number; primitive: number; color: string };
type Material = {
  alphaMode?: string;
  pbrMetallicRoughness?: {
    baseColorTexture?: unknown;
    baseColorFactor?: [number, number, number, number];
    metallicFactor?: number;
    roughnessFactor?: number;
  };
};
type Primitive = { material?: number; attributes: Record<string, number> };
type Mesh = { primitives: Primitive[] };
export type GltfNode = {
  name?: string;
  mesh?: number;
  skin?: number;
  children?: number[];
  translation?: [number, number, number];
  rotation?: [number, number, number, number];
  scale?: [number, number, number];
  matrix?: number[];
  extensions?: Record<string, unknown>;
};
export type GltfDocument = {
  nodes: GltfNode[];
  meshes?: Mesh[];
  materials?: Material[];
  scenes?: { nodes?: number[] }[];
  skins?: { joints?: number[]; skeleton?: number }[];
  animations?: {
    channels?: {
      target?: { node?: number; extensions?: { KHR_animation_pointer?: { pointer?: string } } };
    }[];
  }[];
  extensionsUsed?: string[];
};

const encode = (document: GltfDocument) => new TextEncoder().encode(JSON.stringify(document));
const decode = (source: Uint8Array) =>
  JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(source)) as GltfDocument;

export function unpackGlb(source: ArrayBuffer) {
  if (source.byteLength < 20) throw new Error('Invalid GLB header.');
  const header = new DataView(source);
  const jsonLength = header.getUint32(12, true);
  const binaryOffset = 20 + jsonLength;
  if (
    header.getUint32(0, true) !== 0x46546c67 ||
    header.getUint32(4, true) !== 2 ||
    header.getUint32(8, true) !== source.byteLength ||
    header.getUint32(16, true) !== 0x4e4f534a ||
    jsonLength % 4 !== 0 ||
    binaryOffset > source.byteLength
  )
    throw new Error('Invalid GLB header.');
  return {
    document: decode(new Uint8Array(source, 20, jsonLength)),
    tail: new Uint8Array(source, binaryOffset),
  };
}

export function packGlb(document: GltfDocument, tail: Uint8Array): ArrayBuffer {
  const json = encode(document);
  const paddedLength = Math.ceil(json.length / 4) * 4;
  const output = new ArrayBuffer(20 + paddedLength + tail.byteLength);
  const header = new DataView(output);
  header.setUint32(0, 0x46546c67, true);
  header.setUint32(4, 2, true);
  header.setUint32(8, output.byteLength, true);
  header.setUint32(12, paddedLength, true);
  header.setUint32(16, 0x4e4f534a, true);
  const bytes = new Uint8Array(output);
  bytes.fill(0x20, 20, 20 + paddedLength);
  bytes.set(json, 20);
  bytes.set(tail, 20 + paddedLength);
  return output;
}

export function editGltfDocument(
  source: ArrayBuffer,
  format: 'glb' | 'gltf',
  edit: (document: GltfDocument) => void,
): ArrayBuffer {
  if (format === 'glb') {
    const { document, tail } = unpackGlb(source);
    edit(document);
    return packGlb(document, tail);
  }
  const document = decode(new Uint8Array(source));
  edit(document);
  return encode(document).buffer;
}

export function repaintGltf(source: ArrayBuffer, edits: Iterable<GlbPaint>): ArrayBuffer {
  return editGltfDocument(source, 'gltf', (document) => repaintGltfDocument(document, edits));
}

export function repaintGlb(source: ArrayBuffer, edits: Iterable<GlbPaint>): ArrayBuffer {
  return editGltfDocument(source, 'glb', (document) => repaintGltfDocument(document, edits));
}

function repaintGltfDocument(document: GltfDocument, edits: Iterable<GlbPaint>) {
  const editor = new GltfMaterialEditor(document);
  for (const edit of edits) editor.edit(edit.node, edit.primitive, edit);
}

type MaterialEdit = { color?: string; metallic?: number; roughness?: number; opacity?: number };

export class GltfMaterialEditor {
  private readonly editedMeshes = new Map<number, Mesh>();

  constructor(private readonly document: GltfDocument) {}

  /** The cloned nodes share the current meshes, so future edits must copy them first. */
  nodesDuplicated() {
    this.editedMeshes.clear();
  }

  edit(nodeIndex: number, primitiveIndex: number | undefined, edit: MaterialEdit) {
    const node = this.document.nodes?.[nodeIndex];
    const meshes = this.document.meshes;
    const original = meshes?.[node?.mesh ?? -1];
    if (
      !original?.primitives.length ||
      (primitiveIndex !== undefined && !original.primitives[primitiveIndex])
    )
      throw new Error('Model part is no longer available.');
    if (
      edit.color === undefined &&
      edit.metallic === undefined &&
      edit.roughness === undefined &&
      edit.opacity === undefined
    )
      throw new Error('Choose a color, metallic, roughness, or opacity value.');

    // A glTF mesh and material can be shared by different nodes.
    let mesh = this.editedMeshes.get(nodeIndex);
    if (!mesh) {
      mesh = { ...original, primitives: [...original.primitives] };
      node.mesh = meshes!.push(mesh) - 1;
      this.editedMeshes.set(nodeIndex, mesh);
    }
    const materials = (this.document.materials ??= []);
    const first = primitiveIndex ?? 0;
    const end = primitiveIndex === undefined ? mesh.primitives.length : first + 1;
    const rgb = edit.color === undefined ? undefined : new Color(edit.color);
    for (let index = first; index < end; index++) {
      const primitive = mesh.primitives[index];
      const material = { ...materials[primitive.material ?? -1] };
      const pbr = { ...material.pbrMetallicRoughness };
      let attributes = primitive.attributes;
      if (rgb) {
        delete pbr.baseColorTexture;
        const { COLOR_0: _vertexColor, ...withoutColor } = attributes;
        attributes = withoutColor;
      }
      if (rgb || edit.opacity !== undefined) {
        const [r, g, b, a] = pbr.baseColorFactor ?? [1, 1, 1, 1];
        pbr.baseColorFactor = [rgb?.r ?? r, rgb?.g ?? g, rgb?.b ?? b, edit.opacity ?? a];
      }
      if (edit.opacity !== undefined && edit.opacity < 1) material.alphaMode = 'BLEND';
      if (edit.metallic !== undefined) pbr.metallicFactor = edit.metallic;
      if (edit.roughness !== undefined) pbr.roughnessFactor = edit.roughness;
      mesh.primitives[index] = {
        ...primitive,
        attributes,
        material: materials.push({ ...material, pbrMetallicRoughness: pbr }) - 1,
      };
    }
  }
}
