import { byteEdits, spliceFileBytes } from './byte-edits';
import { z } from 'zod';
import type { Artifact } from '../shared/types';
import {
  modelEditAction,
  previewViewAction,
  type ViewAction,
  type ViewSnapshot,
} from '../shared/view';
import { gltfSceneEdits } from '../shared/gltf-edits';
import {
  canDownloadArtifact,
  canSaveHostFile,
  confirmHostFileWriteAccess,
  downloadArtifact,
  encodeBytes,
  openPath,
  patchHostFile,
  readBytes,
  readRange,
} from './backend';
import { fileEditAction, fileEditActions, prepareFileEdit, usdPath } from './file-edit-actions';
import {
  fastEditAction,
  fastEditActions,
  prepareFastFileEdit,
  prepareGltfEdit,
} from './fast-file-edit';
import type { DraftControls } from './file-draft';
import type { StlTask } from './viewers/geometry.worker';
import { stlEditLimit, stlTriangleLimit, type StlPoint } from './viewers/stl-mesh';

export type LivePanel = {
  artifact: Artifact;
  edits: DraftControls;
  openXmlSource: (artifact: Artifact) => void;
  showingXmlSource: boolean;
  read: () => ViewSnapshot;
  capture: () => string | undefined;
  change: (action: ViewAction, signal?: AbortSignal, save?: true) => Promise<unknown>;
};

type SiteTool = {
  name: string;
  description: string;
  inputSchema: object;
  annotations: { readOnlyHint: boolean; consequentialHint?: boolean };
  execute: (input: unknown, options?: { signal?: AbortSignal }) => unknown;
};

const readInput = z.object({ includeImage: z.boolean().optional() }).strict();
const changeInput = z.object({ action: previewViewAction }).strict();
const fileIdentity = z
  .object({
    artifactId: z.string().min(1).max(200),
    revision: z.string().min(1).max(200),
  })
  .strict();
const stagedFileIdentity = fileIdentity.extend({
  previewOnly: z
    .boolean()
    .optional()
    .describe(
      'Keep the edit as a draft for review. Writable files autosave after the edited preview loads unless this is true.',
    ),
});
const modelEditInput = fileIdentity.extend({ action: modelEditAction });
const stageBytesInput = stagedFileIdentity.extend({ edits: byteEdits });
const stageEditInput = stagedFileIdentity.extend({ action: fileEditAction });
const stageFastEditInput = stagedFileIdentity.extend({ action: fastEditAction });
const stageSceneInput = stagedFileIdentity.extend({ edits: gltfSceneEdits });
const offset = z.number().int().nonnegative();
const encodedBytes = z.base64().max(24_000);
const stageReplacementInput = stagedFileIdentity.extend({
  replacement: z.union([
    z.strictObject({ path: z.string().min(1).max(4096) }),
    z.strictObject({ base64: encodedBytes }),
  ]),
});
const drillInput = stagedFileIdentity.extend({
  node: offset,
  primitive: offset,
  center: z.tuple([z.number(), z.number(), z.number()]),
  axis: z.enum(['x', 'y', 'z']),
  radius: z.number().positive(),
  depth: z.number().positive(),
});
const stlPoint = z.tuple([z.number(), z.number(), z.number()]);
const stlSize = z.number().positive();
const stlDrillInput = stagedFileIdentity.extend({
  diameter: stlSize.describe('Diameter in model units.'),
  depth: stlSize.describe('Depth inward from the entry point, in model units.'),
  placement: z
    .strictObject({ entry: stlPoint, direction: stlPoint })
    .describe(
      'Entry point on the surface and inward direction, in model coordinates. Omit to use the selected face.',
    )
    .optional(),
});
const stepExportInput = fileIdentity.extend({
  objectId: z
    .string()
    .regex(/^object-\d+$/)
    .optional()
    .describe('Selected STEP part ID. Omit to export the entire model.'),
  toleranceMm: z
    .number()
    .min(0.001)
    .max(100)
    .optional()
    .describe(
      'Absolute linear tessellation deflection in millimeters. Omit for the viewer default.',
    ),
});
const usdSolidInput = fileIdentity.extend({ primPath: usdPath });
const stlPlane = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('coordinates'), point: stlPoint, normal: stlPoint }),
  z.strictObject({
    kind: z.literal('selected_face'),
    offset: z.number().describe('Signed distance along the outward face normal, in model units.'),
  }),
]);
const stlSplitInput = fileIdentity.extend({ plane: stlPlane });
const stlEditInput = stagedFileIdentity.extend({
  action: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('trim'),
      plane: stlPlane,
      keep: z
        .enum(['positive', 'negative'])
        .describe('Which side to keep relative to the plane normal.'),
    }),
    z.strictObject({
      kind: z.literal('primitive'),
      operation: z.enum(['add', 'subtract']),
      center: stlPoint,
      shape: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('box'), size: z.tuple([stlSize, stlSize, stlSize]) }),
        z.strictObject({ kind: z.literal('sphere'), diameter: stlSize }),
      ]),
    }),
    z.strictObject({
      kind: z.literal('repair'),
      orientFaces: z.boolean().optional(),
      removeInvalidTriangles: z.boolean().optional(),
      maxHolePerimeter: stlSize.optional(),
      maxFragmentTriangles: z.number().int().positive().max(stlTriangleLimit).optional(),
    }),
    z.strictObject({
      kind: z.literal('pattern'),
      diameter: stlSize,
      depth: stlSize,
      columns: z.number().int().min(1).max(8),
      rows: z.number().int().min(1).max(8),
      pitchX: stlSize,
      pitchY: stlSize,
      xDirection: stlPoint.optional(),
    }),
    z.strictObject({
      kind: z.literal('boolean'),
      path: z
        .string()
        .min(1)
        .max(4096)
        .describe(
          'Path to the second STL or plain triangle OBJ within a configured workspace folder.',
        ),
      operation: z.enum(['add', 'subtract', 'intersect']),
      offset: stlPoint
        .optional()
        .describe('Translation applied to the second mesh, in model units.'),
      clearance: z
        .number()
        .nonnegative()
        .optional()
        .describe('Approximate outward offset of the subtracting mesh, in model units.'),
    }),
    z.strictObject({
      kind: z.literal('simplify'),
      targetTriangles: z.number().int().min(4).max(stlTriangleLimit),
      maxDeviation: stlSize.describe('Maximum allowed surface deviation, in model units.'),
    }),
    z.strictObject({
      kind: z.literal('hollow'),
      wallThickness: stlSize,
      resolution: stlSize.optional().describe('Signed-distance grid edge length, in model units.'),
      drains: z
        .array(
          z.strictObject({
            entry: stlPoint.describe('Point on the original outside surface.'),
            direction: stlPoint.describe('Inward drill direction.'),
            diameter: stlSize,
            depth: stlSize,
          }),
        )
        .max(8)
        .optional(),
    }),
  ]),
});
const finishEditInput = fileIdentity.extend({
  decision: z
    .enum(['save', 'copy', 'discard'])
    .optional()
    .describe(
      'Defaults to saving the reviewed edit to the original writable file. Choose copy explicitly to export.',
    ),
});
const readBytesInput = fileIdentity
  .partial()
  .extend({
    offset,
    length: z.number().int().min(1).max(16_384),
  })
  .strict();
