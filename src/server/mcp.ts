import { cadDecoder } from './cad.js';
import { McpServer } from '@modelcontextprotocol/server';
import {
  registerAppTool,
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { z } from 'zod';
import { stlFileInput, artifactFileInput, nativeExtensions } from '../shared/file-entrypoint.js';
import { formats } from '../shared/formats.js';
import { textLimit } from '../shared/text-source.js';
import { WorkspaceUploads } from './workspace-uploads.js';
import { fileReplacementLimit, workspaceChunkSize } from '../shared/workspace-edit.js';
import { idSchema, selectionSchema } from './schemas.js';
import type { ArtifactStore } from './store.js';
import { version } from '../shared/version.js';
import { validateMcapLayout } from '../shared/mcap-layout.js';
import {
  mcapLayout,
  previewViewAction,
  viewIdentity,
  viewImage,
  viewResult,
  viewSnapshot,
  type ViewIdentity,
} from '../shared/view.js';
import { SharedViews } from './views.js';
import { PanelCalls } from './panel-calls.js';
import { convertMedia, mediaInputLimit } from './media.js';
import { pickLocalFile } from './file-picker.js';

export const RESOURCE_URI = 'ui://tesseract/viewer.html';
// Tells the viewer page, before any of its code runs, that Claude is its host.
function markClaudeHost(html: string) {
  const marked = html.replace('<head>', '<head><script>window.tesseractHost="claude"</script>');
  if (marked === html) throw new Error('The viewer page has no <head> tag to mark.');
  return marked;
}
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const compress = promisify(gzip);
const [whiteIcon, darkIcon] = await Promise.all(
  ['panel-icon.png', 'panel-icon-light.png'].map(
    async (file) =>
      `data:image/png;base64,${await readFile(new URL(`../../assets/${file}`, import.meta.url), 'base64')}`,
  ),
);
// `claude` turns on what only the Claude package needs: the panel tool bridge, releasing a used
// share, and a borderless transparent page. Codex gets none of it.
export function createMcpServer(
  store: ArtifactStore,
  embeddedFile: string,
  pick = pickLocalFile,
  claude = false,
) {
  const server = new McpServer({
    name: 'tesseract',
    title: 'Tesseract',
    version,
    icons: [
      { src: darkIcon, mimeType: 'image/png', sizes: ['64x64'], theme: 'dark' },
      { src: whiteIcon, mimeType: 'image/png', sizes: ['64x64'], theme: 'light' },
    ],
  });
  const views = new SharedViews(claude);
  const result = (data: Record<string, unknown>) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    structuredContent: data,
  });
  const failure = (error: unknown) => ({
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: error instanceof Error ? error.message : 'Artifact operation failed.',
      },
    ],
  });
  const run = async (operation: () => Promise<Record<string, unknown>>) => {
    try {
      return result(await operation());
    } catch (error) {
      return failure(error);
    }
  };
  async function verifyViewSource(identity: ViewIdentity) {
    const id = views.workspaceArtifactId(identity);
    if (id && (await store.get(id)).revision !== identity.revision) {
      views.close(identity);
      throw new Error('The file changed. Add its current preview to chat.');
    }
  }
  registerAppTool(
    server,
    'artifact_viewer',
    {
      title: 'Open Tesseract',
      description:
        'Open a file picker in Tesseract so the user can choose a local file to preview.',
      inputSchema: z.object({}),
      annotations: readOnly,
      _meta: {
        ui: { resourceUri: RESOURCE_URI },
        'openai/ui': { entrypoints: [{ type: 'thread' }] },
      },
    },
    async () => result({ picker: true, ...(pick && { nativePicker: true }) }),
  );
  {
    let picking = false;
    registerAppTool(
      server,
      'artifact_pick_local_file',
      {
        description: 'Show the native file dialog for a single selection from the user.',
        inputSchema: z.strictObject({
          match: z
            .strictObject({
              name: z.string().min(1).max(1024),
              size: z.number().int().min(0).max(fileReplacementLimit),
              sha256: z.string().regex(/^[a-f0-9]{64}$/),
            })
            .optional(),
        }),
        annotations: readOnly,
        _meta: { ui: { visibility: ['app'] } },
      },
      ({ match }, { mcpReq: { signal } }) =>
        run(async () => {
          if (!pick) throw new Error('Selecting the original of a dropped file requires macOS.');
          if (picking) throw new Error('The file picker is already open.');
          picking = true;
          try {
            const path = await pick(signal, Boolean(match));
            signal.throwIfAborted();
            return path
              ? { artifact: await store.inspectPickedFile(path, match, signal) }
              : { cancelled: true };
          } finally {
            picking = false;
          }
        }),
    );
  }
  for (const name of ['artifact_open', 'artifact_inspect', 'artifact_refresh']) {
    registerAppTool(
      server,
      name,
      {
        title: name.replaceAll('_', ' '),
        description:
          name === 'artifact_open'
            ? 'Open a file as a preview in Tesseract from a configured workspace root. For edits, use the open Tesseract tab. A file explicitly configured with --write-file can also be opened for editing with editFile=true. For MCAP, use layout.allTopics or layout.panes and layout.columns.'
            : name === 'artifact_refresh'
              ? 'Reinspect a workspace artifact after editing. Preserves its reference and clears stale selections.'
              : 'Inspect workspace artifact type, size, revision, and MCAP summary without transferring file contents.',
        inputSchema: z.object({
          path: z.string().min(1).max(4096),
          layout: (name === 'artifact_open' ? mcapLayout : z.never()).optional(),
          editFile: (name === 'artifact_open' ? z.literal(true) : z.never()).optional(),
          editText: (name === 'artifact_open' ? z.literal(true) : z.never()).optional(),
        }),
        annotations: readOnly,
        _meta: { ui: name === 'artifact_open' ? { resourceUri: RESOURCE_URI } : {} },
      },
      ({ path, layout, editFile, editText }) =>
        run(async () => {
          const artifact = await store.inspect(path);
          if (editFile || editText) await store.openEditableFile(artifact, editText === true);
          if (layout) {
            if (!artifact.mcap) throw new Error('Pane layouts require an MCAP recording.');
            validateMcapLayout(layout, artifact.mcap);
          }
          if (name === 'artifact_open') store.latestId = artifact.id;
          return {
            artifact: layout ? { ...artifact, initialMcapLayout: layout } : artifact,
            ...(editFile && { editFile }),
            ...(editText && { editText }),
          };
        }),
    );
  }
  registerAppTool(
    server,
    'artifact_open_stl',
    {
      title: 'Open STL with Tesseract',
      description: 'Preview an STL file supplied by the desktop file viewer.',
      inputSchema: stlFileInput,
      annotations: readOnly,
      _meta: {
        ui: { resourceUri: RESOURCE_URI, visibility: ['app'] },
        'openai/ui': { entrypoints: [{ type: 'file', extensions: ['.stl'] }] },
      },
    },
    async () => ({ content: [] }),
  );
  registerAppTool(
    server,
    'artifact_open_file',
    {
      title: 'Open file with Tesseract',
      description:
        'Preview a specialized artifact in the Codex file panel through the host resource bridge.',
      inputSchema: artifactFileInput,
      annotations: readOnly,
      _meta: {
        ui: { resourceUri: RESOURCE_URI, visibility: ['app'] },
        'openai/ui': {
          entrypoints: [
            { type: 'file', extensions: nativeExtensions.filter((ext) => ext !== '.stl') },
          ],
        },
      },
    },
    async () => ({ content: [] }),
  );
  registerAppTool(
    server,
    'artifact_open_host_file',
    {
      title: 'Inspect the file opened in this panel',
      description:
        'Read the native panel file identified by host-supplied resource metadata. Accepts no filesystem path.',
      inputSchema: z.object({}).strict(),
      annotations: readOnly,
      _meta: { ui: { visibility: ['app'] } },
    },
    async (_args, context) => {
      try {
        const resource = z
          .object({ path: z.string().min(1) })
          .safeParse(context.mcpReq._meta?.['openai/resource']);
        if (!resource.success)
          throw new Error('Codex did not supply the opened file binding (openai/resource.path).');
        // Preserve configured roots, canonicalization and regular-file checks.
        const artifact = await store.inspect(resource.data.path);
        return result({ artifact });
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: error instanceof Error ? error.message : 'Cannot inspect the host-bound file.',
            },
          ],
        };
      }
    },
  );
  server.registerTool(
    'artifact_list_supported_formats',
    {
      description: 'List implemented preview formats and MVP limits.',
      inputSchema: z.object({}),
      annotations: readOnly,
    },
    async () =>
      result({
        formats,
        limits: {
          modelBytes: 64 * 1024 * 1024,
          embeddedMediaBytes: 64 * 1024 * 1024,
          textBytes: 256 * 1024,
          mcapUnindexedBytes: 32 * 1024 * 1024,
        },
        deferred: [
          'simulation dynamics, procedural schemas, and unsupported USD composition',
          'binary/appended VTK XML and field switching',
          'E57 point packets',
          'ROS2/CDR and compressed recording playback',
          'comparison',
          'capture',
        ],
      }),
  );
  server.registerTool(
    'artifact_get_selection',
    {
      description:
        'Return the user’s selected model parts or faces and coordinates, or MCAP timestamp and channel. Selection is scoped to the artifact revision.',
      inputSchema: z.object({ artifactId: z.string().uuid().optional() }),
      annotations: readOnly,
    },
    ({ artifactId }) =>
      run(async () => {
        const id = artifactId ?? store.latestId;
        if (id) await store.get(id);
        return { selection: id ? (store.selections.get(id) ?? null) : null };
      }),
  );
  registerAppTool(
    server,
    'artifact_state',
    {
      description:
        'Read current state of an opened artifact, reopening it from a workspace path if needed.',
      inputSchema: idSchema.extend({ path: z.string().min(1).optional() }),
      annotations: readOnly,
      _meta: { ui: { visibility: ['app'] } },
    },
    // Every open panel makes this call, so it is also how the viewer learns that Claude is its host.
    ({ artifactId, path }) =>
      run(async () => ({
        artifact: await store.get(artifactId, path),
        ...(claude && { host: 'claude' }),
      })),
  );
  registerAppTool(
    server,
    'artifact_grant_workspace_write',
    {
      description: 'Grant permission to save a chat edit to the currently previewed file revision.',
      inputSchema: idSchema.extend({ revision: z.string().max(200) }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { visibility: ['app'] } },
    },
    ({ artifactId, revision }) =>
      run(async () => ({ token: await store.grantWrite(artifactId, revision) })),
  );
  const uploads = new WorkspaceUploads();
  for (const [name, limit, textOnly] of [
    ['artifact_save_workspace_file', fileReplacementLimit, false],
    ['artifact_save_workspace_text', textLimit, true],
  ] as const) {
    registerAppTool(
      server,
      name,
      {
        description: 'Save a replacement for a file with write access.',
        inputSchema: idSchema.extend({
          revision: z.string(),
          data: z
            .string()
            .max(4 * Math.ceil(limit / 3))
            .refine((value) => value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value)),
          token: z.uuid().optional(),
          chunk: (textOnly
            ? z.never()
            : z.strictObject({
                id: z.uuid(),
                offset: z.int().nonnegative(),
                size: z.int().min(1).max(fileReplacementLimit),
                sha256: z.string().regex(/^[a-f0-9]{64}$/),
              })
          ).optional(),
        }),
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
        _meta: { ui: { visibility: ['app'] } },
      },
      ({ artifactId, revision, data, token, chunk }) =>
        run(async () => {
          if (chunk && data.length > 4 * Math.ceil(workspaceChunkSize / 3))
            throw new Error('Replacement chunk exceeds 1 MiB.');
          let bytes: Buffer = Buffer.from(data, 'base64');
          if (chunk) {
            const registered = store.checkWriteAccess(artifactId, revision, token);
            if (registered.revision !== revision) return { conflict: true };
            const upload = uploads.append(
              JSON.stringify([artifactId, revision, token]),
              chunk,
              bytes,
            );
            if (!upload.bytes) return { received: upload.received };
            bytes = upload.bytes;
          }
          return store.saveEditableFile(artifactId, revision, bytes, textOnly, token);
        }),
    );
  }
  registerAppTool(
    server,
    'artifact_read',
    {
      description:
        'Read at most 1 MiB of an opened artifact at an explicit byte offset for the viewer.',
      inputSchema: idSchema.extend({
        offset: z.number().int().nonnegative(),
        length: z
          .number()
          .int()
          .min(0)
          .max(1024 * 1024),
        revision: z.string(),
      }),
      annotations: readOnly,
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ artifactId, offset, length, revision }) => {
      try {
        const bytes = await store.read(artifactId, offset, length, revision);
        return { content: [], structuredContent: { data: bytes.toString('base64') } };
      } catch (error) {
        return failure(error);
      }
    },
  );
  registerAppTool(
    server,
    'artifact_select',
    {
      description: 'Persist a user selection for agent inspection.',
      inputSchema: selectionSchema,
      annotations: { ...readOnly, readOnlyHint: false },
      _meta: { ui: { visibility: ['app'] } },
    },
    (args) => run(async () => ({ selection: await store.select(args) })),
  );
  registerAppTool(
    server,
    'artifact_clear_selection',
    {
      description: 'Clear an object selection when the user clicks the model background.',
      inputSchema: idSchema.extend({ revision: z.string().max(200) }),
      annotations: { ...readOnly, readOnlyHint: false },
      _meta: { ui: { visibility: ['app'] } },
    },
    ({ artifactId, revision }) =>
      run(async () => {
        await store.clearSelection(artifactId, revision);
        return { selection: null };
      }),
  );
  registerAppTool(
    server,
    'artifact_share_view',
    {
      description:
        'Share metadata and an optional thumbnail from a preview the user added to chat.',
      inputSchema: viewIdentity.omit({ viewId: true }).extend({
        snapshot: viewSnapshot,
        image: viewImage.optional(),
        workspaceArtifactId: z.string().uuid().optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    ({ revision, snapshot, image, workspaceArtifactId }) =>
      run(async () => {
        if (workspaceArtifactId && (await store.get(workspaceArtifactId)).revision !== revision)
          throw new Error('The file changed. Add its current preview to chat.');
        return views.share(revision, snapshot, image, workspaceArtifactId);
      }),
  );
  registerAppTool(
    server,
    'artifact_sync_view',
    {
      description: 'Keep a shared preview current and receive the pending change for its panel.',
      inputSchema: viewIdentity.extend({
        snapshot: viewSnapshot.optional(),
        result: viewResult.optional(),
        image: viewImage.optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    ({ snapshot, result, image, ...identity }) =>
      run(async () => views.sync(identity, snapshot, result, image)),
  );
  registerAppTool(
    server,
    'artifact_close_view',
    {
      description: 'Close a shared preview when its file changes or the panel closes.',
      inputSchema: viewIdentity,
      _meta: { ui: { visibility: ['app'] } },
    },
    (identity) =>
      run(async () => {
        views.close(identity);
        return {};
      }),
  );
  server.registerTool(
    'artifact_get_view',
    {
      description:
        'Read the preview the user added to this chat. Returns live structured context and the last action result. Set includeImage to retrieve the thumbnail. For recordings, selected.timestampNs and the image identify the shared moment, while context.timestampNs tracks playback.',
      inputSchema: viewIdentity.extend({ includeImage: z.boolean().optional() }),
      annotations: readOnly,
    },
    async ({ includeImage, ...identity }) => {
      try {
        await verifyViewSource(identity);
        const { image, ...view } = views.read(identity);
        const response = result({ ...identity, ...view, hasSharedImage: Boolean(image) });
        return includeImage && image
          ? {
              ...response,
              content: [
                ...response.content,
                { type: 'image' as const, mimeType: 'image/jpeg', data: image },
              ],
            }
          : response;
      } catch (error) {
        return failure(error);
      }
    },
  );
  server.registerTool(
    'artifact_change_view',
    {
      description:
        'Queue an action in a shared Tesseract panel and poll artifact_get_view for its lastResult.id. Use fit_model, zoom_model, orbit_model, pan_model, or set_model_view to move the 3D camera. Use focus_model_part or isolate_model_part with an objectId from context.objects, and show_model_parts to exit isolation. Use image_view for zoom, pan, page, or frame. Use text_view to find text, jump to a line, or wrap. Use table_view to page, sort, filter, or select rows and columns. Use array_view to choose a dataset or decoded value range. Use map_view to zoom, pan, fit, or focus a feature. Use ml_view to choose a graph, section, filter, page, or item. Use container_view to filter entries, or open or navigate entries in the live tab. Use binary_view to display up to 512 bytes at an offset. Use playback for play, pause, seek, range, or loop on audio, video, and recordings. Use mcap_view.layout with allTopics=true for every MCAP topic, or panes to arrange up to 16 channels or graph fields in one to four columns. Each pane uses a channelId and an optional graph field. mcap_view can also change camera, time, range or topic filter. Use measure_faces for the minimum distance between the two shared mesh faces. Read lastResult.measurement for face IDs, distance, unit and the world-space displacement from first to second. Point at a model part with highlight_part and an objectId from context.objects, optionally with face.kind and face.index. Use clear_highlight to dismiss it. Use set_model_navigation to set scroll-to-zoom speed or choose auto, pivot only, or orbit only for drag rotation. Read context.navigation for the current settings. Use set_model_axes with placement top-left, top-right, bottom-left, bottom-right, origin, or off (corner also means top-right) to show or hide 3D axes. Other actions include mcap_sample, undo, capture, set_color, and set_joint. Actions affect the preview only.',
      inputSchema: viewIdentity.extend({ action: previewViewAction }),
      annotations: { ...readOnly, readOnlyHint: false, idempotentHint: false },
    },
    ({ action, ...identity }) =>
      run(async () => {
        await verifyViewSource(identity);
        return { commandId: views.queue(identity, action).id, status: 'queued' };
      }),
  );
  if (claude) {
    const panels = new PanelCalls();
    registerAppTool(
      server,
      'artifact_panel_poll',
      {
        description: 'Report a finished panel tool call and take the next one for this panel.',
        inputSchema: z.strictObject({
          panelId: z.uuid(),
          artifactId: z.string().min(1).max(200).optional(),
          result: z.strictObject({ id: z.uuid(), value: z.unknown() }).optional(),
        }),
        _meta: { ui: { visibility: ['app'] } },
      },
      ({ panelId, artifactId, result }) =>
        run(async () => panels.poll(panelId, artifactId, result)),
    );
    // Keep in step with the tools marked readOnlyHint in src/client/webmcp.ts.
    const panelReadTools = new Set([
      'tesseract_list_tools',
      'tesseract_read_view',
      'tesseract_read_file_bytes',
      'tesseract_measure_faces',
      'tesseract_inspect_stl',
      'tesseract_list_usd_materials',
      'tesseract_inspect_usd_mesh',
    ]);
    const panelImage = z.object({
      structuredContent: z.record(z.string(), z.unknown()),
      content: z.array(
        z.object({ type: z.literal('image'), mimeType: z.string(), data: z.string() }),
      ),
    });
    for (const edits of [false, true]) {
      server.registerTool(
        edits ? 'artifact_panel_edit' : 'artifact_panel_read',
        {
          description: edits
            ? 'Run a tool in the open Tesseract panel that changes the preview or the file: tesseract_change_view, tesseract_open_xml_source, tesseract_stage_fast_edit, tesseract_stage_byte_edits, tesseract_stage_file_replacement, tesseract_finish_file_edit, tesseract_export_stl_split, or tesseract_export_step_mesh. A staged edit with saveToOriginal=true writes the file on disk. Get a tool’s input schema from tesseract_list_tools with arguments {name} through artifact_panel_read, and the artifact ID and revision from tesseract_read_view.'
            : 'Run a read-only tool in the open Tesseract panel: tesseract_list_tools, tesseract_read_view, tesseract_read_file_bytes, tesseract_measure_faces, tesseract_inspect_stl, tesseract_list_usd_materials, or tesseract_inspect_usd_mesh. Call tesseract_list_tools for every panel tool’s description, and with arguments {name} for one tool’s input schema. Pass the artifactId from artifact_open to choose the panel showing that file. Without it the newest open panel answers.',
          inputSchema: z.strictObject({
            name: z.string().regex(/^tesseract_[a-z_]{1,48}$/),
            arguments: z.record(z.string(), z.unknown()).optional(),
            artifactId: z.string().min(1).max(200).optional(),
          }),
          annotations: edits
            ? { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
            : readOnly,
        },
        async ({ name, arguments: args = {}, artifactId }, { mcpReq: { signal } }) => {
          try {
            if (!edits && !panelReadTools.has(name))
              throw new Error(`${name} is not read-only. Use artifact_panel_edit.`);
            if (JSON.stringify(args).length > 64 * 1024)
              throw new Error('Panel tool arguments are limited to 64 KiB.');
            const value = await panels.call(name, args, artifactId, signal);
            const image = panelImage.safeParse(value);
            if (image.success) {
              const response = result(image.data.structuredContent);
              return { ...response, content: [...response.content, ...image.data.content] };
            }
            const data =
              value && typeof value === 'object' && !Array.isArray(value)
                ? (value as Record<string, unknown>)
                : { result: value };
            if (typeof data.error === 'string') throw new Error(data.error);
            return result(data);
          } catch (error) {
            return failure(error);
          }
        },
      );
    }
  }
  registerAppTool(
    server,
    'artifact_cad_decoder',
    {
      description: 'Read a bounded chunk of the bundled CAD WebAssembly decoder.',
      inputSchema: z.object({
        offset: z
          .number()
          .int()
          .min(0)
          .max(16 * 1024 * 1024),
        kind: z.enum(['cad', 'laz', 'ifc', 'rhino']).default('cad'),
      }),
      annotations: readOnly,
      _meta: { ui: { visibility: ['app'] } },
    },
    ({ offset, kind }) =>
      run(async () => {
        const bytes = await cadDecoder(kind);
        return {
          total: bytes.length,
          data: bytes.subarray(offset, offset + 1024 * 1024).toString('base64'),
        };
      }),
  );
  const parserScripts = new Map<string, Promise<Buffer>>();
  registerAppTool(
    server,
    'artifact_convert_media',
    {
      description: 'Convert a short preview from the bytes of media already open in the panel.',
      inputSchema: z
        .object({
          kind: z.enum(['audio', 'video']),
          data: z
            .string()
            .max(4 * Math.ceil(mediaInputLimit / 3))
            .regex(/^[A-Za-z0-9+/]+={0,2}$/),
        })
        .strict(),
      annotations: readOnly,
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ kind, data }, context) => {
      try {
        const input = Buffer.from(data, 'base64');
        if (input.length > mediaInputLimit) throw new Error('Conversion input limit is 4 MiB.');
        const output = await convertMedia(input, kind, context.mcpReq.signal);
        return { content: [], structuredContent: { data: output.toString('base64') } };
      } catch (error) {
        return failure(error);
      }
    },
  );
  registerAppTool(
    server,
    'artifact_parser_script',
    {
      description: 'Read a bounded chunk of a bundled parser worker.',
      inputSchema: z.object({
        kind: z.enum([
          'advanced',
          'extended-archive',
          'cad',
          'data',
          'geometry',
          'raster',
          'structured',
        ]),
        offset: z
          .number()
          .int()
          .min(0)
          .max(16 * 1024 * 1024),
      }),
      annotations: readOnly,
      _meta: { ui: { visibility: ['app'] } },
    },
    ({ kind, offset }) =>
      run(async () => {
        let script = parserScripts.get(kind);
        if (!script) {
          script = readFile(join(dirname(embeddedFile), `${kind}.worker.js`)).then((bytes) =>
            compress(bytes),
          );
          parserScripts.set(kind, script);
          void script.catch(() => parserScripts.delete(kind));
        }
        const bytes = await script;
        return {
          total: bytes.length,
          data: bytes.subarray(offset, offset + 512 * 1024).toString('base64'),
        };
      }),
  );
  registerAppResource(
    server,
    'tesseract-viewer',
    RESOURCE_URI,
    { mimeType: RESOURCE_MIME_TYPE },
    async () => ({
      contents: [
        {
          uri: RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: claude
            ? markClaudeHost(await readFile(embeddedFile, 'utf8'))
            : await readFile(embeddedFile, 'utf8'),
          _meta: {
            'openai/ui': { availableDisplayModes: ['inline', 'fullscreen'] },
            ui: {
              prefersBorder: !claude,
              // Claude opens a preview in its side panel when the app asks for it here.
              ...(claude && { preferredDisplayMode: 'sidebar' }),
              csp: { connectDomains: ['blob:', 'data:'], resourceDomains: ['blob:', 'data:'] },
            },
          },
        },
      ],
    }),
  );
  return server;
}
