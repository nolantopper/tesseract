import type {
  App,
  McpUiHostContext,
  McpUiUpdateModelContextRequest,
  McpUiDisplayMode,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import SummaryWorker from './viewers/mcap-summary.worker?worker&inline';
import type { McapInfo } from '../shared/types';
import { artifactResponse, type Artifact, type Selection } from '../shared/types';
import { artifactFileInput } from '../shared/file-entrypoint';
import { detectFormat, formatProbeSize, formats } from '../shared/formats';
import { hostResourceContent, hostResourceFile, hostPreviewLimit } from './host-file';
import { version } from '../shared/version';
import { ModelContext, modelContextHostState } from './model-context';
import { modelSourceRoot, textLimit } from './text-source';
import { resolveAssetPath } from '../shared/asset-path';
import {
  fileReplacementLimit,
  workspaceChunkSize,
  type DroppedFileMatch,
} from '../shared/workspace-edit';
import {
  viewCommand,
  viewIdentity,
  type ViewIdentity,
  type ViewResult,
  type ViewSnapshot,
} from '../shared/view';

const localFiles = new Map<string, File>();
const droppedFiles = new WeakSet<Artifact>();
let pickedFileId: string | undefined;
const previewLimit = hostPreviewLimit;
const byteResponse = z.object({ data: z.string() });
const pickerResponse = z.object({
  picker: z.literal(true),
  nativePicker: z.literal(true).optional(),
});
const openResponse = artifactResponse.extend({
  editFile: z.literal(true).optional(),
  editText: z.literal(true).optional(),
});
const workspaceSaveResponse = z.union([artifactResponse, z.object({ conflict: z.literal(true) })]);
const MAX_PARSER_BYTES = 16 * 1024 * 1024;
const parserResponse = byteResponse.extend({ total: z.number().int().positive() });
const bundledBytes = new Map<string, ArrayBuffer>();
const workspaceExtensions = new Set(
  formats
    .filter(
      ({ id, kind }) =>
        kind === 'model' ||
        ['mcap', 'zip', 'npz', 'parquet', 'sqlite', 'gguf', 'safetensors', 'shp', 'nrrd'].includes(
          id,
        ),
    )
    .flatMap(({ extensions }) => extensions),
);
let bridge: App | undefined;
let displayMode: McpUiDisplayMode = 'inline';
let modelContext: ModelContext | undefined;
let pendingHostFile: AbortController | undefined;
let editableWorkspacePath: string | undefined;
let reloadHostFile:
  | ((saved?: {
      file?: File;
      etag: string;
      previousId: string;
      assetPath?: string;
    }) => Promise<void>)
  | undefined;
let hostFile:
  | {
      id: string;
      uri: string;
      name: string;
      writable?: boolean;
      etag?: string;
      writeRevision?: string;
      assetPath?: string;
    }
  | undefined;
let hostWatch:
  { uri: string; supported: Promise<boolean>; subscribed: boolean; changed: boolean } | undefined;
export const artifactChangedEvent = 'tesseract-artifact-changed';
// The Claude package's server says so, in a script it adds to this page and again in its answers
// in case a host drops the script. Everything specific to Claude keys off this.
export let claudeHost = (window as { tesseractHost?: unknown }).tesseractHost === 'claude';
if (claudeHost) document.documentElement.dataset.host = 'claude';
export const claudeHostEvent = 'tesseract-claude-host';
export const assistantName = () => (claudeHost ? 'Claude' : 'Codex');
function noteHost(response: unknown) {
  if (claudeHost || (response as { host?: unknown } | undefined)?.host !== 'claude') return;
  claudeHost = true;
  document.documentElement.dataset.host = 'claude';
  window.dispatchEvent(new Event(claudeHostEvent));
}

function stopWatchingHostFile() {
  const watch = hostWatch;
  const app = bridge;
  hostWatch = undefined;
  if (!watch || !app) return;
  void watch.supported
    .then(async (supported) => {
      if (supported && hostWatch?.uri !== watch.uri)
        await app.request(
          { method: 'resources/unsubscribe', params: { uri: watch.uri } },
          z.object({}),
          { timeout: 1500 },
        );
    })
    .catch(() => {});
}

function watchHostFile(app: App, uri: string) {
  if (hostWatch?.uri === uri) return;
  stopWatchingHostFile();
  if (!app.getHostCapabilities()?.experimental?.['openai/resource']) return;
  const supported = app
    .request({ method: 'resources/subscribe', params: { uri } }, z.object({}), { timeout: 1500 })
    .then(
      () => true,
      () => false,
    );
  const watch = { uri, supported, subscribed: false, changed: false };
  hostWatch = watch;
  void supported.then((value) => {
    watch.subscribed = value;
  });
}

export const canRetryHostFile = () => reloadHostFile !== undefined;
export async function retryHostFile() {
  await reloadHostFile?.();
}

function offersIndexedTextEditing(artifact: Artifact) {
  return (
    (artifact.size <= previewLimit && /\.(zip|cbz)$/i.test(artifact.name)) ||
    (artifact.size <= textLimit && Boolean(modelSourceRoot(artifact.format.id)))
  );
}
export function cancelHostFile() {
  pendingHostFile?.abort();
  editableWorkspacePath = undefined;
  reloadHostFile = undefined;
  hostFile = undefined;
  stopWatchingHostFile();
}

export async function connect(
  onArtifact: (a: Artifact, savedFrom?: string) => void,
  onTheme: (theme: string) => void,
  onError: (message: string) => void,
  onPicker: (picker: { nativePicker?: true }) => void,
  onDisplayMode: (fullscreen: boolean, available: boolean) => void,
  canSwitchFile: () => boolean,
  flushText: (signal: AbortSignal) => Promise<void>,
) {
  const { App, applyHostStyleVariables } = await import('@modelcontextprotocol/ext-apps');
  const app = new App(
    { name: 'Tesseract', version },
    {
      availableDisplayModes: ['inline', 'fullscreen'],
      // Claude opens an app that prefers the sidebar in its side panel instead of the chat.
      ...(claudeHost && {
        experimental: { 'anthropic/displayModes': { preferredDisplayMode: 'sidebar' } },
      }),
    },
  );
  bridge = app;
  let pendingRestore: AbortController | undefined;
  modelContext = new ModelContext(
    (params) => app.updateModelContext(params),
    () => window.dispatchEvent(new Event('tesseract-context-removed')),
  );
  app.setNotificationHandler(
    z.object({
      method: z.literal('notifications/resources/updated'),
      params: z.object({ uri: z.string() }),
    }),
    ({ params }) => {
      if (hostWatch?.uri !== params.uri) return;
      hostWatch.changed = true;
      window.dispatchEvent(new Event(artifactChangedEvent));
    },
  );
  app.ontoolinput = async ({ arguments: args }) => {
    const input = artifactFileInput.safeParse(args);
    if (!input.success) {
      if (args && 'file' in args) onError('Tesseract couldn’t read this file from Codex.');
      return;
    }
    if (!canSwitchFile()) return;
    pendingRestore?.abort();
    const { name, resourceUri } = input.data.file;
    cancelHostFile();
    watchHostFile(app, resourceUri);
    reloadHostFile = async (saved) => {
      pendingHostFile?.abort();
      pendingHostFile = new AbortController();
      const { signal } = pendingHostFile;
      const showHostFile = async (artifact: Artifact, writable?: boolean, etag?: string) => {
        const indexed = !artifact.id.startsWith('local-');
        const active = (hostFile = {
          id: artifact.id,
          uri: resourceUri,
          name,
          writable,
          etag,
          writeRevision: writable ? artifact.revision : undefined,
          assetPath: indexed ? artifact.path : saved?.assetPath,
        });
        if (indexed && offersIndexedTextEditing(artifact))
          await confirmHostFileWriteAccess(artifact, signal);
        if (!signal.aborted && hostFile === active) onArtifact(artifact, saved?.previousId);
      };
      let inspectionError: unknown;
      try {
        if (saved?.file) {
          const artifact = await openLocalFile(saved.file, signal);
          if (signal.aborted) releaseLocalFile(artifact);
          else await showHostFile(artifact, true, saved.etag);
          return;
        }
        // Workspace files keep bounded reads and linked assets inside the configured roots.
        const extension = name.toLowerCase().split('.').pop() ?? '';
        let indexedArtifact: Artifact | undefined;
        if (workspaceExtensions.has(extension) || extension === 'xml') {
          try {
            const { artifact } = artifactResponse.parse(
              await tool('artifact_open_host_file', {}, signal),
            );
            if (/\.mcap$/i.test(name) && !artifact.mcap)
              throw new Error(artifact.warning ?? 'No indexed MCAP summary was returned.');
            if (signal.aborted) return;
            // Keep ordinary .xml files on the host text path.
            if (extension !== 'xml' || modelSourceRoot(artifact.format.id)) {
              await showHostFile(artifact);
              return;
            }
            indexedArtifact = artifact;
          } catch (error) {
            signal.throwIfAborted();
            inspectionError = error;
          }
        }
        if (!app.getHostCapabilities()?.experimental?.['openai/resource']) {
          throw new Error('This host did not share the opened file.');
        }
        const resource = await app.readServerResource(
          {
            uri: resourceUri,
            _meta: { 'openai/resource': { representation: 'blob' } },
          },
          { signal },
        );
        const file = hostResourceFile(resource, resourceUri, name);
        const content = hostResourceContent(resource, resourceUri);
        const metadata = resourceMetadata.safeParse(content._meta?.['openai/resource']).data;
        const writable = 'blob' in content && Boolean(metadata?.writable && metadata.etag);
        if (!writable && !inspectionError) {
          try {
            indexedArtifact ??= artifactResponse.parse(
              await tool('artifact_open_host_file', {}, signal),
            ).artifact;
            if (indexedArtifact.size === file.size) {
              const opened = new Uint8Array(await file.arrayBuffer());
              const indexed = new Uint8Array(
                await readBytes(indexedArtifact, previewLimit, false, signal),
              );
              if (signal.aborted) return;
              if (opened.every((byte, index) => byte === indexed[index])) {
                await showHostFile(indexedArtifact, false);
                return;
              }
            }
          } catch (error) {
            signal.throwIfAborted();
            inspectionError = error;
          }
        }
        const artifact = await openLocalFile(file, signal);
        if (signal.aborted) releaseLocalFile(artifact);
        else await showHostFile(artifact, writable, metadata?.etag);
      } catch (error) {
        if (signal.aborted) return;
        if (inspectionError instanceof Error)
          console.warn('Indexed file inspection failed.', inspectionError.message);
        onError(error instanceof Error ? error.message : 'Couldn’t open file.');
      }
    };
    await reloadHostFile();
  };
  app.ontoolresult = async (result) => {
    const data = result.structuredContent;
    const parsed = openResponse.safeParse(data);
    if (parsed.success) {
      if (!canSwitchFile()) return;
      cancelHostFile();
      pendingRestore?.abort();
      const controller = new AbortController();
      pendingRestore = controller;
      try {
        // Codex can replay a tool result from a previous MCP server process.
        const artifact = await state(parsed.data.artifact, controller.signal);
        if (!controller.signal.aborted) {
          if (
            (parsed.data.editFile || parsed.data.editText) &&
            artifact.path === parsed.data.artifact.path
          )
            editableWorkspacePath = artifact.path;
          onArtifact(artifact);
        }
      } catch (error) {
        if (!controller.signal.aborted)
          onError(error instanceof Error ? error.message : 'Couldn’t reopen file.');
      }
    }
    const picker = pickerResponse.safeParse(data);
    if (picker.success) {
      pendingRestore?.abort();
      onPicker(picker.data);
    }
  };
  const applyContext = (context?: McpUiHostContext) => {
    if (context?.displayMode) {
      displayMode = context.displayMode;
    }
    const modes = app.getHostContext()?.availableDisplayModes;
    // Codex file panels already use "fullscreen" and cannot switch back to inline.
    // Claude declines a preview's own request to move, so there its header control does the moving.
    onDisplayMode(
      displayMode === 'fullscreen',
      !claudeHost && Boolean(modes?.includes('inline') && modes.includes('fullscreen')),
    );
    if (context?.theme) onTheme(context.theme);
    if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
    if (context && Object.hasOwn(context, 'openai/modelContext')) {
      const state = modelContextHostState.safeParse(context['openai/modelContext']);
      if (state.success) modelContext?.receive(state.data);
    }
  };
  app.onhostcontextchanged = applyContext;
  window.addEventListener(claudeHostEvent, () => applyContext(app.getHostContext()), {
    once: true,
  });
  app.onteardown = async () => {
    const controller = new AbortController();
    let timer: number | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => {
          const error = new Error('Text is still saving.');
          controller.abort(error);
          reject(error);
        }, 5000);
      });
      await Promise.race([flushText(controller.signal), deadline]);
    } finally {
      window.clearTimeout(timer);
    }
    pendingRestore?.abort();
    cancelHostFile();
    window.dispatchEvent(new Event('tesseract-teardown'));
    return {};
  };
  await app.connect();
  applyContext(app.getHostContext());
}
export async function toggleFullscreen() {
  const context = bridge?.getHostContext();
  const mode = displayMode === 'fullscreen' ? 'inline' : 'fullscreen';
  const modes = context?.availableDisplayModes;
  if (!bridge || !modes?.includes('inline') || !modes.includes('fullscreen'))
    return displayMode === 'fullscreen';
  const actual = await bridge.requestDisplayMode({ mode });
  displayMode = actual.mode;
  if (actual.mode !== mode) throw new Error(`${assistantName()} couldn’t change the display mode.`);
  return displayMode === 'fullscreen';
}
async function tool(
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  timeout?: number,
) {
  if (!bridge) throw new Error('Host connection unavailable.');
  const result = await bridge.callServerTool({ name, arguments: args }, { signal, timeout });
  if (result.isError)
    throw new Error(
      result.content?.find((c) => c.type === 'text')?.text ?? 'Artifact operation failed.',
    );
  return result.structuredContent;
}

