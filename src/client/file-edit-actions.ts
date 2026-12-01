import { renameRhinoObject, applyRhinoFormatAction } from './rhino-format-actions';
import {
  mediaFormatActions,
  mediaFormats,
  applyMediaFormatAction,
  type MediaFormatAction,
} from './media-format-actions';
import {
  modelFormatActions,
  modelFormats,
  applyModelFormatAction,
  type ModelFormatAction,
} from './model-format-actions';
import {
  dataFormatActions,
  dataFormats,
  applyDataFormatAction,
  type DataFormatAction,
} from './data-format-actions';
import { z } from 'zod';
import type { Artifact } from '../shared/types';
import type { ViewerContext } from '../shared/view';
import type { StructuredEdit, WorkerInput, WorkerOutput } from './viewers/structured';
import { decodeTextSource, encodeTextSource, textLimit } from './text-source';

const MiB = 1024 * 1024;
const maxBytes = 64 * MiB;
const index = z.number().int().nonnegative();
const name = z.string().min(1).max(4096);
const value = z.string().max(65536);
const color = z.string().regex(/^#[\da-f]{6}$/i);
const axis = z.enum(['x', 'y', 'z']);
const degrees = z.number().min(-360_000).max(360_000);
const translation = z.tuple([z.number(), z.number(), z.number()]);
const rotationDegrees = z.tuple([degrees, degrees, degrees]);
const scale = z.number().min(1e-6).max(1e6);
export const usdPath = z
  .string()
  .max(4096)
  .regex(/^(?:\/[A-Za-z_][A-Za-z_0-9]*)+$/);
const usdName = z
  .string()
  .max(200)
  .regex(/^[A-Za-z_][A-Za-z_0-9]*$/);
const dimension = z.number().positive().max(1e9);
const dimensions = z.strictObject({
  size: dimension.optional(),
  radius: dimension.optional(),
  height: dimension.optional(),
  width: dimension.optional(),
  length: dimension.optional(),
});
const usdPlacement = {
  translation: translation.describe('Translation in parent-space USD stage units.').optional(),
  rotationDegrees: rotationDegrees.describe('Rotation in XYZ degrees.').optional(),
  scale: scale.describe('Uniform scale.').optional(),
};

export const fileEditAction = z.discriminatedUnion('kind', [
  ...mediaFormatActions,
  ...modelFormatActions,
  renameRhinoObject,
  ...dataFormatActions,
  z.strictObject({
    kind: z.literal('label_iges_entity'),
    sequence: z.number().int().positive(),
    label: z.string().regex(/^[A-Za-z0-9_ -]{1,8}$/),
  }),
  z.strictObject({
    kind: z.literal('position_brep_location'),
    location: z.number().int().positive(),
    position: translation,
  }),
  z.strictObject({
    kind: z.literal('rename_fbx_model'),
    modelId: z.string().regex(/^-?\d{1,20}$/),
    name: z.string().regex(/^[A-Za-z0-9_ .-]{1,128}$/),
  }),
  z.strictObject({ kind: z.literal('translate_3ds_mesh'), name, offset: translation }),
  z.strictObject({
    kind: z.literal('edit_zip_member'),
    path: name,
    operation: z.enum(['add', 'replace', 'remove']),
    text: z.string().max(1048576).optional(),
    base64: z
      .string()
      .max(1398104)
      .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)
      .optional(),
  }),
  z.strictObject({ kind: z.literal('replace_text'), text: z.string().max(textLimit) }),
  z.strictObject({
    kind: z.literal('replace_text_match'),
    find: z.string().min(1).max(textLimit),
    replacement: z.string().max(textLimit),
    all: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal('rotate_geometry'), axis }),
  z.strictObject({
    kind: z.literal('transform_stl'),
    rotation: z.strictObject({ axis, degrees }).optional(),
    translation: translation.describe('Translation in STL coordinate units.').optional(),
    scale: scale.optional(),
  }),
  z.strictObject({
    kind: z.literal('transform_obj'),
    rotation: z.strictObject({ axis, degrees }).optional(),
    translation: translation.describe('Translation in OBJ coordinate units.').optional(),
    scale: scale.optional(),
  }),
  z.strictObject({
    kind: z.literal('edit_usd_prim'),
    primPath: usdPath,
    translation: translation.describe('Translation in parent-space USD stage units.').optional(),
    rotationDegrees: rotationDegrees
      .describe('Rotation around the parent origin, in XYZ degrees.')
      .optional(),
    scale: z
      .union([scale, z.tuple([scale, scale, scale])])
      .describe('Uniform scale or independent positive XYZ scales around the parent origin.')
      .optional(),
    materialPath: usdPath.describe('Assign an existing USD Material prim.').optional(),
    visible: z.boolean().optional(),
    color: color.describe('Display color for an unbound mesh or geometric primitive.').optional(),
    dimensions: dimensions.describe('Change dimensions of an existing USD primitive.').optional(),
  }),
  z.strictObject({
    kind: z.literal('edit_usd_mesh'),
    primPath: usdPath.describe('Path of a closed, static USD triangle mesh with subdivision off.'),
    edit: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('drill'),
        entry: translation.describe('Surface point in prim-local USD units.'),
        direction: translation.describe('Inward direction in prim-local coordinates.'),
        diameter: dimension,
        depth: dimension,
      }),
      z.strictObject({
        kind: z.literal('trim'),
        point: translation.describe('Point on the cutting plane, in prim-local USD units.'),
        normal: translation.describe(
          'Plane normal in prim-local coordinates. Keep the side it points toward.',
        ),
      }),
      z.strictObject({
        kind: z.enum(['add', 'subtract']),
        center: translation.describe('Prim-local center in USD units.'),
        shape: z.discriminatedUnion('kind', [
          z.strictObject({
            kind: z.literal('box'),
            size: z.tuple([dimension, dimension, dimension]),
          }),
          z.strictObject({ kind: z.literal('sphere'), diameter: dimension }),
        ]),
      }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('set_usdc_numeric'),
    primPath: usdPath,
    property: z.enum(['xformOp:translate', 'size', 'radius', 'height', 'width', 'length']),
    value: z
      .union([dimension, translation])
      .describe(
        'Absolute local position or dimension in USD stage units. Requires an existing, uniquely stored binary value.',
      ),
  }),
  z.strictObject({
    kind: z.literal('add_usd_part'),
    primPath: usdPath.describe('New prim path. The parent group must exist.'),
    shape: z.discriminatedUnion('type', [
      z.strictObject({
        type: z.enum(['Cube', 'Sphere', 'Cylinder', 'Cone', 'Capsule', 'Plane']),
        dimensions: dimensions.optional(),
      }),
      z.strictObject({
        type: z.literal('Mesh'),
        points: z.array(translation).min(3).max(12_000),
        triangles: z
          .array(z.tuple([index, index, index]))
          .min(1)
          .max(12_000)
          .describe('Triangle faces as zero-based indices into points.'),
      }),
    ]),
    color: color.optional(),
    ...usdPlacement,
  }),
  z.strictObject({
    kind: z.literal('duplicate_usd_part'),
    primPath: usdPath.describe(
      'Source mesh, geometric primitive, or group, including a model imported into this USDZ.',
    ),
    name: usdName.describe('Name of the new sibling group.'),
    ...usdPlacement,
  }),
  z.strictObject({
    kind: z.literal('import_usd_asset'),
    path: name.describe(
      'Path to another USDZ or self-contained USD file in a configured workspace folder.',
    ),
    name: usdName.describe('New name for the imported asset group.'),
    parentPath: z
      .union([usdPath, z.literal('/')])
      .describe(
        'Destination group. Omit to place under the scene default group when available. Use / for the stage root.',
      )
      .optional(),
    sourcePrimPath: z
      .string()
      .max(201)
      .regex(/^\/[A-Za-z_][A-Za-z_0-9]*$/)
      .describe('Top-level source prim. Omit to use the default prim or sole model root.')
      .optional(),
    ...usdPlacement,
  }),
  z.strictObject({
    kind: z.literal('remove_usd_part'),
    primPath: usdPath,
    restore: z.boolean().describe('Reactivate a previously removed part.').optional(),
  }),
  z.strictObject({
    kind: z.literal('recolor_step_face'),
    objectId: z.string().regex(/^object-\d+$/),
    faceIndex: index,
    color,
  }),
  z.strictObject({
    kind: z.literal('recolor_step_part'),
    objectId: z.string().regex(/^object-\d+$/),
    color,
  }),
  z.strictObject({
    kind: z.literal('rename_step_product'),
    name,
    productId: index
      .positive()
      .describe('STEP PRODUCT entity number. Omit for a single product.')
      .optional(),
  }),
  z.strictObject({ kind: z.literal('rename_map_feature'), featureId: name, name }),
  z.strictObject({ kind: z.literal('rename_archive_entry'), path: name, name }),
  z.strictObject({
    kind: z.literal('rename_recording_channel'),
    channelId: index.max(65535),
    name,
  }),
  z.strictObject({
    kind: z.literal('rotate_image'),
    page: index.describe('Zero-based TIFF page index. Defaults to the first page.').optional(),
  }),
  z.strictObject({ kind: z.literal('slow_gif') }),
  z.strictObject({ kind: z.literal('set_svg_background'), color }),
  z.strictObject({ kind: z.literal('darken_image') }),
  z.strictObject({ kind: z.literal('invert_image') }),
  z.strictObject({ kind: z.literal('set_intensity_range'), min: z.number(), max: z.number() }),
  z.strictObject({
    kind: z.literal('set_array_value'),
    dataset: name.optional(),
    index: index.describe('Zero-based scalar element index.'),
    value,
  }),
  z.strictObject({
    kind: z.literal('set_table_cell'),
    table: name,
    column: name,
    rowId: name,
    value,
  }),
  z.strictObject({ kind: z.literal('set_model_description'), description: value }),
  z.strictObject({ kind: z.literal('trim_media'), start: z.number(), end: z.number() }),
]);