const patchInput = fileIdentity.extend({
  offset,
  expectedBase64: encodedBytes,
  replacementBase64: encodedBytes,
});
const decodeBytes = (value: string) => Uint8Array.from(atob(value), (byte) => byte.charCodeAt(0));

function readPanel(panel: LivePanel, includeImage?: boolean) {
  const artifact = panel.artifact;
  const snapshot = panel.read();
  const draft = panel.edits.review(artifact);
  const canStage = !artifact.entries;
  const view = {
    artifactId: artifact.id,
    revision: artifact.revision,
    ...(!artifact.id.startsWith('local-') && { path: artifact.path }),
    ...(panel.showingXmlSource && { view: 'xml' }),
    snapshot,
    editing: {
      fastActions: fastEditActions(artifact, snapshot.context),
      fileActions: canStage ? fileEditActions(artifact, snapshot.context) : [],
      scene: canStage && ['glb', 'gltf'].includes(artifact.format.id),
      drill: canStage && artifact.format.id === 'glb',
      stlGeometry: canStage && artifact.format.id === 'stl' && artifact.size <= stlEditLimit,
      objGeometry: canStage && artifact.format.id === 'obj' && artifact.size <= stlEditLimit,
      stepMeshExport:
        artifact.format.id === 'step' && artifact.size <= 8 * 1024 * 1024 && canDownloadArtifact(),
      byteEdits: canStage && artifact.size <= 64 * 1024 * 1024,
      replace: canStage,
      canSave: draft?.canSave ?? canSaveHostFile(artifact),
      canCopy: draft?.canCopy ?? canDownloadArtifact(),
      draft: draft?.status,
      ...(draft?.autoSave && { autoSave: true }),
      ...(panel.edits.hasTextDraft() && { textDraft: 'unsaved' }),
    },
  };
  if (!includeImage) return view;
  const image = panel.capture();
  return {
    structuredContent: { ...view, hasImage: Boolean(image) },
    content: image ? [{ type: 'image', mimeType: 'image/jpeg', data: image }] : [],
  };
}