async function pickFile(signal: AbortSignal, match?: DroppedFileMatch) {
  const picked = z
    .union([artifactResponse, z.object({ cancelled: z.literal(true) })])
    .parse(await tool('artifact_pick_local_file', { match }, signal, 125_000));
  if ('artifact' in picked) {
    pickedFileId = picked.artifact.id;
    return picked.artifact;
  }
}

export function openPickedFile(signal: AbortSignal) {
  return pickFile(signal);
}

export function isDroppedFile(artifact: Artifact) {
  return droppedFiles.has(artifact);
}

export async function openDroppedFile(file: File, signal: AbortSignal, nativePicker?: boolean) {
  const artifact = await openLocalFile(file, signal);
  // A file panel may receive a drop without first displaying the picker.
  const canLocate =
    nativePicker ??
    (await tool('artifact_viewer', {}, signal)
      .then((result) => Boolean(pickerResponse.safeParse(result).data?.nativePicker))
      .catch(() => false));
  signal.throwIfAborted();
  if (canLocate) droppedFiles.add(artifact);
  return artifact;
}

export async function locateDroppedOriginal(artifact: Artifact, signal: AbortSignal) {
  if (!droppedFiles.has(artifact)) throw new Error('Open a dropped file to select its original.');
  const bytes = await readBytes(artifact, previewLimit, false, signal);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  signal.throwIfAborted();
  const sha256 = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  const picked = await pickFile(signal, { name: artifact.name, size: artifact.size, sha256 });
  if (!picked) throw new Error('Original file selection canceled. The edit is still a draft.');
  if (picked.format.id !== artifact.format.id)
    throw new Error('The selected original has a different format.');
  return picked;
}