export type FileEditAction = z.infer<typeof fileEditAction>;
type EditKind = FileEditAction['kind'];
const formats: Record<Exclude<EditKind, 'replace_text' | 'replace_text_match'>, string[]> = {
  ...dataFormats,
  label_iges_entity: ['iges'],
  position_brep_location: ['brep'],
  rename_fbx_model: ['fbx'],
  translate_3ds_mesh: ['3ds'],
  edit_zip_member: ['zip'],
  ...modelFormats,
  rename_rhino_object: ['3dm'],
  ...mediaFormats,
  rotate_geometry: ['stl', 'obj', 'ply', 'pcd'],
  transform_stl: ['stl'],
  transform_obj: ['obj'],
  edit_usd_prim: ['usd', 'usda', 'usdz'],
  edit_usd_mesh: ['usd', 'usda', 'usdz'],
  set_usdc_numeric: ['usdc'],
  add_usd_part: ['usd', 'usda', 'usdz'],
  duplicate_usd_part: ['usd', 'usda', 'usdz'],
  import_usd_asset: ['usdz'],
  remove_usd_part: ['usd', 'usda', 'usdz'],
  recolor_step_face: ['step'],
  recolor_step_part: ['step'],
  rename_step_product: ['step'],
  rename_map_feature: ['geojson', 'kml'],
  rename_archive_entry: ['zip', 'npz', 'tar', 'gz'],
  rename_recording_channel: ['mcap'],
  rotate_image: ['png', 'jpg', 'jpeg', 'webp', 'tiff'],
  slow_gif: ['gif'],
  set_svg_background: ['svg'],
  darken_image: ['psd', 'hdr', 'exr'],
  invert_image: ['dicom'],
  set_intensity_range: ['nifti', 'nrrd'],
  set_array_value: ['npy', 'netcdf', 'hdf5'],
  set_table_cell: ['sqlite'],
  set_model_description: ['onnx', 'tflite', 'safetensors', 'gguf'],
  trim_media: ['mp4', 'm4v', 'mov', 'mkv', 'mka', 'webm', 'weba', 'mp3', 'wav', 'ogg', 'flac'],
};

