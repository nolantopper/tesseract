import { maxPreviewReadBytes, modelLimits, previewInputLimit } from '../../shared/preview-limits';
import { detectFormat, formatProbeSize } from '../../shared/formats';
import {
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import type { Artifact, AssetReader, ViewerProps } from '../../shared/types';
import type { ViewerContext } from '../../shared/view';
import { indexZip, readZipEntry, type ZipEntry } from '../../shared/zip';
import { editZipMember } from '../../shared/zip-member-edit';
import { packageAssetPaths, resolveAssetPath } from '../../shared/asset-path';
import {
  canDownloadArtifact,
  downloadArtifact,
  embeddedParserWorker,
  openLocalFile,
  openDependency,
  openPath,
  readBytes,
  readRange,
  releaseLocalFile,
} from '../backend';
import { resolveViewer } from '../registry';
import ArchiveWorker from './archive.worker?worker&inline';
import extendedArchiveWorkerUrl from './extended-archive.worker?worker&url';
import { Icon } from '../Icon';
import './container.css';

type ZipIndex = Awaited<ReturnType<typeof indexZip>>;
type ArchiveRequest =
  { data: ArrayBuffer; kind: string; name: string } | { data: ArrayBuffer; zipEntry: ZipEntry };
type ArchiveResponse = { error?: string; entries?: Record<string, Uint8Array>; data?: ArrayBuffer };
type Row = { path: string; directory: boolean; name?: string; source?: string };
type SelectedEntry = {
  path: string;
  artifact: Artifact;
  source: string;
  viewKey: string;
  readAsset: AssetReader;
};

async function runArchiveWorker(request: ArchiveRequest, signal: AbortSignal) {
  signal.throwIfAborted();
  const worker =
    'zipEntry' in request || request.kind === 'gz' || request.kind === 'tar'
      ? new ArchiveWorker()
      : await embeddedParserWorker(extendedArchiveWorkerUrl, signal);
  if (signal.aborted) {
    worker.terminate();
    signal.throwIfAborted();
  }
  return new Promise<ArchiveResponse>((resolve, reject) => {
    const finish = (error?: unknown, result?: ArchiveResponse) => {
      signal.removeEventListener('abort', cancel);
      worker.terminate();
      if (error) reject(error);
      else resolve(result!);
    };
    const cancel = () => finish(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    worker.onmessage = ({ data }: MessageEvent<ArchiveResponse>) => {
      if (data.error) finish(new Error(data.error));
      else finish(undefined, data);
    };
    worker.onerror = () => finish(new Error('Couldn’t read archive.'));
    worker.postMessage(request, [request.data]);
  });
}

const leafName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
function archiveRows(paths: Row[], folder: string, query: string) {
  const rows = new Map<string, Row>();
  const prefix = folder ? `${folder}/` : '';
  for (const row of paths) {
    if (query) {
      if (row.path.toLowerCase().includes(query)) rows.set(row.path, row);
      continue;
    }
    if (!row.path.startsWith(prefix)) continue;
    const split = row.path.indexOf('/', prefix.length);
    if (split === -1) rows.set(row.path, row);
    else {
      const path = row.path.slice(0, split);
      rows.set(path, { path, directory: true });
    }
  }
  return [...rows.values()].sort(
    (a, b) => Number(b.directory) - Number(a.directory) || a.path.localeCompare(b.path),
  );
}

export default function ContainerViewer({
  artifact,
  onContext,
  onContainerContext,
  onPreview,
  breadcrumbs = [],
  readAsset: _parentReadAsset,
  textEditor,
  ...viewerProps
}: ViewerProps) {
  const [zip, setZip] = useState<ZipIndex>();
  const [packedEntries, setPackedEntries] = useState<Record<string, Uint8Array>>();
  const [selected, setSelected] = useState<SelectedEntry>();
  const textContext = useRef<{
    file: Artifact;
    navigation?: Extract<ViewerContext, { kind: 'text' }>;
    excerpt?: string;
  }>(undefined);
  const childContext = useCallback(
    (context: ViewerContext | null) => {
      if (context?.kind !== 'text' || selected?.artifact.format.id !== 'text') {
        onContext?.(context);
        return;
      }
      const file = selected.artifact;
      const excerpt = textContext.current?.file === file ? textContext.current.excerpt : undefined;
      textContext.current = { file, navigation: context, excerpt };
      onContext?.({
        kind: 'container',
        entry: selected.path,
        entryFormat: file.format.id,
        textPreview: excerpt,
        textView: context,
      });
    },
    [selected, onContext],
  );
  const [zipPath, setZipPath] = useState('');
  const [folders, setFolders] = useState<Artifact[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [opening, setOpening] = useState(false);
  const [filter, setFilter] = useState('');
  const list = useRef<HTMLUListElement>(null);
  const pendingEntry = useRef<AbortController>(undefined);
  const requestedFocus = useRef<{ path?: string }>(undefined);
  const workspaceFolder = folders.at(-1) ?? (artifact.entries ? artifact : undefined);
  const nested = selected?.artifact.format.kind === 'container';
  const currentPath = workspaceFolder?.path ?? zipPath;
  const readArchive = (signal: AbortSignal) => (offset: number, length: number) =>
    readRange(artifact, offset, length, signal);

  useEffect(() => {
    if (artifact.entries) return;
    if ((artifact.depth ?? 0) >= 3) {
      setError('Archive nesting limit is 3.');
      return;
    }
    const abort = new AbortController();
    const { signal } = abort;
    const timeout = new Error('Archive preview timed out.');
    const timer = setTimeout(() => abort.abort(timeout), 20000);
    setLoading(true);
    const load = async () => {
      if (artifact.format.id === 'zip' || artifact.format.id === 'npz') {
        const index = await indexZip(artifact.size, (offset, length) =>
          readRange(artifact, offset, length, signal),
        );
        if (!signal.aborted) setZip(index);
      } else {
        const bytes = await readBytes(artifact, undefined, false, signal);
        const result = await runArchiveWorker(
          { data: bytes, kind: artifact.format.id, name: artifact.name },
          signal,
        );
        if (!signal.aborted) setPackedEntries(result.entries);
      }
    };
    void load()
      .catch((e: unknown) => {
        if (!signal.aborted || signal.reason === timeout)
          setError(e instanceof Error ? e.message : 'Couldn’t read archive.');
      })
      .finally(() => {
        clearTimeout(timer);
        if (!signal.aborted || signal.reason === timeout) setLoading(false);
      });
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [artifact]);

  useEffect(
    () => () => {
      pendingEntry.current?.abort();
      pendingEntry.current = undefined;
    },
    [],
  );
  useEffect(() => {
    const file = selected?.artifact;
    return () => {
      if (file) releaseLocalFile(file);
    };
  }, [selected]);
  useEffect(() => {
    if (!onContext || ['model', 'mcap', 'container'].includes(selected?.artifact.format.kind ?? ''))
      return;
    const context = {
      kind: 'container' as const,
      entry: selected?.path,
      entryFormat: selected?.artifact.format.id,
      textView:
        textContext.current?.file === selected?.artifact
          ? textContext.current?.navigation
          : undefined,
    };
    onContext(context);
    if (selected?.artifact.format.id !== 'text') return;
    const abort = new AbortController();
    void readBytes(selected.artifact, 4096, true, abort.signal)
      .then((bytes) => {
        if (abort.signal.aborted) return;
        const textPreview = new TextDecoder('utf-8', { fatal: true }).decode(bytes, {
          stream: bytes.byteLength < selected.artifact.size,
        });
        const navigation =
          textContext.current?.file === selected.artifact
            ? textContext.current.navigation
            : undefined;
        textContext.current = { file: selected.artifact, navigation, excerpt: textPreview };
        onContext({ ...context, textPreview, textView: navigation });
      })
      .catch(() => {});
    return () => abort.abort();
  }, [selected, onContext]);

  const contents = useMemo<Row[]>(
    () =>
      zip
        ? [...zip.entries.values()]
        : Object.keys(packedEntries ?? {}).map((source) => ({
            path: source
              .split('/')
              .filter((part) => part && part !== '.')
              .join('/'),
            directory: false,
            source,
          })),
    [zip, packedEntries],
  );
  const rows = workspaceFolder?.entries ?? contents;
  const query = filter.trim().toLowerCase();
  const visibleRows: Row[] =
    workspaceFolder?.entries?.filter(({ name }) => name.toLowerCase().includes(query)) ??
    archiveRows(contents, zipPath, query);
  const folderPath = workspaceFolder ? folders.map(({ name }) => name).join('/') : zipPath;
  const rowPath = (row: Row) =>
    workspaceFolder ? [folderPath, row.name].filter(Boolean).join('/') : row.path;
  const canGoUp = Boolean(selected || folders.length || zipPath || breadcrumbs.length);
  useLayoutEffect(() => {
    if (nested || loading || (!workspaceFolder && !zip && !packedEntries)) return;
    const entries = [];
    let characters = 0;
    for (const row of visibleRows.slice(0, 100)) {
      const path = rowPath(row);
      if (!path || path.length > 4096) continue;
      characters += path.length;
      if (characters > 16000) break;
      entries.push({ path, directory: row.directory });
    }
    onContainerContext?.({
      kind: workspaceFolder ? 'folder' : 'archive',
      folder: folderPath,
      filter,
      entries,
      entryCount: visibleRows.length,
      canGoUp,
      selected: selected && selected.path.length <= 4096 ? selected.path : undefined,
    });
  });

  useLayoutEffect(() => {
    const focus = requestedFocus.current;
    if (!focus) return;
    requestedFocus.current = undefined;
    const buttons = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('button') ?? []);
    const row = buttons.find((button) => button.dataset.path === focus.path) ?? buttons[0];
    row?.focus();
  }, [currentPath, selected]);

  const clearSelection = () => {
    pendingEntry.current?.abort();
    pendingEntry.current = undefined;
    setOpening(false);
    setSelected(undefined);
    onPreview?.(artifact);
    setError('');
    setFilter('');
  };
  const showFolder = (index: number) => {
    if (textEditor?.dirty) return;
    const source = selected?.source;
    const segments = (selected ? selected.source.split('/').slice(0, -1).join('/') : zipPath)
      .split('/')
      .filter(Boolean);
    clearSelection();
    if (workspaceFolder) {
      requestedFocus.current = { path: folders[index]?.path ?? source };
      setFolders(folders.slice(0, index));
    } else {
      requestedFocus.current = {
        path: index === segments.length && source ? source : segments.slice(0, index + 1).join('/'),
      };
      setZipPath(segments.slice(0, index).join('/'));
    }
  };
  const folderNames = workspaceFolder
    ? [artifact.name, ...folders.map((folder) => folder.name)]
    : [
        leafName(artifact.name),
        ...(selected ? selected.source.split('/').slice(0, -1) : zipPath.split('/')).filter(
          Boolean,
        ),
      ];
  const folderCrumbs = folderNames.map((name, index) => ({
    name,
    navigate: () => showFolder(index),
  }));
  const trail = [...breadcrumbs, ...folderCrumbs];
  if (selected) trail.push({ name: leafName(selected.source), navigate: undefined });

  const readEntry = async (path: string, signal: AbortSignal, limit?: number) => {
    const row = contents.find((row) => row.path === path && !row.directory);
    if (!row) throw new Error(`Missing asset: ${path}`);
    if (zip) {
      const entry = zip.entries.get(path)!;
      const data = await readZipEntry(entry, readArchive(signal), limit ?? maxPreviewReadBytes);
      const bytes = (await runArchiveWorker({ data, zipEntry: entry }, signal)).data!;
      const allowed =
        limit ??
        previewInputLimit(
          detectFormat(
            path,
            new Uint8Array(bytes, 0, Math.min(bytes.byteLength, formatProbeSize(path))),
          ),
        );
      if (bytes.byteLength > allowed)
        throw new Error(`ZIP entry exceeds the ${allowed / 1024 / 1024} MiB preview limit.`);
      return bytes;
    }
    signal.throwIfAborted();
    return Uint8Array.from(packedEntries![row.source ?? path]).buffer;
  };

  const assetReader = (source: string, child: Artifact): AssetReader => {
    const limit = previewInputLimit(child.format);
    const cache = new Map<string, Promise<ArrayBuffer>>();
    let bytes = 0;
    return async (reference: string, signal: AbortSignal): Promise<ArrayBuffer> => {
      signal.throwIfAborted();
      const packagePaths = packageAssetPaths(reference);
      let path: string;
      let dependency: Artifact | undefined;
      if (workspaceFolder) {
        if (packagePaths) {
          const candidates = await Promise.allSettled(
            packagePaths.map((path) => openDependency(`${artifact.path}/${path}`, signal)),
          );
          signal.throwIfAborted();
          const found = candidates.flatMap((result) =>
            result.status === 'fulfilled' && !result.value.entries ? [result.value] : [],
          );
          if (found.length !== 1)
            throw new Error(
              `${found.length ? 'Ambiguous' : 'Missing'} package asset: ${reference}`,
            );
          dependency = found[0];
          path = dependency.path;
        } else {
          path = resolveAssetPath(source, reference);
          dependency = await openDependency(path, signal);
        }
        if (dependency.entries) throw new Error(`Asset is a folder: ${reference}`);
      } else if (packagePaths) {
        const found = packagePaths.filter((path) =>
          contents.some((row) => row.path === path && !row.directory),
        );
        if (found.length !== 1)
          throw new Error(`${found.length ? 'Ambiguous' : 'Missing'} package asset: ${reference}`);
        path = found[0];
      } else path = resolveAssetPath(source, reference);
      let pending = cache.get(path);
      if (!pending) {
        const size =
          dependency?.size ??
          zip?.entries.get(path)?.size ??
          packedEntries?.[contents.find((row) => row.path === path)?.source ?? path]?.byteLength;
        if (size === undefined) throw new Error(`Missing asset: ${reference}`);
        if (cache.size >= modelLimits.assets || size > modelLimits.assetBytes - bytes)
          throw new Error('Model assets exceed the 256 MiB or 512 file preview limit.');
        bytes += size;
        pending = (
          dependency ? readBytes(dependency, limit, false, signal) : readEntry(path, signal, limit)
        ).catch((error) => {
          cache.delete(path);
          bytes -= size;
          throw error;
        });
        cache.set(path, pending);
      }
      const data = await pending;
      signal.throwIfAborted();
      // The parser can transfer ownership to a worker without detaching the cached copy.
      return data.slice(0);
    };
  };

  const choose = async (row: Row, beforeOpen?: () => void, commandSignal?: AbortSignal) => {
    if (textEditor?.dirty) return;
    pendingEntry.current?.abort();
    const abort = new AbortController();
    pendingEntry.current = abort;
    const signal = commandSignal ? AbortSignal.any([abort.signal, commandSignal]) : abort.signal;
    const timeout = new Error('File preview timed out.');
    const timer = setTimeout(() => abort.abort(timeout), 20000);
    setError('');
    setOpening(true);
    let temporaryFile: Artifact | undefined;
    try {
      const { path, directory } = row;
      if (directory) {
        const folder = workspaceFolder ? await openPath(path, signal) : undefined;
        signal.throwIfAborted();
        beforeOpen?.();
        clearSelection();
        requestedFocus.current = {};
        if (folder) setFolders((ancestors) => [...ancestors, folder]);
        else setZipPath(path);
        return;
      }
      let child: Artifact;
      if (workspaceFolder) {
        child = await openPath(path, signal);
      } else {
        const bytes = await readEntry(path, signal);
        signal.throwIfAborted();
        child = await openLocalFile(new File([bytes], path), signal);
        temporaryFile = child;
        child.depth = (artifact.depth ?? 0) + 1;
      }
      signal.throwIfAborted();
      beforeOpen?.();
      const readAsset = assetReader(path, child);
      onPreview?.(child, readAsset);
      setSelected({
        path: workspaceFolder
          ? [...folders.map((folder) => folder.name), child.name].join('/')
          : path,
        artifact: child,
        source: path,
        viewKey: `${child.id}:${child.revision}`,
        readAsset,
      });
      temporaryFile = undefined;
    } catch (e) {
      if (!signal.aborted || signal.reason === timeout)
        setError(e instanceof Error ? e.message : 'Couldn’t open file.');
      if (beforeOpen) throw e;
    } finally {
      if (temporaryFile) releaseLocalFile(temporaryFile);
      clearTimeout(timer);
      if (pendingEntry.current === abort) {
        pendingEntry.current = undefined;
        setOpening(false);
      }
    }
  };
  const handled = useRef<string>(undefined);
  const changeContainer = useEffectEvent(async (command: NonNullable<ViewerProps['command']>) => {
    if (command.action.kind !== 'container_view' || command.signal?.aborted) return;
    const { action, id, signal } = command;
    const done = (message: string) => viewerProps.onCommandResult?.(id, message);
    try {
      if (action.filter !== undefined) {
        setFilter(action.filter);
        done('Filtered entries.');
        return;
      }
      if (textEditor?.dirty || textEditor?.busy || opening)
        throw new Error('Wait for the current file operation.');
      if (action.open !== undefined) {
        const path = action.open;
        const entry = workspaceFolder
          ? rows.find((row) => rowPath(row) === path)
          : contents.find((row) => row.path === path) ||
            (contents.some((row) => row.path.startsWith(path + '/'))
              ? { path, directory: true }
              : undefined);
        if (!entry) throw new Error('Choose an entry in this archive or folder.');
        // Complete the live command before the file handoff replaces its view session.
        await choose(entry, () => done('Opened entry.'), signal);
        return;
      }
      let go: (() => void) | undefined;
      if (action.navigate === 'root') go = breadcrumbs[0]?.navigate ?? (() => showFolder(0));
      else if (selected || folderNames.length > 1)
        go = () => showFolder(folderNames.length - (selected ? 1 : 2));
      else go = breadcrumbs.at(-1)?.navigate;
      if (!go) throw new Error('This browser is already at its root.');
      done('Changed folder.');
      go();
    } catch (error) {
      if (!signal?.aborted)
        viewerProps.onCommandResult?.(
          id,
          error instanceof Error ? error.message : 'Couldn’t navigate entries.',
          true,
        );
    }
  });
  const command = viewerProps.command;
  useEffect(() => {
    if (
      nested ||
      !command ||
      command.action.kind !== 'container_view' ||
      handled.current === command.id
    )
      return;
    handled.current = command.id;
    void changeContainer(command);
  }, [nested, command]);
  const navigate = (event: KeyboardEvent<HTMLUListElement>) => {
    if (!(event.target instanceof HTMLButtonElement)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
    const index = buttons.indexOf(event.target);
    const next = {
      ArrowUp: Math.max(0, index - 1),
      ArrowDown: Math.min(buttons.length - 1, index + 1),
      Home: 0,
      End: buttons.length - 1,
    }[event.key];
    if (next !== undefined) buttons[next]?.focus();
    else if (event.key === 'ArrowRight' && event.target.dataset.directory) event.target.click();
    else if (event.key === 'ArrowLeft' && (selected || folderNames.length > 1))
      showFolder(folderNames.length - (selected ? 1 : 2));
    else return;
    event.preventDefault();
  };
  const Viewer = selected && resolveViewer(selected.artifact.format);
  const saveEntry = async () => {
    if (!selected) return;
    try {
      const { artifact: file } = selected;
      const bytes = await readBytes(file);
      await downloadArtifact(leafName(selected.source), file.format.mime, bytes);
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Couldn’t save an entry copy.');
    }
  };
  const entry = selected && zip?.entries.get(selected.source);
  const memberEditor =
    textEditor &&
    selected?.artifact.format.id === 'text' &&
    /\.(zip|cbz)$/i.test(artifact.name) &&
    zip?.simpleDirectory &&
    entry &&
    !(entry.flags & 9) &&
    (entry.method === 0 || entry.method === 8)
      ? {
          ...textEditor,
          save: async (bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal) => {
            const source = await readBytes(artifact, undefined, false, signal);
            const updated = await editZipMember(source, selected.source, 'replace', bytes);
            const child = await openLocalFile(new File([bytes], selected.source), signal);
            try {
              if (child.format.id !== selected.artifact.format.id)
                throw new Error('The edit changed the file format.');
              child.depth = selected.artifact.depth;
              await textEditor.save(updated, signal, child);
              setSelected({ ...selected, artifact: child });
            } catch (error) {
              releaseLocalFile(child);
              throw error;
            }
          },
        }
      : undefined;

  return (
    <div
      className="container-view"
      aria-busy={!artifact.entries && (loading || (!zip && !packedEntries && !error))}
    >
      <div className="container-layout" data-nested={nested || undefined}>
        <aside className="file-list" aria-label="Files" hidden={nested}>
          <ul ref={list} className="file-entries" onKeyDown={navigate}>
            {visibleRows.map((row) => {
              const active = !row.directory && selected?.source === row.path;
              const label = row.name ?? (query ? row.path : leafName(row.path));
              return (
                <li key={row.path}>
                  <button
                    type="button"
                    aria-pressed={row.directory ? undefined : active}
                    data-path={row.path}
                    data-directory={row.directory || undefined}
                    disabled={textEditor?.dirty}
                    title={row.path}
                    onClick={() => void choose(row)}
                  >
                    <Icon name={row.directory ? 'folder' : 'file'} />
                    <span>{label}</span>
                    {active && <Icon name="check" />}
                  </button>
                </li>
              );
            })}
          </ul>
          {loading && (
            <p className="preview-note" role="status">
              Reading archive…
            </p>
          )}
          {error && <p role="alert">{error}</p>}
          {!loading && !error && !visibleRows.length && (
            <p className="preview-note">{query ? 'No matching files' : 'No files'}</p>
          )}
          {!nested && (
            <nav className="file-breadcrumbs" aria-label="Folder location">
              {trail.map(({ name, navigate }, index) => (
                <span key={index}>
                  {index > 0 && <Icon name="chevron" />}
                  {index === trail.length - 1 ? (
                    <span title={name} aria-current="location">
                      {name}
                    </span>
                  ) : (
                    <button
                      type="button"
                      title={name}
                      onClick={navigate}
                      disabled={textEditor?.dirty}
                    >
                      <span>{name}</span>
                    </button>
                  )}
                </span>
              ))}
            </nav>
          )}
          <div className="file-filter">
            <Icon name="search" />
            <input
              type="search"
              aria-label="Filter entries"
              placeholder="Filter files"
              value={filter}
              maxLength={256}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown' && list.current?.querySelector('button')) {
                  list.current.querySelector('button')?.focus();
                  e.preventDefault();
                }
              }}
            />
            {!workspaceFolder && selected && canDownloadArtifact() && (
              <button
                type="button"
                className="icon-button"
                aria-label="Save entry copy"
                title="Save entry copy"
                disabled={opening}
                onClick={() => void saveEntry()}
              >
                <Icon name="download" />
              </button>
            )}
          </div>
        </aside>
        <div className="file-preview">
          {selected && Viewer ? (
            <Suspense
              fallback={
                <div className="empty" role="status">
                  Loading preview…
                </div>
              }
            >
              <Viewer
                key={selected.viewKey}
                artifact={selected.artifact}
                onContext={childContext}
                onContainerContext={onContainerContext}
                onPreview={onPreview}
                {...viewerProps}
                textEditor={memberEditor}
                readAsset={selected.readAsset}
                breadcrumbs={[...breadcrumbs, ...folderCrumbs]}
              />
            </Suspense>
          ) : (
            !loading &&
            !error &&
            rows.length > 0 && (
              <div className="empty" role={opening ? 'status' : undefined}>
                {opening ? 'Opening file…' : 'Select a file'}
              </div>
            )
          )}
        </div>
      </div>
    </div>
  );
}
