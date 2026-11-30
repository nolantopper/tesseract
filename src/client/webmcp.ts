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
  encodeBytes,
  openPath,
  patchHostFile,
  readBytes,
  readRange,
} from './backend';
import { fileEditAction, fileEditActions, prepareFileEdit } from './file-edit-actions';
import type { DraftControls } from './file-draft';

export type LivePanel = {
  artifact: Artifact;
  edits: DraftControls;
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
const modelEditInput = fileIdentity.extend({ action: modelEditAction });
const stageBytesInput = fileIdentity.extend({ edits: byteEdits });
const stageEditInput = fileIdentity.extend({ action: fileEditAction });
const stageSceneInput = fileIdentity.extend({ edits: gltfSceneEdits });
const offset = z.number().int().nonnegative();
const encodedBytes = z.base64().max(24_000);
const stageReplacementInput = fileIdentity.extend({
  replacement: z.union([
    z.strictObject({ path: z.string().min(1).max(4096) }),
    z.strictObject({ base64: encodedBytes }),
  ]),
});
const drillInput = fileIdentity.extend({
  node: offset,
  primitive: offset,
  center: z.tuple([z.number(), z.number(), z.number()]),
  axis: z.enum(['x', 'y', 'z']),
  radius: z.number().positive(),
  depth: z.number().positive(),
});
const finishEditInput = fileIdentity.extend({
  decision: z
    .enum(['save', 'copy', 'discard'])
    .optional()
    .describe(
      'Defaults to saving the reviewed edit to the original writable file. Choose copy explicitly to export.',
    ),
});
const readBytesInput = z
  .object({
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
  const draft = panel.edits.review(artifact);
  const canStage = !artifact.entries;
  const view = {
    artifactId: artifact.id,
    revision: artifact.revision,
    ...(!artifact.id.startsWith('local-') && { path: artifact.path }),
    snapshot: panel.read(),
    editing: {
      fileActions: canStage ? fileEditActions(artifact) : [],
      scene: canStage && ['glb', 'gltf'].includes(artifact.format.id),
      drill: canStage && artifact.format.id === 'glb',
      byteEdits: canStage && artifact.size <= 64 * 1024 * 1024,
      replace: canStage,
      canSave: draft?.canSave ?? canSaveHostFile(artifact),
      canCopy: draft?.canCopy ?? canDownloadArtifact(),
      draft: draft?.status,
    },
  };
  if (!includeImage) return view;
  const image = panel.capture();
  return {
    structuredContent: { ...view, hasImage: Boolean(image) },
    content: image ? [{ type: 'image', mimeType: 'image/jpeg', data: image }] : [],
  };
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
        'Change this open Tesseract preview. Point at a model part with highlight_part and an objectId from context.objects. Supply face.kind and face.index for a specific face. Use clear_highlight to dismiss it. For all recording topics use mcap_view with layout.allTopics set to true. Changes apply to the preview.',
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
      execute(input, options) {
        const args = modelEditInput.safeParse(input);
        if (!args.success) return { error: 'Invalid model edit.' };
        const panel = getPanel();
        const { artifactId, revision, action } = args.data;
        if (!panel || panel.artifact.id !== artifactId || panel.artifact.revision !== revision)
          return { error: 'The open file changed. Read it again before saving.' };
        if (!canSaveHostFile(panel.artifact))
          return { error: 'Open the model in a writable native Codex file tab.' };
        return panel.change(action, options?.signal, true);
      },
    },
    {
      name: 'tesseract_stage_byte_edits',
      description:
        'Stage insertions, deletions, or replacements using ascending offsets relative to the current draft. Supply expected bytes for each changed range. The caller must maintain format headers, offsets, and checksums.',
      inputSchema: z.toJSONSchema(stageBytesInput),
      annotations: { readOnlyHint: false },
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
          ),
        );
      },
    },
    {
      name: 'tesseract_stage_file_edit',
      description:
        'Preview a format-aware edit. Read the file revision, available actions, and selected USD prim path (usdPrimPath) with tesseract_read_view. Edits remain unsaved until reviewed.',
      inputSchema: z.toJSONSchema(stageEditInput),
      annotations: { readOnlyHint: false },
      execute(input, options) {
        const args = stageEditInput.safeParse(input);
        if (!args.success) return { error: 'Invalid file edit.' };
        return withFile(args.data, ({ artifact, edits }) =>
          edits.stage(
            artifact,
            (file, signal, original) =>
              prepareFileEdit(file, args.data.action, signal, undefined, original),
            options?.signal,
          ),
        );
      },
    },
    {
      name: 'tesseract_stage_gltf_edit',
      description:
        'Preview a batch of GLB/glTF scene edits. Read source node and primitive indices from tesseract_read_view. Translation uses parent-space glTF units (metres) and rotation uses local XYZ degrees. A duplicate can be referenced by its alias within the batch.',
      inputSchema: z.toJSONSchema(stageSceneInput),
      annotations: { readOnlyHint: false },
      execute(input, options) {
        const args = stageSceneInput.safeParse(input);
        if (!args.success) return { error: 'Invalid scene edit.' };
        return withFile(args.data, ({ artifact, edits }) => {
          const format = artifact.format.id;
          if (format !== 'glb' && format !== 'gltf') throw new Error('Open a GLB or glTF scene.');
          return edits.stage(
            artifact,
            async (file, signal) => {
              const { editGltfScene } = await import('./viewers/gltf-scene-edits');
              const source = await readBytes(file, undefined, false, signal);
              return editGltfScene(source, format, args.data.edits);
            },
            options?.signal,
          );
        });
      },
    },
    {
      name: 'tesseract_stage_glb_drill',
      description:
        'Preview a cylindrical cut through an embedded GLB mesh. Read the node, primitive and local coordinates from tesseract_read_view. Center, depth and radius use mesh-local metres. Supports plain closed triangle meshes.',
      inputSchema: z.toJSONSchema(drillInput),
      annotations: { readOnlyHint: false },
      execute(input, options) {
        const args = drillInput.safeParse(input);
        if (!args.success) return { error: 'Invalid drill parameters.' };
        return withFile(args.data, ({ artifact, edits }) => {
          if (artifact.format.id !== 'glb') throw new Error('Open a GLB mesh.');
          const { node, primitive, center, axis, radius, depth } = args.data;
          return edits.stage(
            artifact,
            async (file, signal) => {
              const { drillGlbInWorker } = await import('./viewers/gltf-geometry-worker');
              const source = await readBytes(file, undefined, false, signal);
              return drillGlbInWorker(
                source,
                { node, primitive },
                { center, axis, radius, depth },
                signal,
              );
            },
            options?.signal,
          );
        });
      },
    },
    {
      name: 'tesseract_stage_file_replacement',
      description:
        'Stage an externally edited version in the original file’s tab for review and in-place saving. Supply a same-format file in a configured workspace folder or small base64 bytes.',
      inputSchema: z.toJSONSchema(stageReplacementInput),
      annotations: { readOnlyHint: false },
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
        'Read a byte range of the open file as base64. Returns the artifact ID and revision needed to save edits.',
      inputSchema: z.toJSONSchema(readBytesInput),
      annotations: { readOnlyHint: true },
      async execute(input, options) {
        const args = readBytesInput.safeParse(input);
        if (!args.success) return { error: 'Invalid file byte range.' };
        const artifact = getPanel()?.artifact;
        if (!artifact) return { error: 'Open a file in this Tesseract tab.' };
        try {
          const { offset, length } = args.data;
          const bytes = await readRange(artifact, offset, length, options?.signal);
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
        const artifact = getPanel()?.artifact;
        if (artifact?.id !== artifactId || artifact.revision !== revision)
          return { error: 'The open file changed. Read it again before saving.' };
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