function inputLimit(kind: EditKind) {
  if (kind === 'replace_text' || kind === 'replace_text_match') return textLimit;
  if (
    ['rotate_geometry', 'transform_stl', 'transform_obj'].includes(kind) ||
    kind.includes('_step_')
  )
    return 8 * MiB;
  if (
    [
      'label_iges_entity',
      'position_brep_location',
      'rename_fbx_model',
      'translate_3ds_mesh',
      'set_dxf_layer_color',
      'rename_ifc_object',
      'set_collada_unit_scale',
      'set_simulation_position',
      'set_simulation_joint_limits',
      'set_usdc_numeric',
    ].includes(kind)
  )
    return 8 * MiB;
  if (kind === 'set_3mf_build_position' || kind === 'set_amf_unit') return 32 * MiB;
  if (
    kind === 'rename_map_feature' ||
    kind === 'set_3ds_master_scale' ||
    kind === 'translate_vtk_points'
  )
    return 16 * MiB;
  return maxBytes;
}

export function fileEditActions(artifact: Artifact, context?: ViewerContext | null): EditKind[] {
  const actions: EditKind[] = (Object.keys(formats) as (keyof typeof formats)[]).filter(
    (kind) =>
      artifact.size <= inputLimit(kind) &&
      formats[kind].includes(artifact.format.id) &&
      (kind !== 'edit_zip_member' || /\.(zip|cbz)$/i.test(artifact.name)) &&
      (kind !== 'rename_archive_entry' || /\.(zip|npz|tar|gz|gzip|tgz)$/i.test(artifact.name)) &&
      (kind !== 'set_model_description' ||
        artifact.format.id !== 'tflite' ||
        context?.kind !== 'ml' ||
        context.hasDescriptionField !== false),
  );
  if (
    artifact.size <= textLimit &&
    [
      'text',
      'usda',
      'gltf',
      'geojson',
      'kml',
      'svg',
      'obj',
      'urdf',
      'sdf',
      'mjcf',
      'dae',
      'ifc',
      'brep',
    ].includes(artifact.format.id)
  )
    actions.push('replace_text', 'replace_text_match');
  return actions;
}

