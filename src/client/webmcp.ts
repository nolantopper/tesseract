import { byteEdits, spliceFileBytes } from './byte-edits';
import { z } from 'zod';
import type { Artifact } from '../shared/types';
import { previewViewAction, type ViewAction, type ViewSnapshot } from '../shared/view';
import {
  claudeHost,
  claudeHostEvent,
  canDownloadArtifact,
  canSaveFile,
  downloadArtifact,
  encodeBytes,
  openPath,
  patchHostFile,
  pollPanelCall,
  readBytes,
  readRange,
} from './backend';
import { fileEditActions, usdPath } from './file-edit-actions';
import { fastEditAction, fastEditActions, prepareFastFileEdit } from './fast-file-edit';
import type { DraftControls } from './file-draft';
import type { StlTask } from './viewers/geometry.worker';
import { stlEditLimit, type StlPoint } from './viewers/stl-mesh';

export type LivePanel = {
  artifact: Artifact;
  edits: DraftControls;
  openXmlSource: (artifact: Artifact) => void;
  showingXmlSource: boolean;
  read: () => ViewSnapshot;
  capture: () => string | undefined;
  change: (action: ViewAction, signal?: AbortSignal) => Promise<unknown>;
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
const saveToOriginal = z
  .literal(true)
  .optional()
  .describe(
    'Set true when the user asks to edit or save the original. Requests write access for this file and revision if needed.',
  );
const stagedFileIdentity = fileIdentity.extend({
  saveToOriginal,
  previewOnly: z
    .boolean()
    .optional()
    .describe(
      'Keep the edit as a draft for review. Writable files autosave after the edited preview loads unless this is true.',
    ),
});
const stageBytesInput = stagedFileIdentity.extend({ edits: byteEdits });
const stageFastEditInput = stagedFileIdentity.extend({ action: fastEditAction });
const offset = z.number().int().nonnegative();
const encodedBytes = z.base64().max(24_000);
const stageReplacementInput = stagedFileIdentity.extend({
  replacement: z.union([
    z.strictObject({ path: z.string().min(1).max(4096) }),
    z.strictObject({ base64: encodedBytes }),
  ]),
});
const stlPoint = z.tuple([z.number(), z.number(), z.number()]);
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
const finishEditInput = fileIdentity.extend({
  saveToOriginal,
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
      stepMeshExport:
        artifact.format.id === 'step' && artifact.size <= 8 * 1024 * 1024 && canDownloadArtifact(),
      byteEdits: canStage && artifact.size <= 64 * 1024 * 1024,
      replace: canStage,
      canSave: draft?.canSave ?? canSaveFile(artifact),
      canCopy: draft?.canCopy ?? canDownloadArtifact(),
      draft: draft?.status,
      ...(draft?.autoSave && { autoSave: true }),
      ...(draft?.needsOriginal && { needsOriginal: true }),
      ...(draft?.saveError && { saveError: draft.saveError }),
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

async function runSolidMeshTask(
  artifact: Artifact,
  request: Extract<StlTask, { kind: 'stl-inspect' | 'stl-split' }>,
  signal?: AbortSignal,
) {
  const meshFormat = checkSolidMeshArtifact(artifact) === 'obj' ? 'obj' : undefined;
  const { runGeometryTask } = await import('./viewers/geometry-worker');
  const source = await readBytes(artifact, stlEditLimit, false, signal);
  return runGeometryTask(source, { ...request, meshFormat }, signal);
}

export function registerWebMcp(getPanel: () => LivePanel | undefined) {
  const { modelContext } = document as Document & {
    modelContext?: {
      registerTool: (tool: SiteTool, options: { signal: AbortSignal }) => void | Promise<void>;
    };
  };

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
        'Read the file, selection, and viewer state in this open Tesseract tab. Check editing.canSave, editing.draft, and editing.saveError after staging an edit. If editing.needsOriginal is true, ask the user to select the original in the macOS dialog. Optionally capture the current model or camera frame.',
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
        'Show the current URDF or MuJoCo file as XML in its Tesseract tab. Use when the user asks to view or manually edit the XML source. Read the current artifact ID and revision from tesseract_read_view.',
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
        'Change this open Tesseract preview. Use fit_model, zoom_model, orbit_model, pan_model, or set_model_view for the 3D camera. Use focus_model_part or isolate_model_part with an objectId from context.objects, and show_model_parts to end isolation. Use set_model_navigation to set scroll-to-zoom speed or choose auto, pivot only, or orbit only for drag rotation. Read context.navigation for the current settings. Use set_model_axes with placement top-left, top-right, bottom-left, bottom-right, origin, or off (corner also means top-right). Point at a part or face with highlight_part and dismiss with clear_highlight. Use image_view for zoom, pan, page, or frame. Use text_view to find text, jump to a line, or wrap. Use table_view to page, sort, filter, or select rows and columns. Use array_view to choose a dataset or decoded value range. Use map_view to zoom, pan, fit, or focus a feature. Use ml_view to choose a graph, section, filter, page, or item. Use container_view to filter entries, or open or navigate entries in the live tab. Use binary_view to display up to 512 bytes at an offset. Use playback to play, pause, seek, set or clear a range, or loop audio, video, and recordings. Use volume for audio or video, and step for supported video frames or decoded ROS messages. For all recording topics use mcap_view with layout.allTopics set to true. These changes apply to the preview.',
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
            args.data,
          ),
        );
      },
    },
    {
      name: 'tesseract_stage_fast_edit',
      description:
        'Apply a shared fast edit to the open file. Read its artifact ID, revision, selection, and editing.fastActions with tesseract_read_view. Supported actions are transform, rename, set_color, replace_text, set_value, trim, and replace_entry. The format determines the available operations and uses its native writer. Writable edits autosave after preview; set previewOnly to review first. Use tesseract_stage_file_replacement for other edits.',
      inputSchema: z.toJSONSchema(stageFastEditInput),
      annotations: { readOnlyHint: false, consequentialHint: true },
      execute(input, options) {
        const args = stageFastEditInput.safeParse(input);
        if (!args.success)
          return {
            error:
              'Invalid shared fast edit. Check its fields or stage a same-format file replacement.',
          };
        return withFile(args.data, (panel) => {
          const { artifact, edits } = panel;
          const snapshot = panel.read();
          return edits.stage(
            artifact,
            (file, signal, original) =>
              prepareFastFileEdit(file, original, snapshot, args.data.action, signal),
            options?.signal,
            args.data,
          );
        });
      },
    },
    {
      name: 'tesseract_list_usd_materials',
      description: 'List existing material prim paths from the open USD scene or USDZ package.',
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
        'Inspect one USD Mesh prim and return its topology and bounds in prim-local coordinates. Get the prim path and file identity from tesseract_read_view.',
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
        'Split a closed STL or plain triangle OBJ with a plane and export both capped halves in a ZIP. The halves keep the source format.',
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
        'Edit the open file in the original tab. Set saveToOriginal=true when the user asks for an edit. This requests write access for the open file only. Use a same-format working copy in a configured workspace folder or pass small base64 bytes. Writable edits autosave when the preview loads. If needsOriginal is true, ask the user to select the original in the macOS dialog. Set previewOnly to review first, and report any writeError or saveError.',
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
            args.data,
          ),
        );
      },
    },
    {
      name: 'tesseract_finish_file_edit',
      description:
        'Finish a reviewed edit. Set saveToOriginal=true when the user requests a save or wants to retry selecting a dropped file’s original. Choose copy or discard explicitly. Read the draft status, artifact ID, and revision with tesseract_read_view.',
      inputSchema: z.toJSONSchema(finishEditInput),
      annotations: { readOnlyHint: false, consequentialHint: true },
      execute(input, options) {
        const args = finishEditInput.safeParse(input);
        if (!args.success) return { error: 'Invalid edit decision.' };
        return withFile(args.data, ({ artifact, edits }) =>
          edits.finish(
            artifact,
            args.data.decision ?? 'save',
            options?.signal,
            args.data.saveToOriginal,
          ),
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
  // The viewer learns that Claude is its host from the server's first answer, so serving starts
  // then. The in-place patch needs a Codex file tab, so Claude is not offered it.
  let stopServing = () => {};
  const serve = () => {
    stopServing = servePanelTools(
      tools.filter(({ name }) => name !== 'tesseract_patch_file'),
      getPanel,
    );
  };
  if (claudeHost) serve();
  else window.addEventListener(claudeHostEvent, serve, { once: true });
  if (typeof modelContext?.registerTool === 'function')
    for (const tool of tools) {
      void Promise.resolve()
        .then(() => {
          if (!registration.signal.aborted)
            return modelContext.registerTool(tool, { signal: registration.signal });
        })
        .catch((error) => {
          if (!registration.signal.aborted)
            console.warn('Could not register Tesseract tool.', error);
        });
    }
  return () => {
    registration.abort();
    window.removeEventListener(claudeHostEvent, serve);
    stopServing();
  };
}

// Claude cannot see page-registered tools, so it reaches the same tools through the server, which
// hands this panel one call at a time.
function servePanelTools(tools: SiteTool[], getPanel: () => LivePanel | undefined) {
  const panelId = crypto.randomUUID();
  const stopped = new AbortController();
  let busy = false;
  let done: { id: string; value: unknown } | undefined;
  const run = async (name: string, input: unknown) => {
    if (name === 'tesseract_list_tools') {
      // The schemas are most of the listing, so one is sent only when its tool is named.
      const wanted = (input as { name?: unknown } | null)?.name;
      const listed = wanted === undefined ? tools : tools.filter((tool) => tool.name === wanted);
      if (!listed.length) return { error: 'Unknown panel tool. Call tesseract_list_tools.' };
      return {
        tools: listed.map(({ name, description, inputSchema, annotations }) => ({
          name,
          description,
          readOnly: annotations.readOnlyHint,
          ...(wanted !== undefined && { inputSchema }),
        })),
      };
    }
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) return { error: 'Unknown panel tool. Call tesseract_list_tools.' };
    try {
      const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(50_000)]);
      return (await tool.execute(input, { signal })) ?? null;
    } catch (error) {
      return { error: error instanceof Error ? error.message : 'The panel tool failed.' };
    }
  };
  const poll = async () => {
    if (busy) return;
    busy = true;
    try {
      for (;;) {
        const call = await pollPanelCall(panelId, getPanel()?.artifact.id, done, stopped.signal);
        done = undefined;
        if (!call || stopped.signal.aborted) break;
        done = { id: call.id, value: await run(call.name, call.arguments) };
      }
    } catch {
      // The host is not connected yet or the server restarted. The next tick retries.
    } finally {
      busy = false;
    }
  };
  // shortcut: a one-second poll per open panel, switch to a held request if idle panels get costly.
  const timer = window.setInterval(() => void poll(), 1000);
  void poll();
  return () => {
    stopped.abort();
    window.clearInterval(timer);
  };
}