function selectedMeshFace(panel: LivePanel) {
  const parts = panel.read().selected?.parts;
  const point = parts?.[0]?.localCoordinates;
  const normal = parts?.[0]?.face?.localNormal;
  if (parts?.length !== 1 || !point || !normal)
    throw new Error('Option-click (Alt-click) one mesh face at the desired point.');
  return { point, normal };
}

function resolveStlPlane(panel: LivePanel, plane: z.infer<typeof stlPlane>) {
  if (plane.kind === 'coordinates') return { point: plane.point, normal: plane.normal };
  const { point, normal } = selectedMeshFace(panel);
  const [x, y, z] = normal;
  const { offset } = plane;
  const entry: StlPoint = [point[0] + x * offset, point[1] + y * offset, point[2] + z * offset];
  return { point: entry, normal };
}

function checkSolidMeshArtifact(artifact: Artifact) {
  const format = artifact.format.id;
  if (format !== 'stl' && format !== 'obj')
    throw new Error('Open an STL or plain triangle OBJ mesh.');
  if (artifact.size > stlEditLimit)
    throw new Error(`${format.toUpperCase()} edit limit is ${stlEditLimit / 1024 / 1024} MiB.`);
  return format;
}

type StlRequest =
  | Exclude<StlTask, { kind: 'stl-boolean' }>
  | (Omit<Extract<StlTask, { kind: 'stl-boolean' }>, 'operand'> & { path: string });

async function runSolidMeshTask(artifact: Artifact, request: StlRequest, signal?: AbortSignal) {
  const meshFormat = checkSolidMeshArtifact(artifact) === 'obj' ? 'obj' : undefined;
  const { runGeometryTask } = await import('./viewers/geometry-worker');
  const source = await readBytes(artifact, stlEditLimit, false, signal);
  if (request.kind !== 'stl-boolean')
    return runGeometryTask(source, { ...request, meshFormat }, signal);
  const other = await openPath(request.path, signal);
  const operandFormat = checkSolidMeshArtifact(other) === 'obj' ? 'obj' : undefined;
  const operand = await readBytes(other, stlEditLimit, false, signal);
  return runGeometryTask(
    source,
    { kind: 'stl-boolean', meshFormat, operand, operandFormat, options: request.options },
    signal,
  );
}

async function stageSolidMesh(
  panel: LivePanel,
  resolve: () => StlRequest,
  signal?: AbortSignal,
  previewOnly?: boolean,
) {
  const { artifact, edits } = panel;
  checkSolidMeshArtifact(artifact);
  const task = resolve();
  let report: object | undefined;
  const staged = await edits.stage(
    artifact,
    async (file, stopped) => {
      const result = await runSolidMeshTask(file, task, stopped);
      if (!result.bytes) throw new Error('Geometry worker returned no mesh data.');
      report = result.report;
      return result.bytes;
    },
    signal,
    previewOnly,
  );
  return report ? Object.assign({}, staged, { report }) : staged;
}