function textEdit(
  bytes: ArrayBuffer,
  action: Extract<FileEditAction, { kind: 'replace_text' | 'replace_text_match' }>,
) {
  const source = decodeTextSource(bytes);
  const normalize = (text: string) => text.replaceAll('\r\n', '\n');
  const original = source.text;
  let output: string;
  if (action.kind === 'replace_text') output = normalize(action.text);
  else {
    const find = normalize(action.find);
    const replacement = normalize(action.replacement);
    const first = original.indexOf(find);
    if (first < 0) throw new Error('The text to replace was not found.');
    if (!action.all && original.indexOf(find, first + find.length) >= 0)
      throw new Error('Several matches were found. Provide a unique match or set all to true.');
    if (action.all) {
      const parts = original.split(find);
      if (original.length + (parts.length - 1) * (replacement.length - find.length) > textLimit)
        throw new Error('Edited text exceeds 256 KiB.');
      output = parts.join(replacement);
    } else output = original.slice(0, first) + replacement + original.slice(first + find.length);
  }
  return encodeTextSource(output, source);
}

async function runEditWorker(
  url: string,
  signal: AbortSignal,
  configure: (
    worker: Worker,
    complete: (bytes: Uint8Array) => void,
    fail: (error: string) => void,
  ) => void,
) {
  const { embeddedParserWorker } = await import('./backend');
  const worker = await embeddedParserWorker(url, signal);
  let abort: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    return await new Promise<Uint8Array>((resolve, reject) => {
      abort = () => reject(signal.reason);
      const fail = (error: string) => reject(new Error(error));
      signal.addEventListener('abort', abort, { once: true });
      worker.onerror = () => fail('The edit worker stopped.');
      try {
        configure(worker, resolve, fail);
      } catch (error) {
        reject(error);
      }
    });
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    worker.terminate();
  }
}

