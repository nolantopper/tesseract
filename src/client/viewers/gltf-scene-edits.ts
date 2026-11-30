import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { gltfSceneEdits, type GltfSceneEdit } from '../../shared/gltf-edits';
import {
  editGltfDocument,
  GltfMaterialEditor,
  type GltfDocument,
  type GltfNode,
} from './glb-edits';

const maxBytes = 64 * 1024 * 1024;
const maxDuplicatedNodes = 2000;
const visibility = 'KHR_node_visibility';

function animatedNodes(document: GltfDocument) {
  const animated = new Set<number>();
  for (const animation of document.animations ?? [])
    for (const { target } of animation.channels ?? []) {
      if (target?.node !== undefined) animated.add(target.node);
      const pointer = target?.extensions?.KHR_animation_pointer?.pointer;
      const index = pointer?.match(/^\/nodes\/(\d+)(?:\/|$)/)?.[1];
      if (index !== undefined) animated.add(Number(index));
    }
  return animated;
}

function checkTransform(values: number[]) {
  if (!values.every((value) => Number.isFinite(Math.fround(value))))
    throw new Error('This change produces an invalid glTF transform.');
}

function transformNode(
  node: GltfNode,
  edit: Extract<GltfSceneEdit, { kind: 'translate' | 'scale' | 'rotate' }>,
) {
  switch (edit.kind) {
    case 'translate': {
      const offset = new Vector3(...edit.offset);
      if (node.matrix) {
        const matrix = [...node.matrix];
        matrix[12] += offset.x;
        matrix[13] += offset.y;
        matrix[14] += offset.z;
        checkTransform(matrix);
        node.matrix = matrix;
      } else {
        const translation = new Vector3(...(node.translation ?? [0, 0, 0])).add(offset).toArray();
        checkTransform(translation);
        node.translation = translation;
      }
      break;
    }
    case 'scale': {
      if (edit.factor.some((factor) => Math.fround(factor) === 0))
        throw new Error('Scale factors must be nonzero. Use visibility to hide a node.');
      const factor = new Vector3(...edit.factor);
      if (node.matrix) {
        const matrix = new Matrix4().fromArray(node.matrix).scale(factor).toArray();
        checkTransform(matrix);
        node.matrix = matrix;
      } else {
        const scale = new Vector3(...(node.scale ?? [1, 1, 1])).multiply(factor).toArray();
        checkTransform(scale);
        node.scale = scale;
      }
      break;
    }
    case 'rotate': {
      const radians = Math.PI / 180;
      const [x, y, z] = edit.degrees.map((degrees) => (degrees % 360) * radians);
      const offset = new Quaternion().setFromEuler(new Euler(x, y, z, 'XYZ'));
      if (node.matrix) {
        const original = new Matrix4().fromArray(node.matrix);
        const position = new Vector3();
        const rotation = new Quaternion();
        const scale = new Vector3();
        original.decompose(position, rotation, scale);
        const recomposed = new Matrix4().compose(position, rotation, scale).toArray();
        if (
          !recomposed.every(
            (value, i) => Math.abs(value - node.matrix![i]) <= 1e-6 * Math.max(1, Math.abs(value)),
          )
        )
          throw new Error('This node matrix cannot be rotated as a glTF TRS transform.');
        const matrix = new Matrix4().compose(position, rotation.multiply(offset), scale).toArray();
        checkTransform(matrix);
        node.matrix = matrix;
      } else {
        const rotation = new Quaternion(...(node.rotation ?? [0, 0, 0, 1]))
          .multiply(offset)
          .normalize()
          .toArray();
        checkTransform(rotation);
        node.rotation = rotation;
      }
      break;
    }
  }
}

function duplicateNode(
  document: GltfDocument,
  index: number,
  name: string | undefined,
  animated: Set<number>,
  lastNode: number,
) {
  const links: number[][] = [];
  for (const node of document.nodes) if (node.children?.includes(index)) links.push(node.children);
  for (const scene of document.scenes ?? [])
    if (scene.nodes?.includes(index)) links.push(scene.nodes);
  if (!links.length) throw new Error('This node is not attached to a glTF scene.');

  const joints = new Set<number>();
  for (const skin of document.skins ?? []) {
    for (const joint of skin.joints ?? []) joints.add(joint);
    if (skin.skeleton !== undefined) joints.add(skin.skeleton);
  }
  const pending = [index];
  const clones = new Map<number, number>();
  // Gather the subtree first so cycles, shared children, or unsupported nodes don't emit partial copies.
  for (let cursor = 0; cursor < pending.length; cursor++) {
    const id = pending[cursor];
    const node = document.nodes[id];
    if (!node || clones.has(id)) throw new Error('Model nodes do not form a valid glTF hierarchy.');
    if (node.skin !== undefined || joints.has(id) || animated.has(id))
      throw new Error('Duplicating animated or skinned nodes is not supported.');
    const nextId = document.nodes.length + clones.size;
    if (nextId >= lastNode) throw new Error('A scene edit can duplicate at most 2,000 nodes.');
    clones.set(id, nextId);
    for (const child of node.children ?? []) pending.push(child);
  }

  for (const id of pending) {
    const node = document.nodes[id];
    const clone = { ...node };
    if (node.children) clone.children = node.children.map((child) => clones.get(child)!);
    if (id === index) clone.name = name ?? `${node.name || 'Node'} copy`;
    document.nodes.push(clone);
  }
  const copy = clones.get(index)!;
  for (const link of links) link.push(copy);
  return copy;
}

/** Apply ordered node edits as one draft while keeping glTF resources and GLB chunks intact. */
export function editGltfScene(
  source: ArrayBuffer,
  format: 'glb' | 'gltf',
  edits: readonly GltfSceneEdit[],
): ArrayBuffer {
  if (source.byteLength > maxBytes) throw new Error('glTF exceeds the 64 MiB edit limit.');
  const batch = gltfSceneEdits.parse(edits);
  const output = editGltfDocument(source, format, (document) => {
    const aliases = new Map<string, number>();
    const material = new GltfMaterialEditor(document);
    const lastNode = (document.nodes?.length ?? 0) + maxDuplicatedNodes;
    let animated: Set<number> | undefined;
    for (const edit of batch) {
      const index = typeof edit.node === 'number' ? edit.node : aliases.get(edit.node);
      const node = index === undefined ? undefined : document.nodes?.[index];
      if (index === undefined || !node) throw new Error('Model node is no longer available.');
      switch (edit.kind) {
        case 'rename':
          node.name = edit.name;
          break;
        case 'set_visibility':
          node.extensions = { ...node.extensions, [visibility]: { visible: edit.visible } };
          if (!(document.extensionsUsed ??= []).includes(visibility))
            document.extensionsUsed.push(visibility);
          break;
        case 'set_color':
        case 'set_material':
          material.edit(index, edit.primitive, edit);
          break;
        case 'duplicate':
          if (aliases.has(edit.as)) throw new Error(`Duplicate scene edit alias: ${edit.as}.`);
          animated ??= animatedNodes(document);
          aliases.set(edit.as, duplicateNode(document, index, edit.name, animated, lastNode));
          material.nodesDuplicated();
          break;
        case 'translate':
        case 'rotate':
        case 'scale':
          animated ??= animatedNodes(document);
          if (animated.has(index))
            throw new Error('Transforms of animated glTF nodes are not editable.');
          transformNode(node, edit);
          break;
      }
    }
  });
  if (output.byteLength > maxBytes)
    throw new Error('The edited glTF exceeds the 64 MiB edit limit.');
  return output;
}