export function registerWebMcp(getPanel: () => LivePanel | undefined) {
  const { modelContext } = document as Document & {
    modelContext?: {
      registerTool: (tool: SiteTool, options: { signal: AbortSignal }) => void | Promise<void>;
    };
  };
  if (typeof modelContext?.registerTool !== 'function') return;

  async function withFile(
    key: z.infer<typeof fileIdentity>,
    run: (panel: LivePanel) => Promise<unknown>,
  ) {
    const panel = getPanel();
    if (panel?.artifact.id !== key.artifactId || panel.artifact.revision !== key.revision)
      return { error: 'The open file changed. Read it again before editing.' };
    try {
      return await run(panel);
    } catch (error) {
      return { error: error instanceof Error ? error.message : 'Couldn’t edit the file.' };
    }
  }

  const registration = new AbortController();
  const tools: SiteTool[] = [
    {
      name: 'tesseract_read_view',
      description:
        'Read the file, selection, and viewer state in this open Tesseract tab. Optionally capture the current model or camera frame.',
      inputSchema: z.toJSONSchema(readInput),
      annotations: { readOnlyHint: true },
      execute(input) {
        const args = readInput.safeParse(input);
        if (!args.success) return { error: 'Invalid view options.' };
        const panel = getPanel();
        return panel
          ? readPanel(panel, args.data.includeImage)
          : { error: 'Open a file in this Tesseract tab.' };
      },
    },
    {
      name: 'tesseract_open_xml_source',
      description:
        'Show the current URDF or MuJoCo file as XML in its Tesseract tab. Use only when the user asks to view or manually edit the XML source. Use tesseract_stage_file_edit when the user asks you to make the edit. Read the current artifact ID and revision from tesseract_read_view.',
      inputSchema: z.toJSONSchema(fileIdentity),
      annotations: { readOnlyHint: false, consequentialHint: false },
      execute(input, options) {
        const args = fileIdentity.safeParse(input);
        if (!args.success) return { error: 'Provide the open file’s ID and revision.' };
        return withFile(args.data, async (panel) => {
          options?.signal?.throwIfAborted();
          panel.openXmlSource(panel.artifact);
          return { view: 'xml' };
        });
      },
    },
    {
      name: 'tesseract_measure_faces',
      description:
        'Measure the shortest straight-line distance between the two selected mesh faces in the current pose. Report the face names, unit and whether the gap runs along one axis or diagonally using worldDelta from first face to second. Curved surfaces use their displayed tessellation.',
      inputSchema: z.toJSONSchema(z.object({}).strict()),
      annotations: { readOnlyHint: true },
      execute(_input, options) {
        const panel = getPanel();
        return panel
          ? panel.change({ kind: 'measure_faces' }, options?.signal)
          : { error: 'Open a model to measure two faces.' };
      },
    },
    {
      name: 'tesseract_change_view',
      description:
        'Change this open Tesseract preview. Use fit_model, zoom_model, orbit_model, pan_model, or set_model_view for the 3D camera. Use focus_model_part or isolate_model_part with an objectId from context.objects, and show_model_parts to end isolation. Use set_model_axes with placement corner, origin, or off. Point at a part or face with highlight_part and dismiss with clear_highlight. Use image_view for zoom, pan, page, or frame. Use text_view to find text, jump to a line, or wrap. Use table_view to page, sort, filter, or select rows and columns. Use array_view to choose a dataset or decoded value range. Use map_view to zoom, pan, fit, or focus a feature. Use ml_view to choose a graph, section, filter, page, or item. Use container_view to filter entries, or open or navigate entries in the live tab. Use binary_view to display up to 512 bytes at an offset. Use playback to play, pause, seek, set or clear a range, or loop audio, video, and recordings. Use volume for audio or video, and step for supported video frames or decoded ROS messages. For all recording topics use mcap_view with layout.allTopics set to true. These changes apply to the preview.',
      inputSchema: z.toJSONSchema(changeInput),
      annotations: { readOnlyHint: false },
      execute(input, options) {
        const args = changeInput.safeParse(input);
        if (!args.success) return { error: 'Invalid view action.' };
        const panel = getPanel();
        if (!panel) return { error: 'Open a file in this Tesseract tab.' };
        const { action } = args.data;
        return action.kind === 'capture'
          ? readPanel(panel, true)
          : panel.change(action, options?.signal);
      },
    },
    {
      name: 'tesseract_edit_model',
      description:
        'Save a part color, STEP surface color, or 90-degree model rotation to the open file. Get its artifact ID, revision, and target from tesseract_read_view. This writes to disk.',
      inputSchema: z.toJSONSchema(modelEditInput),
      annotations: { readOnlyHint: false, consequentialHint: true },
      async execute(input, options) {
        const args = modelEditInput.safeParse(input);
        if (!args.success) return { error: 'Invalid model edit.' };
        const panel = getPanel();
        const { artifactId, revision, action } = args.data;
        if (!panel || panel.artifact.id !== artifactId || panel.artifact.revision !== revision)
          return { error: 'The open file changed. Read it again before saving.' };
        try {
          if (!(await confirmHostFileWriteAccess(panel.artifact, options?.signal)))
            return { error: 'Open the model in a writable native Codex file tab.' };
          if (getPanel()?.artifact !== panel.artifact)
            return { error: 'The open file changed. Read it again before saving.' };
          return await panel.change(action, options?.signal, true);
        } catch (error) {
          return { error: error instanceof Error ? error.message : 'Couldn’t edit the model.' };
        }
      },
    },
    {
      name: 'tesseract_stage_byte_edits',
      description:
        'Stage insertions, deletions, or replacements using ascending offsets relative to the current draft. Supply expected bytes for each changed range. The caller must maintain format headers, offsets, and checksums.',
      inputSchema: z.toJSONSchema(stageBytesInput),
      annotations: { readOnlyHint: false, consequentialHint: true },
      execute(input, options) {
        const args = stageBytesInput.safeParse(input);
        if (!args.success) return { error: 'Invalid byte edits.' };
        return withFile(args.data, ({ artifact, edits }) =>
          edits.stage(
            artifact,
            async (file, signal) => {
              const source = await readBytes(file, 64 * 1024 * 1024, false, signal);
              return spliceFileBytes(source, args.data.edits);
            },
            options?.signal,
            args.data.previewOnly,
          ),
        );
      },
    },
    {
      name: 'tesseract_stage_fast_edit',
      description:
        'Apply a shared fast edit to the open file. Read its artifact ID, revision, selection, and editing.fastActions with tesseract_read_view. Supported actions are transform, rename, set_value, trim, and replace_entry. The format determines the available operations and uses its native writer. Writable edits autosave after preview; set previewOnly to review first. For other edits use an existing format-specific tool or tesseract_stage_file_replacement.',
      inputSchema: z.toJSONSchema(stageFastEditInput),
      annotations: { readOnlyHint: false, consequentialHint: true },
      execute(input, options) {
        const args = stageFastEditInput.safeParse(input);
        if (!args.success) return { error: 'Invalid fast edit. Check its fields and target.' };
        return withFile(args.data, (panel) => {
          const { artifact, edits } = panel;
          const snapshot = panel.read();
          return edits.stage(
            artifact,
            (file, signal, original) =>
              prepareFastFileEdit(file, original, snapshot, args.data.action, signal),
            options?.signal,
            args.data.previewOnly,
          );
        });
      },
    },
    {
      name: 'tesseract_stage_file_edit',
      description:
        'Preview a format-aware edit. Use import_usd_asset in a USDZ scene to add a workspace model file, or duplicate_usd_part to copy a selected part or imported model. Read the file revision, available actions, and selected USD prim path (usdPrimPath) with tesseract_read_view. Writable file edits autosave after the preview loads. Set previewOnly to review first.',
      inputSchema: z.toJSONSchema(stageEditInput),
      annotations: { readOnlyHint: false, consequentialHint: true },
      execute(input, options) {
        const args = stageEditInput.safeParse(input);
        if (!args.success) return { error: 'Invalid file edit.' };
        return withFile(args.data, ({ artifact, edits }) =>
          edits.stage(
            artifact,
            (file, signal, original) =>
              prepareFileEdit(file, args.data.action, signal, undefined, original),
            options?.signal,
            args.data.previewOnly,
          ),
        );
      },
    },
    {
      name: 'tesseract_stage_gltf_edit',
      description:
        'Preview a batch of GLB/glTF scene edits. Read source node and primitive indices from tesseract_read_view. Translation uses parent-space glTF units (metres) and rotation uses local XYZ degrees. A duplicate can be referenced by its alias within the batch.',
      inputSchema: z.toJSONSchema(stageSceneInput),
      annotations: { readOnlyHint: false, consequentialHint: true },
      execute(input, options) {
        const args = stageSceneInput.safeParse(input);
        if (!args.success) return { error: 'Invalid scene edit.' };
        return withFile(args.data, ({ artifact, edits }) => {
          const format = artifact.format.id;
          if (format !== 'glb' && format !== 'gltf') throw new Error('Open a GLB or glTF scene.');
          return edits.stage(
            artifact,
            (file, signal) => prepareGltfEdit(file, args.data.edits, signal),
            options?.signal,
            args.data.previewOnly,
          );
        });
      },
    },
    {
      name: 'tesseract_stage_glb_drill',
      description:
        'Preview a cylindrical cut through an embedded GLB mesh. Read the node, primitive and local coordinates from tesseract_read_view. Center, depth and radius use mesh-local metres. Supports plain closed triangle meshes.',
      inputSchema: z.toJSONSchema(drillInput),
      annotations: { readOnlyHint: false, consequentialHint: true },
      execute(input, options) {
        const args = drillInput.safeParse(input);
        if (!args.success) return { error: 'Invalid drill parameters.' };
        return withFile(args.data, ({ artifact, edits }) => {
          if (artifact.format.id !== 'glb') throw new Error('Open a GLB mesh.');
          const { node, primitive, center, axis, radius, depth } = args.data;
          return edits.stage(
            artifact,
            async (file, signal) => {
              const { drillGlbInWorker } = await import('./viewers/geometry-worker');
              const source = await readBytes(file, undefined, false, signal);
              return drillGlbInWorker(
                source,
                { node, primitive },
                { center, axis, radius, depth },
                signal,
              );
            },
            options?.signal,
            args.data.previewOnly,
          );
        });
      },
    },
    {
      name: 'tesseract_list_usd_materials',
      description:
        'List existing material prim paths from the open USD scene or USDZ package. Use a path with edit_usd_prim to assign a material.',
      inputSchema: z.toJSONSchema(fileIdentity),
      annotations: { readOnlyHint: true },
      execute(input, options) {
        const args = fileIdentity.safeParse(input);
        if (!args.success) return { error: 'Read the open USD file ID and revision first.' };
        return withFile(args.data, async ({ artifact, edits }) => {
          if (!['usd', 'usda', 'usdc', 'usdz'].includes(artifact.format.id))
            throw new Error('Open a USD scene.');
          const signal = AbortSignal.any([
            AbortSignal.timeout(20_000),
            ...(options?.signal ? [options.signal] : []),
          ]);
          const original = edits.review(artifact)?.source ?? artifact;
          const { inspectUsdMaterials } = await import('./viewers/usd-file');
          const source = await readBytes(artifact, 64 * 1024 * 1024, false, signal);
          return inspectUsdMaterials(original, source, signal);
        });
      },
    },
    {
      name: 'tesseract_inspect_usd_mesh',
      description:
        'Inspect one USD Mesh prim for solid editing. Returns topology and bounds in prim-local coordinates for the edit_usd_mesh file action. Get the prim path and file identity from tesseract_read_view.',
      inputSchema: z.toJSONSchema(usdSolidInput),
      annotations: { readOnlyHint: true },
      execute(input, options) {
        const args = usdSolidInput.safeParse(input);
        if (!args.success) return { error: 'Choose a USD Mesh prim.' };
        return withFile(args.data, async ({ artifact, edits }) => {
          if (!fileEditActions(artifact).includes('edit_usd_mesh'))
            throw new Error('Open a text USD, USDA, or USDZ scene within the edit size limit.');
          const timeout = AbortSignal.timeout(20_000);
          const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
          const original = edits.review(artifact)?.source ?? artifact;
          const [{ readUsdSolidFile }, { runGeometryTask }, source] = await Promise.all([
            import('./viewers/usd-file'),
            import('./viewers/geometry-worker'),
            readBytes(artifact, undefined, false, signal),
          ]);
          const { primPath } = args.data;
          const { bytes, bounds } = await readUsdSolidFile(original, source, primPath, signal);
          const { report } = await runGeometryTask(bytes, { kind: 'stl-inspect' }, signal);
          return { primPath, bounds, topology: report };
        });
      },
    },
    {
      name: 'tesseract_stage_stl_drill',
      description:
        'Preview a cylindrical cut in a closed STL or plain triangle OBJ. Supply the entry point and inward direction, or use an Option-clicked (Alt-clicked) face. Read the current file ID, revision, and model bounds with tesseract_read_view.',
      inputSchema: z.toJSONSchema(stlDrillInput),
      annotations: { readOnlyHint: false, consequentialHint: true },
      execute(input, options) {
        const args = stlDrillInput.safeParse(input);
        if (!args.success) return { error: 'Enter a positive diameter and depth.' };
        return withFile(args.data, (panel) =>
          stageSolidMesh(
            panel,
            () => {
              const { diameter, depth, placement } = args.data;
              const { entry, direction } =
                placement ??
                (() => {
                  const {
                    point,
                    normal: [x, y, z],
                  } = selectedMeshFace(panel);
                  return { entry: point, direction: [-x, -y, -z] as StlPoint };
                })();
              return {
                kind: 'stl-edit',
                edit: {
                  kind: 'drill',
                  entry,
                  direction,
                  diameter,
                  depth,
                },
              };
            },
            options?.signal,
            args.data.previewOnly,
          ),
        );
      },
    },
    {
      name: 'tesseract_stage_stl_edit',
      description:
        'Preview an STL or plain triangle OBJ edit. Supports trim, primitives, repair, rectangular hole patterns, Booleans with a second STL or OBJ, simplification, and approximate hollowing with drain holes. Read the file ID, revision, and bounds with tesseract_read_view between edits. Outputs keep the open file format.',
      inputSchema: z.toJSONSchema(stlEditInput),
      annotations: { readOnlyHint: false, consequentialHint: true },
      execute(input, options) {
        const args = stlEditInput.safeParse(input);
        if (!args.success) return { error: 'Invalid solid mesh edit.' };
        const { action } = args.data;
        return withFile(args.data, (panel) =>
          stageSolidMesh(
            panel,
            () => {
              switch (action.kind) {
                case 'primitive':
                  return {
                    kind: 'stl-edit',
                    edit: { kind: action.operation, center: action.center, shape: action.shape },
                  };
                case 'repair': {
                  const { kind: _, ...options } = action;
                  return { kind: 'stl-repair', options };
                }
                case 'pattern': {
                  const { kind: _, ...grid } = action;
                  const { point: entry, normal } = selectedMeshFace(panel);
                  const [x, y, z] = normal;
                  return {
                    kind: 'stl-pattern',
                    pattern: { ...grid, entry, direction: [-x, -y, -z] },
                  };
                }
                case 'boolean': {
                  const { kind: _, path, ...options } = action;
                  return { kind: 'stl-boolean', path, options };
                }
                case 'simplify': {
                  const { kind: _, ...options } = action;
                  return { kind: 'stl-simplify', options };
                }
                case 'hollow': {
                  const { kind: _, drains = [], ...options } = action;
                  return { kind: 'stl-hollow', options: { ...options, drains } };
                }
                case 'trim': {
                  const { point, normal } = resolveStlPlane(panel, action.plane);
                  const [x, y, z] = normal;
                  return {
                    kind: 'stl-edit',
                    edit: {
                      kind: 'trim',
                      point,
                      normal: action.keep === 'positive' ? normal : [-x, -y, -z],
                    },
                  };
                }
              }
            },
            options?.signal,
            args.data.previewOnly,
          ),
        );
      },
    },
    {
      name: 'tesseract_inspect_stl',
      description:
        'Inspect an STL or plain triangle OBJ for open boundaries, nonmanifold edges and vertices, winding defects, and disconnected components.',
      inputSchema: z.toJSONSchema(fileIdentity),
      annotations: { readOnlyHint: true },
      execute(input, options) {
        const args = fileIdentity.safeParse(input);
        if (!args.success) return { error: 'Read the open mesh file ID and revision first.' };
        return withFile(args.data, async ({ artifact }) => {
          const { report } = await runSolidMeshTask(
            artifact,
            { kind: 'stl-inspect' },
            options?.signal,
          );
          return report;
        });
      },
    },
    {
      name: 'tesseract_export_stl_split',
      description:
        'Split a closed STL or plain triangle OBJ with a plane and export both capped halves in a ZIP. The halves keep the source format. Use trim to preview just one half in the current tab.',
      inputSchema: z.toJSONSchema(stlSplitInput),
      annotations: { readOnlyHint: false, consequentialHint: true },
      execute(input, options) {
        const args = stlSplitInput.safeParse(input);
        if (!args.success) return { error: 'Specify a split plane.' };
        return withFile(args.data, async (panel) => {
          const { artifact } = panel;
          checkSolidMeshArtifact(artifact);
          if (!canDownloadArtifact()) throw new Error('This host can’t save a copy.');
          const plane = resolveStlPlane(panel, args.data.plane);
          const { bytes } = await runSolidMeshTask(
            artifact,
            { kind: 'stl-split', plane, name: artifact.name },
            options?.signal,
          );
          if (!bytes) throw new Error('Geometry worker returned no split archive.');
          options?.signal?.throwIfAborted();
          if (getPanel()?.artifact !== artifact)
            throw new Error('The open mesh changed before export.');
          const name = `${artifact.name.replace(/\.(?:stl|obj)$/i, '')}-split.zip`;
          await downloadArtifact(name, 'application/zip', bytes);
          return { status: 'exported', name, size: bytes.byteLength };
        });
      },
    },
    {
      name: 'tesseract_export_step_mesh',
      description:
        'Export a tessellated copy of the entire STEP file or one selected part as binary STL in millimeters for mesh editing. The STEP source is preserved.',
      inputSchema: z.toJSONSchema(stepExportInput),
      annotations: { readOnlyHint: false, consequentialHint: true },
      execute(input, options) {
        const args = stepExportInput.safeParse(input);
        if (!args.success) return { error: 'Choose a STEP file, part, and valid mesh tolerance.' };
        return withFile(args.data, async (panel) => {
          const { artifact } = panel;
          if (artifact.format.id !== 'step' || artifact.size > 8 * 1024 * 1024)
            throw new Error('Open a STEP or STP file up to 8 MiB.');
          if (!canDownloadArtifact()) throw new Error('This host can’t save a copy.');
          const { objectId, toleranceMm } = args.data;
          const mesh = objectId === undefined ? undefined : Number(objectId.slice(7));
          const context = panel.read().context;
          if (
            objectId &&
            (context?.kind !== 'model' || !context.objects.some(({ id }) => id === objectId))
          )
            throw new Error('The selected STEP part is unavailable.');
          const { exportStepFile } = await import('./viewers/step-file');
          const bytes = await exportStepFile(artifact, { mesh, toleranceMm }, options?.signal);
          options?.signal?.throwIfAborted();
          if (getPanel()?.artifact !== artifact)
            throw new Error('The open STEP file changed before export.');
          const name = `${artifact.name.replace(/\.st(?:e)?p$/i, '')}${mesh === undefined ? '' : `-part-${mesh + 1}`}.stl`;
          await downloadArtifact(name, 'model/stl', bytes);
          return {
            status: 'exported',
            name,
            size: bytes.byteLength,
            units: 'mm',
            triangles: (bytes.byteLength - 84) / 50,
          };
        });
      },
    },
    {
      name: 'tesseract_stage_file_replacement',
      description:
        'Edit the open file when no built-in action fits. Use a script, library, or editor to make a same-format working copy, then pass its path in a configured workspace folder or small base64 bytes. Read the open file ID and revision with tesseract_read_view. The original tab previews the result and autosaves when writable. Set previewOnly to review first.',
      inputSchema: z.toJSONSchema(stageReplacementInput),
      annotations: { readOnlyHint: false, consequentialHint: true },
      execute(input, options) {
        const args = stageReplacementInput.safeParse(input);
        if (!args.success) return { error: 'Invalid file replacement.' };
        const replacement = args.data.replacement;
        return withFile(args.data, ({ artifact, edits }) =>
          edits.stage(
            artifact,
            async (_file, signal) => {
              if ('base64' in replacement) return decodeBytes(replacement.base64).buffer;
              const source = await openPath(replacement.path, signal);
              if (source.entries || source.format.id !== artifact.format.id)
                throw new Error('Choose a replacement file in the same format.');
              return readBytes(source, undefined, false, signal);
            },
            options?.signal,
            args.data.previewOnly,
          ),
        );
      },
    },
    {
      name: 'tesseract_finish_file_edit',
      description:
        'Finish a reviewed edit. The default saves to the original writable Codex file. Choose copy or discard explicitly. Read the draft status, artifact ID, and revision with tesseract_read_view.',
      inputSchema: z.toJSONSchema(finishEditInput),
      annotations: { readOnlyHint: false, consequentialHint: true },
      execute(input, options) {
        const args = finishEditInput.safeParse(input);
        if (!args.success) return { error: 'Invalid edit decision.' };
        return withFile(args.data, ({ artifact, edits }) =>
          edits.finish(artifact, args.data.decision ?? 'save', options?.signal),
        );
      },
    },
    {
      name: 'tesseract_read_file_bytes',
      description:
        'Read a byte range of the open file as base64. Use this to make a working copy when the tab has no accessible path. Pass the same artifact ID and revision with each range to read a consistent version.',
      inputSchema: z.toJSONSchema(readBytesInput),
      annotations: { readOnlyHint: true },
      async execute(input, options) {
        const args = readBytesInput.safeParse(input);
        if (!args.success) return { error: 'Invalid file byte range.' };
        const artifact = getPanel()?.artifact;
        if (!artifact) return { error: 'Open a file in this Tesseract tab.' };
        try {
          const { offset, length, artifactId, revision } = args.data;
          if (
            (artifactId !== undefined || revision !== undefined) &&
            (artifact.id !== artifactId || artifact.revision !== revision)
          )
            return { error: 'The open file changed. Read it again before copying.' };
          const bytes = await readRange(artifact, offset, length, options?.signal);
          if (getPanel()?.artifact !== artifact)
            return { error: 'The open file changed. Read it again before copying.' };
          return {
            artifactId: artifact.id,
            revision: artifact.revision,
            offset,
            base64: encodeBytes(new Uint8Array(bytes)),
          };
        } catch (error) {
          return { error: (error as Error).message };
        }
      },
    },
    {
      name: 'tesseract_patch_file',
      description:
        'Save a byte replacement to the current writable Codex file in place. Read its exact bytes and revision first. This writes to disk.',
      inputSchema: z.toJSONSchema(patchInput),
      annotations: { readOnlyHint: false, consequentialHint: true },
      async execute(input, options) {
        const args = patchInput.safeParse(input);
        if (!args.success) return { error: 'Invalid file edit.' };
        const { artifactId, revision, offset, expectedBase64, replacementBase64 } = args.data;
        const panel = getPanel();
        const artifact = panel?.artifact;
        if (artifact?.id !== artifactId || artifact.revision !== revision)
          return { error: 'The open file changed. Read it again before saving.' };
        if (panel?.edits.hasTextDraft())
          return { error: 'Wait for text changes in the viewer to autosave.' };
        try {
          return await patchHostFile(
            artifact,
            offset,
            decodeBytes(expectedBase64),
            decodeBytes(replacementBase64),
            options?.signal,
          );
        } catch (error) {
          return { error: (error as Error).message };
        }
      },
    },
  ];
  for (const tool of tools) {
    void Promise.resolve()
      .then(() => {
        if (!registration.signal.aborted)
          return modelContext.registerTool(tool, { signal: registration.signal });
      })
      .catch((error) => {
        if (!registration.signal.aborted) console.warn('Could not register Tesseract tool.', error);
      });
  }
  return () => registration.abort();
}