export async function shareView(artifact: Artifact, snapshot: ViewSnapshot, image?: string) {
  return viewIdentity.parse(
    await tool('artifact_share_view', {
      revision: artifact.revision,
      snapshot,
      image,
      workspaceArtifactId: artifact.id.startsWith('local-') ? undefined : artifact.id,
    }),
  );
}

export async function addViewToChat(
  view: ViewIdentity,
  { group, title, summary }: { group: string; title: string; summary?: string },
  image?: string,
): Promise<boolean> {
  const capabilities = bridge?.getHostCapabilities()?.updateModelContext;
  if (!bridge || !capabilities || !modelContext) return false;
  const reference = `Use Tesseract’s artifact_get_view with ${JSON.stringify({ ...view, includeImage: true })} for the current preview and selection.`;
  const text = summary ? `${summary}\n${reference}` : reference;
  const metadata = { 'openai/group': { title: group }, 'openai/title': title };
  const preview = capabilities.image && image;
  const content: NonNullable<McpUiUpdateModelContextRequest['params']['content']> = [
    {
      type: 'text',
      text,
      _meta: metadata,
      annotations: preview ? { audience: ['assistant'] } : undefined,
    },
  ];
  if (preview)
    content.push({ type: 'image', mimeType: 'image/jpeg', data: preview, _meta: metadata });
  try {
    return await modelContext.update({ content });
  } catch {
    return false;
  }
}

