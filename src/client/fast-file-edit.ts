import { z } from 'zod';
import { gltfSceneEdits, type GltfSceneEdit } from '../shared/gltf-edits';
import type { Artifact } from '../shared/types';
import type { ViewerContext, ViewSnapshot } from '../shared/view';
import {
  fileEditAction,
  fileEditActions,
  prepareFileEdit,
  type FileEditAction,
} from './file-edit-actions';
import { hostPreviewLimit } from './host-file';
import { textLimit } from './text-source';

const name = z.string().min(1).max(4096);
const index = z.number().int().nonnegative();
const coordinate = z.number().min(-1e9).max(1e9);
const translation = z.tuple([coordinate, coordinate, coordinate]);
const axis = z.enum(['x', 'y', 'z']);
const target = z
  .union([name, index])
  .describe('ID, source index, prim path, archive path, or name from the open file.');
const value = z.union([z.string().max(65536), z.number()]);
const time = z
  .union([z.number().nonnegative(), z.string().regex(/^\d{1,20}$/)])
  .describe(
    'Seconds for audio and video. For MCAP, an absolute log timestamp in nanoseconds as a string.',
  );

export const fastEditAction = z.union([
  z.strictObject({
    kind: z.literal('transform'),
    target: target
      .optional()
      .describe('Omit for a whole-file transform or one selected model part.'),
    translation: translation
      .optional()
      .describe('Relative XYZ offset in the source coordinate units.'),
    rotation: z
      .strictObject({ axis, degrees: z.number().min(-360_000).max(360_000) })
      .optional()
      .describe(
        'Relative rotation in degrees. Supported angles depend on the format. Use Z and clockwise quarter turns for images and video.',
      ),
    scale: z.number().min(1e-6).max(1e6).optional().describe('Relative uniform scale factor.'),
  }),
  z.strictObject({ kind: z.literal('rename'), target: target.optional(), name }),
  z.strictObject({
    kind: z.literal('set_color'),
    target: target.optional(),
    faceIndex: index.optional().describe('Zero-based source face index where supported.'),
    color: z.string().regex(/^#[\da-f]{6}$/i),
  }),
  z.strictObject({
    kind: z.literal('replace_text'),
    text: z.string().max(textLimit),
    find: z
      .string()
      .min(1)
      .max(textLimit)
      .optional()
      .describe('Exact match. Omit to replace all file text.'),
    all: z.boolean().optional().describe('Replace every exact match.'),
  }),
  z.strictObject({
    kind: z.literal('set_value'),
    dataset: name.optional().describe('Dataset or array path. NPZ paths include .npy.'),
    index: index.describe('Zero-based scalar element index.'),
    value,
  }),
  z.strictObject({
    kind: z.literal('set_value'),
    table: name,
    column: name,
    rowId: name.describe('Exact SQLite row ID expressed as a string.'),
    value,
  }),
  z.strictObject({ kind: z.literal('set_value'), key: name.describe('Metadata key.'), value }),
  z.strictObject({
    kind: z.literal('set_value'),
    value: z.string().max(65536).describe('Model description.'),
  }),
  z.strictObject({
    kind: z.literal('trim'),
    start: time,
    end: time,
    channelIds: z
      .array(index.max(65535))
      .min(1)
      .max(256)
      .optional()
      .describe('MCAP channels to keep. Omit for all channels.'),
  }),
  z
    .strictObject({
      kind: z.literal('replace_entry'),
      path: name.describe('Path of the existing file inside a ZIP or CBZ.'),
      text: z.string().max(1048576).optional(),
      base64: z.base64().max(1398104).optional(),
    })
    .refine(
      ({ text, base64 }) => (text === undefined) !== (base64 === undefined),
      'Provide exactly one of text or base64.',
    ),
]);

type FastEditAction = z.infer<typeof fastEditAction>;
type Writer = FileEditAction['kind'];
const writers = {
  transform: [
    'transform_stl',
    'transform_obj',
    'edit_usd_prim',
    'rotate_geometry',
    'translate_point_cloud',
    'translate_vtk_points',
    'translate_3ds_mesh',
    'translate_shapefile',
    'rotate_image',
    'rotate_avif',
    'rotate_video',
  ],
  rename: [
    'rename_archive_entry',
    'rename_extended_archive_entry',
    'rename_compressed_tar_entry',
    'rename_map_feature',
    'rename_recording_channel',
    'rename_rosbag_topic',
    'rename_e57_scan',
    'rename_rhino_object',
    'rename_step_product',
    'rename_ifc_object',
    'rename_fbx_model',
    'label_iges_entity',
    'set_iso_label',
    'set_media_title',
  ],
  set_color: ['recolor_step_part', 'edit_usd_prim'],
  replace_text: ['replace_text', 'replace_compressed_text'],
  set_value: [
    'set_array_value',
    'set_npz_value',
    'set_table_cell',
    'set_parquet_metadata',
    'set_model_description',
  ],
  trim: ['trim_media', 'trim_aiff', 'trim_recording'],
  replace_entry: ['edit_zip_member'],
} as const satisfies Record<FastEditAction['kind'], readonly Writer[]>;

function gltfFormat(artifact: Artifact) {
  const format = artifact.format.id;
  return format === 'glb' || format === 'gltf' ? format : undefined;
}

function availableWriters(artifact: Artifact, context?: ViewerContext | null) {
  const tar = /\.(?:t(?:xz|bz|bz2|zst)|tar\.(?:xz|bz2?|bzip2|zst|zstd))$/i.test(artifact.name);
  return fileEditActions(artifact, context).filter((writer) => {
    if (writer === 'rename_compressed_tar_entry') return tar;
    if (writer === 'replace_compressed_text') return !tar;
    return true;
  });
}

export function fastEditActions(
  artifact: Artifact,
  context?: ViewerContext | null,
): FastEditAction['kind'][] {
  if (artifact.entries || artifact.size > hostPreviewLimit) return [];
  const available = availableWriters(artifact, context);
  const gltf = gltfFormat(artifact);
  return (Object.keys(writers) as FastEditAction['kind'][]).filter(
    (kind) =>
      (gltf && (kind === 'transform' || kind === 'rename' || kind === 'set_color')) ||
      writers[kind].some((writer) => available.includes(writer)),
  );
}

function selectedTarget(snapshot: ViewSnapshot, explicit?: string | number) {
  if (explicit !== undefined) return explicit;
  const selected = snapshot.selected;
  if (selected?.parts && selected.parts.length > 1)
    throw new Error('Choose a target explicitly when several parts are selected.');
  return selected?.objectId ?? selected?.item?.id;
}

function modelObject(snapshot: ViewSnapshot, id: string | number | undefined) {
  if (snapshot.context?.kind === 'model')
    return snapshot.context.objects.find((object) => object.id === id);
}

function targetName(target: string | number | undefined) {
  if (typeof target === 'string') return target;
  throw new Error('Provide the target ID, name, or path.');
}

function targetIndex(target: string | number | undefined) {
  if (typeof target === 'number') return target;
  throw new Error('Provide the numeric source ID or index for the target.');
}

const unsupported = () =>
  new Error(
    'This fast edit is unavailable for the open file or parameters. Use a supported format action or stage a same-format file replacement.',
  );

function fileAction(
  artifact: Artifact,
  snapshot: ViewSnapshot,
  action: FastEditAction,
): FileEditAction {
  const available = availableWriters(artifact, snapshot.context);
  const allows = (writer: Writer) => available.includes(writer);
  switch (action.kind) {
    case 'transform': {
      const { translation, rotation, scale, target } = action;
      if (translation === undefined && rotation === undefined && scale === undefined)
        throw new Error('Provide a translation, rotation, or scale.');
      if (allows('edit_usd_prim')) {
        const id = selectedTarget(snapshot, target);
        return {
          kind: 'edit_usd_prim',
          primPath: modelObject(snapshot, id)?.usdPrimPath ?? targetName(id),
          translation,
          rotationDegrees: rotation && axisDegrees(rotation),
          scale,
        };
      }
      if (target === undefined && (allows('transform_stl') || allows('transform_obj')))
        return {
          kind: allows('transform_stl') ? 'transform_stl' : 'transform_obj',
          translation,
          rotation,
          scale,
        };
      if (translation && rotation === undefined && scale === undefined) {
        if (allows('translate_3ds_mesh')) {
          const id = selectedTarget(snapshot, target);
          return {
            kind: 'translate_3ds_mesh',
            name: modelObject(snapshot, id)?.name ?? targetName(id),
            offset: translation,
          };
        }
        if (allows('translate_shapefile') && translation[2] === 0)
          return {
            kind: 'translate_shapefile',
            x: translation[0],
            y: translation[1],
            featureId: target === undefined ? undefined : targetName(target),
          };
        if (
          target === undefined &&
          (allows('translate_point_cloud') || allows('translate_vtk_points'))
        )
          return {
            kind: allows('translate_point_cloud')
              ? 'translate_point_cloud'
              : 'translate_vtk_points',
            offset: translation,
          };
      }
      if (rotation && translation === undefined && scale === undefined) {
        if (target === undefined && allows('rotate_geometry') && rotation.degrees === 90)
          return { kind: 'rotate_geometry', axis: rotation.axis };
        if (rotation.axis === 'z' && rotation.degrees % 90 === 0) {
          const turns = (((rotation.degrees % 360) + 360) % 360) / 90;
          if (
            turns === 1 &&
            allows('rotate_image') &&
            (target === undefined || artifact.format.id === 'tiff')
          )
            return {
              kind: 'rotate_image',
              page: target === undefined ? undefined : targetIndex(target),
            };
          if (
            target === undefined &&
            (turns === 1 || turns === 2 || turns === 3) &&
            (allows('rotate_avif') || allows('rotate_video'))
          )
            return {
              kind: allows('rotate_avif') ? 'rotate_avif' : 'rotate_video',
              turns,
            };
        }
      }
      throw unsupported();
    }
    case 'rename': {
      const { name, target } = action;
      if (allows('set_iso_label') && target === undefined)
        return { kind: 'set_iso_label', label: name };
      if (allows('set_media_title') && target === undefined)
        return { kind: 'set_media_title', title: name };
      if (allows('rename_step_product'))
        return {
          kind: 'rename_step_product',
          name,
          productId: target === undefined ? undefined : targetIndex(target),
        };
      if (allows('rename_recording_channel'))
        return {
          kind: 'rename_recording_channel',
          channelId: targetIndex(
            target ??
              snapshot.selected?.channelId ??
              (snapshot.context?.kind === 'mcap' ? snapshot.context.topicChannelId : undefined),
          ),
          name,
        };
      if (allows('rename_map_feature'))
        return {
          kind: 'rename_map_feature',
          featureId: targetName(
            target ??
              (snapshot.context?.kind === 'map' ? snapshot.context.featureId : undefined) ??
              selectedTarget(snapshot),
          ),
          name,
        };
      const id = selectedTarget(snapshot, target);
      if (allows('rename_rhino_object'))
        return {
          kind: 'rename_rhino_object',
          objectId: modelObject(snapshot, id)?.rhinoObjectId ?? targetName(id),
          name,
        };
      if (allows('rename_ifc_object'))
        return {
          kind: 'rename_ifc_object',
          expressId: targetIndex(target),
          name,
        };
      if (allows('rename_fbx_model'))
        return {
          kind: 'rename_fbx_model',
          modelId: targetName(target),
          name,
        };
      if (allows('label_iges_entity'))
        return {
          kind: 'label_iges_entity',
          sequence: targetIndex(target),
          label: name,
        };
      if (allows('rename_e57_scan'))
        return {
          kind: 'rename_e57_scan',
          scanIndex: targetIndex(target),
          name,
        };
      if (allows('rename_rosbag_topic'))
        return {
          kind: 'rename_rosbag_topic',
          topic: targetName(
            target ?? (snapshot.context?.kind === 'bag' ? snapshot.context.topic : undefined),
          ),
          name,
        };
      const path =
        target ??
        (snapshot.context?.kind === 'container' ? snapshot.context.entry : undefined) ??
        (artifact.format.id === 'gz' ? artifact.name : undefined);
      for (const kind of [
        'rename_archive_entry',
        'rename_extended_archive_entry',
        'rename_compressed_tar_entry',
      ] as const) {
        if (allows(kind)) return { kind, path: targetName(path), name };
      }
      throw unsupported();
    }
    case 'set_value': {
      const value = String(action.value);
      if ('index' in action && allows('set_array_value')) {
        if (artifact.format.id === 'npy' && action.dataset !== undefined)
          throw new Error('An NPY file contains one array. Omit the dataset name.');
        return {
          kind: 'set_array_value',
          dataset: action.dataset,
          index: action.index,
          value,
        };
      }
      if ('index' in action && allows('set_npz_value'))
        return {
          kind: 'set_npz_value',
          array: targetName(action.dataset),
          index: action.index,
          value,
        };
      if ('table' in action && allows('set_table_cell'))
        return {
          kind: 'set_table_cell',
          table: action.table,
          column: action.column,
          rowId: action.rowId,
          value,
        };
      if ('key' in action && allows('set_parquet_metadata'))
        return {
          kind: 'set_parquet_metadata',
          key: action.key,
          value,
        };
      if (
        !('index' in action || 'table' in action || 'key' in action) &&
        allows('set_model_description')
      )
        return {
          kind: 'set_model_description',
          description: value,
        };
      throw unsupported();
    }
    case 'set_color': {
      const id = selectedTarget(snapshot, action.target);
      const objectId = targetName(id);
      if (allows('recolor_step_part')) {
        const selectedFace = action.target === undefined ? snapshot.selected?.face : undefined;
        const faceIndex =
          action.faceIndex ?? (selectedFace?.kind === 'surface' ? selectedFace.index : undefined);
        return faceIndex === undefined
          ? { kind: 'recolor_step_part', objectId, color: action.color }
          : { kind: 'recolor_step_face', objectId, faceIndex, color: action.color };
      }
      if (allows('edit_usd_prim') && action.faceIndex === undefined)
        return {
          kind: 'edit_usd_prim',
          primPath: modelObject(snapshot, id)?.usdPrimPath ?? objectId,
          color: action.color,
        };
      throw unsupported();
    }
    case 'replace_text': {
      if (action.find === undefined && action.all !== undefined)
        throw new Error('Provide an exact match when setting all.');
      if (allows('replace_compressed_text')) {
        if (action.find === undefined)
          throw new Error('Provide an exact match in the compressed text.');
        return {
          kind: 'replace_compressed_text',
          find: action.find,
          replacement: action.text,
          all: action.all,
        };
      }
      return action.find === undefined
        ? { kind: 'replace_text', text: action.text }
        : {
            kind: 'replace_text_match',
            find: action.find,
            replacement: action.text,
            all: action.all,
          };
    }
    case 'trim': {
      const { start, end, channelIds } = action;
      if (typeof start === 'string' && typeof end === 'string' && allows('trim_recording'))
        return {
          kind: 'trim_recording',
          startNs: start,
          endNs: end,
          channelIds,
        };
      if (
        typeof start === 'number' &&
        typeof end === 'number' &&
        channelIds === undefined &&
        (allows('trim_media') || allows('trim_aiff'))
      )
        return {
          kind: allows('trim_aiff') ? 'trim_aiff' : 'trim_media',
          start,
          end,
        };
      throw unsupported();
    }
    case 'replace_entry':
      if (allows('edit_zip_member'))
        return {
          ...action,
          kind: 'edit_zip_member',
          operation: 'replace',
        };
      throw unsupported();
  }
}

function axisDegrees(rotation: {
  axis: 'x' | 'y' | 'z';
  degrees: number;
}): [number, number, number] {
  const degrees: [number, number, number] = [0, 0, 0];
  degrees[{ x: 0, y: 1, z: 2 }[rotation.axis]] = rotation.degrees;
  return degrees;
}

function sceneActions(
  snapshot: ViewSnapshot,
  action: Extract<FastEditAction, { kind: 'transform' | 'rename' }>,
) {
  const id = selectedTarget(snapshot, action.target);
  const node = targetIndex(modelObject(snapshot, id)?.node ?? id);
  const edits: GltfSceneEdit[] = [];
  if (action.kind === 'rename') {
    edits.push({ kind: 'rename', node, name: action.name });
  } else {
    const { translation, rotation, scale } = action;
    if (scale !== undefined) edits.push({ kind: 'scale', node, factor: [scale, scale, scale] });
    if (rotation) edits.push({ kind: 'rotate', node, degrees: axisDegrees(rotation) });
    if (translation) edits.push({ kind: 'translate', node, offset: translation });
    if (!edits.length) throw new Error('Provide a translation, rotation, or scale.');
  }
  return gltfSceneEdits.parse(edits);
}

async function prepareGltfEdit(artifact: Artifact, edits: GltfSceneEdit[], signal: AbortSignal) {
  const format = gltfFormat(artifact);
  if (!format) throw new Error('Open a GLB or glTF scene.');
  const [{ editGltfScene }, { readBytes }] = await Promise.all([
    import('./viewers/gltf-scene-edits'),
    import('./backend'),
  ]);
  const source = await readBytes(artifact, hostPreviewLimit, false, signal);
  return editGltfScene(source, format, edits);
}

export async function prepareFastFileEdit(
  artifact: Artifact,
  original: Artifact,
  snapshot: ViewSnapshot,
  action: FastEditAction,
  signal: AbortSignal,
) {
  if (!fastEditActions(artifact, snapshot.context).includes(action.kind)) throw unsupported();
  const format = gltfFormat(artifact);
  if (format) {
    if (action.kind === 'transform' || action.kind === 'rename')
      return prepareGltfEdit(artifact, sceneActions(snapshot, action), signal);
    if (action.kind === 'set_color') {
      if (action.faceIndex !== undefined) throw unsupported();
      const part = modelObject(snapshot, selectedTarget(snapshot, action.target));
      if (part?.node === undefined || part.primitive === undefined || !part.color)
        throw new Error('Choose a recolorable model part.');
      const [{ repaintGlb, repaintGltf }, { readBytes }] = await Promise.all([
        import('./viewers/glb-edits'),
        import('./backend'),
      ]);
      const source = await readBytes(artifact, hostPreviewLimit, false, signal);
      return (format === 'gltf' ? repaintGltf : repaintGlb)(source, [
        {
          node: part.node,
          primitive: part.primitive,
          color: action.color.toLowerCase(),
        },
      ]);
    }
  }
  return prepareFileEdit(
    artifact,
    fileEditAction.parse(fileAction(artifact, snapshot, action)),
    signal,
    undefined,
    original,
  );
}