async function editStructuredBytes(
  format: string,
  source: ArrayBuffer,
  edit: StructuredEdit,
  signal: AbortSignal,
) {
  const { default: structuredWorkerUrl } = await import('./viewers/structured.worker?worker&url');
  return runEditWorker(structuredWorkerUrl, signal, (worker, complete, fail) => {
    const post = (message: WorkerInput, transfer: Transferable[] = []) =>
      worker.postMessage(message, transfer);
    worker.onmessage = ({ data }: MessageEvent<WorkerOutput>) => {
      if (data.kind === 'edit' && data.bytes) complete(data.bytes);
      else if (data.kind === 'edit') fail(data.error ?? 'Couldn’t edit the file.');
      else if (data.kind === 'read') {
        const { start, length, id } = data;
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(length) ||
          start < 0 ||
          length < 0 ||
          start + length > source.byteLength
        ) {
          post({ kind: 'bytes', id, error: 'Invalid edit byte range.' });
          return;
        }
        const bytes = source.slice(start, start + length);
        post({ kind: 'bytes', id, data: bytes }, [bytes]);
      } else fail('Unexpected file edit response.');
    };
    post({ kind: 'edit', format, size: source.byteLength, edit });
  });
}

async function editArray(
  format: string,
  source: ArrayBuffer,
  action: Extract<FileEditAction, { kind: 'set_array_value' }>,
  signal: AbortSignal,
) {
  const { index, value, dataset } = action;
  if (format === 'npy') {
    const { editNpyValue } = await import('../shared/numpy');
    return editNpyValue(source.slice(0), index, value);
  }
  if (!dataset) throw new Error('Choose a dataset or variable by name.');
  if (format === 'netcdf') {
    const { editNetCdfValue } = await import('./viewers/netcdf-edits');
    return editNetCdfValue(source.slice(0), dataset, index, value);
  }
  const { default: dataWorkerUrl } = await import('./viewers/data.worker?worker&url');
  return runEditWorker(dataWorkerUrl, signal, (worker, complete, fail) => {
    worker.onmessage = ({ data }: MessageEvent<{ bytes?: Uint8Array; error?: string }>) => {
      if (data.bytes) complete(data.bytes);
      else fail(data.error ?? 'Couldn’t edit the dataset.');
    };
    // Keep the original draft bytes available to the transaction for undo.
    const data = source.slice(0);
    worker.postMessage({ data, kind: 'hdf5', edit: { name: dataset, index, value } }, [data]);
  });
}

function isDataAction(action: FileEditAction): action is DataFormatAction {
  return Object.hasOwn(dataFormats, action.kind);
}

function isModelAction(action: FileEditAction): action is ModelFormatAction {
  return Object.hasOwn(modelFormats, action.kind);
}

function isMediaAction(action: FileEditAction): action is MediaFormatAction {
  return Object.hasOwn(mediaFormats, action.kind);
}