export async function clearChatContext() {
  if (bridge?.getHostCapabilities()?.updateModelContext) await modelContext?.clear();
}

export async function syncView(
  view: ViewIdentity,
  snapshot?: ViewSnapshot,
  result?: ViewResult,
  image?: string,
) {
  const response = await tool('artifact_sync_view', { ...view, snapshot, result, image });
  return z
    .object({
      command: viewCommand.nullable(),
      consumed: z.literal(true).optional(),
      release: z.literal(true).optional(),
    })
    .parse(response);
}

export async function pollPanelCall(
  panelId: string,
  artifactId?: string,
  result?: { id: string; value: unknown },
  signal?: AbortSignal,
) {
  const response = await tool('artifact_panel_poll', { panelId, artifactId, result }, signal);
  return z
    .object({
      call: z.object({ id: z.string(), name: z.string(), arguments: z.unknown() }).nullable(),
    })
    .parse(response).call;
}

export async function closeView(view: ViewIdentity) {
  await tool('artifact_close_view', view);
}

export const canDownloadArtifact = () => Boolean(bridge?.getHostCapabilities()?.downloadFile);

export function encodeBytes(data: Uint8Array) {
  let binary = '';
  for (let offset = 0; offset < data.length; offset += 16384)
    binary += String.fromCharCode(...data.subarray(offset, offset + 16384));
  return btoa(binary);
}

export async function downloadArtifact(name: string, mimeType: string, bytes: ArrayBuffer) {
  if (!bridge || !canDownloadArtifact()) throw new Error('This host can’t save a copy.');
  if (bytes.byteLength > previewLimit) throw new Error('Export limit is 64 MiB.');
  const response = await bridge.downloadFile({
    contents: [
      {
        type: 'resource',
        resource: {
          uri: `file:///${encodeURIComponent(name)}`,
          mimeType,
          blob: encodeBytes(new Uint8Array(bytes)),
        },
      },
    ],
  });
  if (response.isError) throw new Error('Couldn’t save copy.');
}

const writableResource = z.object({ writable: z.literal(true), etag: z.string().min(1) });
const resourceMetadata = z.object({
  writable: z.boolean().optional(),
  etag: z.string().min(1).optional(),
});
const writeOutcome = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('saved'), etag: z.string() }),
  z.object({ outcome: z.literal('conflict'), etag: z.string() }),
  z.object({ outcome: z.literal('too-large'), maxBytes: z.number() }),
]);

export function canPrepareHostFileEdit(artifact: Artifact) {
  return Boolean(
    hostFile?.id === artifact.id &&
    hostFile.writable !== false &&
    !artifact.entries &&
    artifact.size <= previewLimit &&
    Boolean(bridge?.getHostCapabilities()?.experimental?.['openai/resource']),
  );
}

export function canSaveHostFile(artifact: Artifact) {
  return (
    canPrepareHostFileEdit(artifact) &&
    Boolean(hostFile?.writable && hostFile.writeRevision === artifact.revision && hostFile.etag)
  );
}

export async function confirmHostFileWriteAccess(artifact: Artifact, signal?: AbortSignal) {
  if (canSaveHostFile(artifact)) return true;
  if (!canPrepareHostFileEdit(artifact) || artifact.id.startsWith('local-')) return false;
  try {
    const { active, etag } = await readHostSave(artifact, signal);
    if (hostFile !== active) return false;
    active.writable = true;
    active.etag = etag;
    active.writeRevision = artifact.revision;
    return true;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

function hostSaveTarget(artifact: Artifact) {
  const active = hostFile;
  const app = bridge;
  if (!app || active?.id !== artifact.id)
    throw new Error('Open the file in a native Codex file tab.');
  if (active.writable === false)
    throw new Error('Codex has not granted versioned write access to this file.');
  if (artifact.size > previewLimit) throw new Error('Save limit is 64 MiB.');
  return { app, active };
}

async function readHostSave(artifact: Artifact, signal?: AbortSignal) {
  const { app, active } = hostSaveTarget(artifact);
  if (active.etag && canSaveHostFile(artifact)) {
    const current = new Uint8Array(await readBytes(artifact, previewLimit, false, signal));
    return { app, active, current, etag: active.etag };
  }
  const resource = await app.readServerResource(
    { uri: active.uri, _meta: { 'openai/resource': { representation: 'blob' } } },
    { signal },
  );
  const content = hostResourceContent(resource, active.uri);
  const metadata = writableResource.safeParse(content._meta?.['openai/resource']);
  if (!metadata.success)
    throw new Error('Codex has not granted versioned write access to this file.');
  if (!('blob' in content)) throw new Error('Codex did not return the file’s exact bytes.');
  const file = hostResourceFile(resource, active.uri, active.name);
  const current = new Uint8Array(await file.arrayBuffer());
  const original = new Uint8Array(await readBytes(artifact, previewLimit, false, signal));
  if (
    current.length !== original.length ||
    !current.every((byte, index) => byte === original[index])
  )
    throw new HostFileConflictError();
  return { app, active, current, etag: metadata.data.etag };
}

export class HostFileConflictError extends Error {
  constructor() {
    super('The file changed. Reload it before saving.');
  }
}

async function writeHostSave(
  { app, active, etag }: ReturnType<typeof hostSaveTarget> & { etag: string },
  bytes: Uint8Array,
  signal?: AbortSignal,
) {
  if (bytes.byteLength > previewLimit) throw new Error('Save limit is 64 MiB.');
  signal?.throwIfAborted();
  if (hostFile !== active) throw new Error('The open file changed before saving.');
  const result = await app.request(
    {
      method: 'openai/resources/write',
      params: { uri: active.uri, ifMatch: etag, blob: encodeBytes(bytes) },
    },
    writeOutcome,
    { signal },
  );
  if (result.outcome === 'conflict' && result.etag !== etag) {
    if (hostWatch?.uri === active.uri) hostWatch.changed = true;
    throw new HostFileConflictError();
  }
  if (result.outcome === 'conflict') throw new Error('The file changed. Reload it before saving.');
  if (result.outcome === 'too-large')
    throw new Error(`Codex allows up to ${result.maxBytes} bytes per save.`);
  return result.etag;
}

function reloadAfterSave(
  active: NonNullable<typeof hostFile>,
  bytes: Uint8Array,
  etag: string,
  onReload?: () => void,
) {
  // Let the editor report success before the new revision invalidates its preview session.
  window.setTimeout(async () => {
    try {
      if (hostFile !== active) return;
      const source = localFiles.get(active.id);
      await reloadHostFile?.({
        file: source && new File([bytes.slice()], active.name, { type: source.type }),
        etag,
        previousId: active.id,
        assetPath: active.assetPath,
      });
    } finally {
      onReload?.();
    }
  }, 0);
  return { name: active.name, size: bytes.byteLength, outcome: 'saved' as const };
}

async function versionedHostSave(artifact: Artifact, signal?: AbortSignal) {
  const target = hostSaveTarget(artifact);
  return target.active.etag && canSaveHostFile(artifact)
    ? { ...target, etag: target.active.etag }
    : readHostSave(artifact, signal);
}

export async function saveHostFile(
  artifact: Artifact,
  bytes: ArrayBuffer | Uint8Array,
  signal?: AbortSignal,
  onReload?: () => void,
) {
  const next = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const pending = await versionedHostSave(artifact, signal);
  const etag = await writeHostSave(pending, next, signal);
  return reloadAfterSave(pending.active, next, etag, onReload);
}

export function canSaveWorkspaceFile(artifact: Artifact) {
  return (
    editableWorkspacePath === artifact.path &&
    !artifact.entries &&
    artifact.size <= fileReplacementLimit
  );
}

export function canSaveFile(artifact: Artifact) {
  return canSaveWorkspaceFile(artifact) || canSaveHostFile(artifact);
}

export async function saveWorkspaceFile(
  artifact: Artifact,
  bytes: Uint8Array,
  signal: AbortSignal,
  token?: string,
  textOnly = false,
) {
  if (!(token || canSaveWorkspaceFile(artifact)))
    throw new Error('Open this configured file for direct editing.');
  const limit = textOnly ? textLimit : fileReplacementLimit;
  if (bytes.byteLength > limit) throw new Error('The replacement exceeds the file edit limit.');
  const args = { artifactId: artifact.id, revision: artifact.revision, token };
  const name = textOnly ? 'artifact_save_workspace_text' : 'artifact_save_workspace_file';
  let result;
  if (bytes.length <= workspaceChunkSize) {
    result = await tool(name, { ...args, data: encodeBytes(bytes) }, signal);
  } else {
    const id = crypto.randomUUID();
    const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
    const sha256 = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    for (let offset = 0; offset < bytes.length; offset += workspaceChunkSize) {
      const part = bytes.subarray(offset, offset + workspaceChunkSize);
      result = await tool(
        name,
        { ...args, data: encodeBytes(part), chunk: { id, offset, size: bytes.length, sha256 } },
        signal,
      );
      if (offset + part.length < bytes.length) {
        const ack = z
          .union([z.object({ conflict: z.literal(true) }), z.object({ received: z.int() })])
          .parse(result);
        if ('conflict' in ack) throw new HostFileConflictError();
        if (ack.received !== offset + part.length)
          throw new Error('Incomplete replacement upload. Retry the save.');
      }
    }
  }
  const response = workspaceSaveResponse.parse(result);
  if ('conflict' in response) throw new HostFileConflictError();
  return response.artifact;
}

export async function grantWorkspaceWrite(artifact: Artifact, signal: AbortSignal) {
  const granted = await tool(
    'artifact_grant_workspace_write',
    { artifactId: artifact.id, revision: artifact.revision },
    signal,
  );
  return z.object({ token: z.uuid() }).parse(granted).token;
}

export function canEditPickedXml(artifact: Artifact) {
  return (
    Boolean(modelSourceRoot(artifact.format.id)) &&
    artifact.size <= textLimit &&
    (artifact.id === pickedFileId || isDroppedFile(artifact))
  );
}

export async function saveTextFile(
  artifact: Artifact,
  bytes: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
) {
  if (canEditPickedXml(artifact)) {
    // The first valid edit of a drop identifies the original. A picked file already has its identity.
    const original = isDroppedFile(artifact)
      ? await locateDroppedOriginal(artifact, signal)
      : artifact;
    const token = await grantWorkspaceWrite(original, signal);
    return saveWorkspaceFile(original, bytes, signal, token);
  }
  if (canSaveWorkspaceFile(artifact))
    return saveWorkspaceFile(artifact, bytes, signal, undefined, artifact.format.id === 'text');
  if (bytes.byteLength > previewLimit) throw new Error('Save limit is 64 MiB.');
  const pending = await versionedHostSave(artifact, signal);
  const { active } = pending;
  const next = await openLocalFile(new File([bytes], active.name), signal);
  try {
    if (next.format.id !== artifact.format.id) throw new Error('The edit changed the file format.');
    const etag = await writeHostSave(pending, bytes, signal);
    signal.throwIfAborted();
    if (hostFile !== active) throw new Error('The open file changed while saving.');
    hostFile = { ...active, id: next.id, etag, writable: true, writeRevision: next.revision };
    return next;
  } catch (error) {
    releaseLocalFile(next);
    throw error;
  }
}

export async function patchHostFile(
  artifact: Artifact,
  offset: number,
  expected: Uint8Array,
  replacement: Uint8Array,
  signal?: AbortSignal,
) {
  const size = artifact.size - expected.length + replacement.length;
  if (size > previewLimit) throw new Error('Save limit is 64 MiB.');
  const pending = await readHostSave(artifact, signal);
  const { current } = pending;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset + expected.length > current.length ||
    !expected.every((byte, index) => byte === current[offset + index])
  )
    throw new Error('The bytes at the edit location do not match.');
  const end = offset + expected.length;
  const next = new Uint8Array(size);
  next.set(current.subarray(0, offset));
  next.set(replacement, offset);
  next.set(current.subarray(end), offset + replacement.length);
  const etag = await writeHostSave(pending, next, signal);
  return reloadAfterSave(pending.active, next, etag);
}

export function canRefreshArtifact(artifact: Artifact) {
  return !artifact.id.startsWith('local-') || hostFile?.id === artifact.id;
}

export function artifactRefreshDelay(artifact: Artifact) {
  if (hostFile?.id === artifact.id && hostWatch?.subscribed && !hostWatch.changed) return;
  if (!artifact.id.startsWith('local-')) return artifact.entries ? 2000 : 1000;
  if (hostFile?.id !== artifact.id || !hostFile.etag || artifact.size > previewLimit) return;
  // Older hosts send the entire blob. Keep background reads below 4 MiB/s.
  return Math.max(750, Math.ceil((artifact.size * 1000) / (4 * 1024 * 1024)));
}

export function hasPendingArtifactUpdate(artifact: Artifact) {
  return hostFile?.id === artifact.id && hostWatch?.changed === true;
}

export async function state(
  artifact: Artifact,
  signal: AbortSignal,
  canApply?: () => boolean,
): Promise<Artifact> {
  const watch = hostFile?.id === artifact.id ? hostWatch : undefined;
  if (watch) watch.changed = false;
  try {
    if (!artifact.id.startsWith('local-')) {
      const result = await tool(
        'artifact_state',
        { artifactId: artifact.id, path: artifact.path },
        signal,
      );
      noteHost(result);
      const current = artifactResponse.parse(result).artifact;
      if (
        watch &&
        current.revision !== artifact.revision &&
        offersIndexedTextEditing(current) &&
        canApply?.() !== false
      )
        await confirmHostFileWriteAccess(current, signal);
      return artifact.initialMcapLayout && current.revision === artifact.revision
        ? { ...current, initialMcapLayout: artifact.initialMcapLayout }
        : current;
    }
    const active = hostFile;
    const app = bridge;
    if (!app || active?.id !== artifact.id) return artifact;
    const resource = await app.readServerResource(
      { uri: active.uri, _meta: { 'openai/resource': { representation: 'blob' } } },
      { signal },
    );
    const content = hostResourceContent(resource, active.uri);
    const metadata = resourceMetadata.safeParse(content._meta?.['openai/resource']).data;
    const etag = metadata?.etag;
    if ((etag && etag === active.etag) || hostFile !== active) return artifact;
    const file = hostResourceFile(resource, active.uri, active.name);
    if (!etag || !active.etag) {
      const previous = localFiles.get(artifact.id);
      if (previous?.size === file.size) {
        const [oldBytes, newBytes] = await Promise.all([
          previous.arrayBuffer(),
          file.arrayBuffer(),
        ]);
        const latest = new Uint8Array(newBytes);
        if (new Uint8Array(oldBytes).every((byte, index) => byte === latest[index]))
          return artifact;
      }
    }
    const next = await openLocalFile(file, signal);
    if (signal.aborted || hostFile !== active) {
      releaseLocalFile(next);
      return artifact;
    }
    if (canApply?.() === false) {
      if (watch) watch.changed = true;
      releaseLocalFile(next);
      return artifact;
    }
    hostFile = {
      ...active,
      id: next.id,
      etag,
      writable: 'blob' in content && Boolean(metadata?.writable && etag),
      writeRevision: next.revision,
    };
    return next;
  } catch (error) {
    if (watch) watch.changed = true;
    throw error;
  }
}
let pendingSelection: Promise<unknown> = Promise.resolve();

async function updateSelection(
  name: 'artifact_select' | 'artifact_clear_selection',
  selection: Pick<Selection, 'artifactId' | 'revision'>,
) {
  if (selection.artifactId.startsWith('local-')) return false;
  const update = pendingSelection.catch(() => {}).then(() => tool(name, selection));
  pendingSelection = update;
  await update;
  return true;
}

export function select(selection: Selection) {
  return updateSelection('artifact_select', selection);
}

export function clearSelection(artifact: Artifact) {
  return updateSelection('artifact_clear_selection', {
    artifactId: artifact.id,
    revision: artifact.revision,
  });
}
export async function openLocalFile(file: File, signal: AbortSignal): Promise<Artifact> {
  const format = detectFormat(
    file.name,
    new Uint8Array(await file.slice(0, formatProbeSize(file.name)).arrayBuffer()),
    file.type,
  );
  signal.throwIfAborted();
  let mcap: McapInfo | undefined;
  if (format.kind === 'mcap') {
    mcap = await new Promise<McapInfo>((resolve, reject) => {
      const worker = new SummaryWorker();
      const finish = (error?: string, info?: McapInfo) => {
        clearTimeout(timer);
        worker.terminate();
        signal.removeEventListener('abort', cancel);
        if (error) reject(new Error(error));
        else resolve(info!);
      };
      const cancel = () => finish('MCAP loading cancelled.');
      const timer = setTimeout(() => finish('MCAP summary exceeded 20 seconds.'), 20000);
      signal.addEventListener('abort', cancel, { once: true });
      worker.onmessage = (event) => finish(event.data.error, event.data.info);
      worker.onerror = () => finish('MCAP summary worker unavailable.');
      worker.postMessage(file);
    });
  }
  signal.throwIfAborted();
  const artifact = {
    id: `local-${crypto.randomUUID()}`,
    path: file.name,
    name: file.name,
    size: file.size,
    modified: file.lastModified,
    revision: String(file.lastModified),
    format,
    mcap,
  };
  if (localFiles.size >= 128) localFiles.delete(localFiles.keys().next().value!);
  localFiles.set(artifact.id, file);
  return artifact;
}

export function releaseLocalFile(artifact: Artifact) {
  localFiles.delete(artifact.id);
}
export async function readBytes(
  a: Artifact,
  limit = previewLimit,
  prefix = false,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  if (!prefix && a.size > limit)
    throw new Error(
      `Preview limit is ${limit / 1024 / 1024} MiB. The file remains available for inspection.`,
    );
  return readRange(a, 0, Math.min(a.size, limit), signal);
}

export async function readRange(a: Artifact, offset: number, length: number, signal?: AbortSignal) {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset + length > a.size ||
    length > previewLimit
  )
    throw new Error('Invalid preview byte range.');
  signal?.throwIfAborted();
  if (length === 0) return new ArrayBuffer(0);
  const file = localFiles.get(a.id);
  if (file) {
    const bytes = await file.slice(offset, offset + length).arrayBuffer();
    signal?.throwIfAborted();
    if (bytes.byteLength !== length) throw new Error('File ended unexpectedly.');
    return bytes;
  }
  const result = new Uint8Array(length);
  for (let position = 0; position < length; position += 1024 * 1024) {
    signal?.throwIfAborted();
    const count = Math.min(1024 * 1024, length - position);
    const { data } = byteResponse.parse(
      await tool(
        'artifact_read',
        {
          artifactId: a.id,
          revision: a.revision,
          offset: offset + position,
          length: count,
        },
        signal,
      ),
    );
    const binary = atob(data);
    if (binary.length !== count) throw new Error('File ended unexpectedly.');
    for (let i = 0; i < count; i++) result[position + i] = binary.charCodeAt(i);
  }
  return result.buffer;
}
export async function mediaUrl(
  a: Artifact,
  signal?: AbortSignal,
): Promise<{ url: string; release: () => void }> {
  const local = localFiles.get(a.id);
  let blob: Blob;
  if (local) blob = local.slice(0, local.size, a.format.mime);
  else {
    // Let the browser spool the blob as it arrives. Only one bounded range crosses
    // the bridge at a time, including for media larger than the decoded-preview limit.
    let offset = 0;
    const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      async pull(controller) {
        signal?.throwIfAborted();
        if (offset === a.size) return controller.close();
        const length = Math.min(1024 * 1024, a.size - offset);
        const bytes = await readRange(a, offset, length, signal);
        controller.enqueue(new Uint8Array(bytes));
        offset += bytes.byteLength;
      },
    });
    blob = await new Response(stream, { headers: { 'Content-Type': a.format.mime } }).blob();
    signal?.throwIfAborted();
  }
  const url = URL.createObjectURL(blob);
  return { url, release: () => URL.revokeObjectURL(url) };
}