async function applyFileEdit(
  artifact: Artifact,
  source: ArrayBuffer,
  action: FileEditAction,
  signal: AbortSignal,
  original: Artifact,
) {
  const format = artifact.format.id;
  if (isDataAction(action)) return applyDataFormatAction(format, source, action, signal);
  if (isModelAction(action)) return applyModelFormatAction(format, source, action);
  if (isMediaAction(action)) return applyMediaFormatAction(format, source, action, signal);
  switch (action.kind) {
    case 'rename_rhino_object':
      return applyRhinoFormatAction(source, action, signal);
    case 'label_iges_entity':
      return (await import('./viewers/legacy-cad-edits')).labelIgesEntity(
        source,
        action.sequence,
        action.label,
      );
    case 'position_brep_location':
      return (await import('./viewers/legacy-cad-edits')).positionBrepLocation(
        source,
        action.location,
        action.position,
      );
    case 'rename_fbx_model':
      return (await import('./viewers/legacy-cad-edits')).renameAsciiFbxModel(
        source,
        action.modelId,
        action.name,
      );
    case 'translate_3ds_mesh':
      return (await import('./viewers/legacy-cad-edits')).translate3dsMesh(
        source,
        action.name,
        action.offset,
      );
    case 'edit_zip_member': {
      const { editZipMember } = await import('../shared/zip-member-edit');
      if (action.text !== undefined && action.base64 !== undefined)
        throw new Error('Provide either text or base64 contents.');
      if (
        action.operation === 'remove' &&
        (action.text !== undefined || action.base64 !== undefined)
      )
        throw new Error('Remove takes only a member path.');
      return editZipMember(
        source,
        action.path,
        action.operation,
        action.base64 !== undefined
          ? Uint8Array.from(atob(action.base64), (c) => c.charCodeAt(0))
          : action.text === undefined
            ? undefined
            : new TextEncoder().encode(action.text),
      );
    }
    case 'replace_text':
    case 'replace_text_match':
      return textEdit(source, action);
    case 'rotate_geometry': {
      const { isRotatableMesh, rotateMeshSource } = await import('./viewers/mesh-edits');
      if (!isRotatableMesh(format)) throw new Error('This geometry cannot be rotated.');
      return rotateMeshSource(source, format, action.axis);
    }
    case 'transform_stl': {
      const { transformStlSource } = await import('./viewers/mesh-edits');
      return transformStlSource(source, action);
    }
    case 'transform_obj': {
      const { transformObjSource } = await import('./viewers/mesh-edits');
      return transformObjSource(source, action);
    }
    case 'edit_usd_prim': {
      const { editUsdFile } = await import('./viewers/usd-file');
      const { kind: _, ...edit } = action;
      return editUsdFile(original, source, edit, signal);
    }
    case 'edit_usd_mesh': {
      const { editUsdSolidFile } = await import('./viewers/usd-file');
      return editUsdSolidFile(original, source, action.primPath, action.edit, signal);
    }
    case 'import_usd_asset': {
      const { openPath, readBytes } = await import('./backend');
      const { editUsdFile } = await import('./viewers/usd-file');
      const { path, ...edit } = action;
      const asset = await openPath(path, signal);
      if (asset.entries || !['usdz', 'usd', 'usda', 'usdc'].includes(asset.format.id))
        throw new Error('Choose a USDZ or standalone USD model file.');
      if (source.byteLength + asset.size > maxBytes)
        throw new Error('The combined USDZ would exceed 64 MiB.');
      const bytes = await readBytes(asset, maxBytes - source.byteLength, false, signal);
      return editUsdFile(
        original,
        source,
        { ...edit, source: { name: asset.name, bytes } },
        signal,
      );
    }
    case 'add_usd_part':
    case 'duplicate_usd_part':
    case 'set_usdc_numeric':
    case 'remove_usd_part': {
      const { editUsdFile } = await import('./viewers/usd-file');
      return editUsdFile(original, source, action, signal);
    }
    case 'rename_step_product': {
      const { editStepFile } = await import('./viewers/step-file');
      return editStepFile(artifact, { ...action, kind: 'renameProduct' }, signal, source);
    }
    case 'recolor_step_part': {
      const { editStepFile } = await import('./viewers/step-file');
      const mesh = Number(action.objectId.slice(7));
      if (!Number.isSafeInteger(mesh)) throw new Error('The selected STEP part is unavailable.');
      return editStepFile(
        artifact,
        { kind: 'paintPart', mesh, color: action.color },
        signal,
        source,
      );
    }
    case 'recolor_step_face': {
      const { editStepFile } = await import('./viewers/step-file');
      const mesh = Number(action.objectId.slice(7));
      if (!Number.isSafeInteger(mesh)) throw new Error('The selected STEP face is unavailable.');
      return editStepFile(
        artifact,
        { mesh, face: action.faceIndex, color: action.color },
        signal,
        source,
      );
    }
    case 'rename_map_feature': {
      const { renameMapFeature } = await import('./viewers/map-preview');
      return renameMapFeature(source, format, action.featureId, action.name);
    }
    case 'rename_archive_entry': {
      const { renameGzipEntry, renameTarEntry, renameZipEntry } =
        await import('../shared/archive-edits');
      if (format === 'tar') return renameTarEntry(source, action.path, action.name);
      if (format === 'gz') return renameGzipEntry(source, action.name);
      return renameZipEntry(source, action.path, action.name, format === 'npz');
    }
    case 'rename_recording_channel': {
      const { renameMcapTopic } = await import('../shared/mcap-edits');
      return renameMcapTopic(
        {
          size: async () => BigInt(source.byteLength),
          read: async (offset, size) => {
            signal.throwIfAborted();
            return new Uint8Array(source, Number(offset), Number(size));
          },
        },
        action.channelId,
        action.name,
      );
    }
    case 'rotate_image': {
      if (format === 'tiff') {
        const { rotateTiff } = await import('./viewers/image-orientation');
        return rotateTiff(new Uint8Array(source), action.page ?? 0, 1);
      }
      const { rotateImage, rotateWebp } = await import('./viewers/image-edits');
      return format === 'webp' ? rotateWebp(source) : rotateImage(source, format);
    }
    case 'slow_gif': {
      const { slowGif } = await import('./viewers/image-edits');
      return slowGif(source);
    }
    case 'set_svg_background': {
      const { svgBackground } = await import('./viewers/image-edits');
      return svgBackground(source, action.color);
    }
    case 'darken_image': {
      if (format === 'psd') {
        const { darkenPsd } = await import('./viewers/psd-edits');
        return darkenPsd(source);
      }
      const { darkenImage } = await import('./viewers/exposure-edit');
      return darkenImage(source, format === 'exr');
    }
    case 'invert_image': {
      const { invertDicom } = await import('./viewers/volume-data');
      return invertDicom(source);
    }
    case 'set_intensity_range': {
      const { saveVolumeWindow } = await import('./viewers/volume-data');
      return saveVolumeWindow(source, format, [action.min, action.max]);
    }
    case 'set_array_value':
      return editArray(format, source, action, signal);
    case 'set_table_cell': {
      const { table, column, rowId, value } = action;
      return editStructuredBytes(
        format,
        source,
        { table: { table, column, rowId, value } },
        signal,
      );
    }
    case 'set_model_description':
      return editStructuredBytes(format, source, { description: action.description }, signal);
    case 'trim_media': {
      const { canTrimMedia, trimMedia } = await import('./viewers/media-edits');
      if (!canTrimMedia(format)) throw new Error('This media format cannot be trimmed.');
      return trimMedia(source, format, action.start, action.end, signal);
    }
  }
}

export async function prepareFileEdit(
  artifact: Artifact,
  action: FileEditAction,
  externalSignal?: AbortSignal,
  source?: ArrayBuffer,
  original = artifact,
): Promise<ArrayBuffer> {
  const timeout = AbortSignal.timeout(20_000);
  const signal = externalSignal ? AbortSignal.any([externalSignal, timeout]) : timeout;
  signal.throwIfAborted();
  if (!fileEditActions(artifact).includes(action.kind))
    throw new Error('This edit is unavailable for the open file or exceeds its size limit.');
  const limit = inputLimit(action.kind);
  const bytes =
    source ?? (await (await import('./backend')).readBytes(artifact, limit, false, signal));
  if (bytes.byteLength > limit) throw new Error('The draft exceeds the edit size limit.');
  const output = await applyFileEdit(artifact, bytes, action, signal, original);
  signal.throwIfAborted();
  if (output.byteLength > maxBytes) throw new Error('The edited file exceeds 64 MiB.');
  if (output instanceof ArrayBuffer) return output;
  if (
    output.buffer instanceof ArrayBuffer &&
    output.byteOffset === 0 &&
    output.byteLength === output.buffer.byteLength
  )
    return output.buffer;
  return Uint8Array.from(output).buffer;
}