export async function convertedMediaUrl(a: Artifact, kind: 'audio' | 'video', signal: AbortSignal) {
  const bytes = new Uint8Array(await readBytes(a, 4 * 1024 * 1024, false, signal));
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32768)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  const { data } = byteResponse.parse(
    await tool('artifact_convert_media', { kind, data: btoa(binary) }, signal),
  );
  if (data.length > 4 * 1024 * 1024) throw new Error('Converted preview exceeds 3 MiB.');
  const blob = new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], {
    type: kind === 'video' ? 'video/mp4' : 'audio/ogg',
  });
  signal.throwIfAborted();
  return URL.createObjectURL(blob);
}

export async function openPath(path: string, signal?: AbortSignal): Promise<Artifact> {
  return artifactResponse.parse(await tool('artifact_open', { path }, signal)).artifact;
}

export async function readAsset(artifact: Artifact, path: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const source = artifact.id.startsWith('local-')
    ? hostFile?.id === artifact.id
      ? hostFile.assetPath
      : undefined
    : artifact.path;
  if (!source || /^(?:package|model):/i.test(path))
    throw new Error(`Open the containing folder or ZIP to load “${path}”.`);
  const dependency = await openPath(resolveAssetPath(source, path), signal);
  if (dependency.entries) throw new Error(`Asset is a folder: ${path}`);
  return readBytes(dependency, undefined, false, signal);
}

export async function cadDecoder(signal?: AbortSignal, kind = 'cad'): Promise<ArrayBuffer> {
  return (await readBundledBytes('artifact_cad_decoder', kind, signal)).slice(0);
}

export async function embeddedParserWorker(assetUrl: string, signal: AbortSignal): Promise<Worker> {
  // Vite emits the worker asset. The host bridge supplies its bytes inside the sandbox.
  const kind =
    /\/(advanced|extended-archive|cad|data|geometry|raster|structured)\.worker\.js$/.exec(
      assetUrl,
    )?.[1];
  if (!kind) throw new Error('Unknown parser worker.');
  const gzip = await readBundledBytes('artifact_parser_script', kind, signal);
  const stream = new Blob([gzip]).stream().pipeThrough(new DecompressionStream('gzip'));
  const script = await new Response(stream).arrayBuffer();
  signal.throwIfAborted();
  const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
  try {
    return new Worker(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function readBundledBytes(
  name: 'artifact_cad_decoder' | 'artifact_parser_script',
  kind: string,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  signal?.throwIfAborted();
  const key = `${name}/${kind}`;
  const cached = bundledBytes.get(key);
  if (cached) return cached;
  const readChunk = async (offset: number) => {
    signal?.throwIfAborted();
    const { data, total } = parserResponse.parse(await tool(name, { offset, kind }, signal));
    if (total > MAX_PARSER_BYTES) throw new Error('Parser exceeds size limit.');
    return { bytes: Uint8Array.from(atob(data), (character) => character.charCodeAt(0)), total };
  };
  const { bytes: first, total } = await readChunk(0);
  const stride = first.byteLength;
  if (!stride || stride > total) throw new Error('Incomplete parser download.');
  const bytes = new Uint8Array(total);
  bytes.set(first);
  for (let offset = stride; offset < total; offset += stride * 4) {
    const count = Math.min(4, Math.ceil((total - offset) / stride));
    await Promise.all(
      Array.from({ length: count }, async (_, index) => {
        const position = offset + index * stride;
        const chunk = await readChunk(position);
        if (chunk.total !== total || chunk.bytes.byteLength !== Math.min(stride, total - position))
          throw new Error('Incomplete parser download.');
        bytes.set(chunk.bytes, position);
      }),
    );
  }
  bundledBytes.set(key, bytes.buffer);
  return bytes.buffer;
}
