import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createRoot } from 'react-dom/client';
import type { Artifact, AssetReader, Selection } from '../shared/types';
import {
  assistantName,
  artifactChangedEvent,
  artifactRefreshDelay,
  cancelHostFile,
  canEditPickedXml,
  canRefreshArtifact,
  canRetryHostFile,
  canSaveFile,
  clearSelection,
  connect,
  hasPendingArtifactUpdate,
  openDroppedFile,
  openLocalFile,
  openPickedFile,
  readAsset,
  releaseLocalFile,
  retryHostFile,
  saveTextFile,
  select,
  state,
  toggleFullscreen,
} from './backend';
import { resolveViewer } from './registry';
import { Icon } from './Icon';
import { useSharedView } from './view-session';
import { useFileDraft } from './file-draft';
import { modelSourceRoot } from './text-source';
import './style.css';

const TextViewer = lazy(() => import('./viewers/TextViewer'));

class PreviewBoundary extends Component<{ children: ReactNode }, { error?: string }> {
  state: { error?: string } = {};
  static getDerivedStateFromError(error: Error) {
    return { error: error.message };
  }
  render() {
    return this.state.error ? (
      <div className="empty" role="alert">
        {this.state.error}
      </div>
    ) : (
      this.props.children
    );
  }
}
function Viewer() {
  const [artifact, setArtifact] = useState<Artifact>();
  const [modelTab, setModelTab] = useState(0);
  const [activePreview, setActivePreview] = useState<{
    owner: Artifact;
    artifact: Artifact;
    readAsset?: AssetReader;
  }>();
  const selectedPreview = activePreview?.owner === artifact ? activePreview : undefined;
  const originalPreview = selectedPreview?.artifact ?? artifact;
  const draftViewport = useRef<HTMLDivElement>(null);
  const [textDirty, setTextDirty] = useState(false);
  const textDirtyRef = useRef(false);
  const flushTextDraft = useRef<(signal: AbortSignal) => Promise<void>>(undefined);
  const registerTextFlush = useCallback((flush: (signal: AbortSignal) => Promise<void>) => {
    flushTextDraft.current = flush;
    return () => {
      if (flushTextDraft.current === flush) flushTextDraft.current = undefined;
    };
  }, []);
  const setTextDraft = useCallback((dirty: boolean) => {
    textDirtyRef.current = dirty;
    setTextDirty(dirty);
  }, []);
  const savedTextPreview = useRef<{ artifact: Artifact; key: string }>(undefined);
  const [xmlSourceArtifact, setXmlSourceArtifact] = useState<Artifact>();
  const {
    draft,
    controls,
    pending: editing,
  } = useFileDraft(artifact, originalPreview, draftViewport, textDirtyRef, setArtifact);
  const reviewingDraft = Boolean(draft || textDirty);
  const activeArtifact = draft?.preview ?? originalPreview;
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [filePicker, setFilePicker] = useState<{ nativePicker?: true }>();
  const [openingFile, setOpeningFile] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [canFullscreen, setCanFullscreen] = useState(false);
  const [saveCopy, setSaveCopy] = useState<{ artifact: Artifact; run: () => Promise<void> }>();
  const [saving, setSaving] = useState<Artifact>();
  const input = useRef<HTMLInputElement>(null);
  const referenceInput = useRef<HTMLInputElement>(null);
  const pendingFile = useRef<AbortController | null>(null);
  const showingXmlSource =
    !!artifact && activeArtifact === artifact && xmlSourceArtifact === artifact;
  const openXmlSource = useCallback(
    (file: Artifact) => {
      if (controls.hasFileDraft() || openingFile)
        throw new Error('Finish the open file operation before opening XML source.');
      if (file !== artifact || !modelSourceRoot(file.format.id))
        throw new Error('Open a URDF or MuJoCo file in its own Tesseract tab.');
      setXmlSourceArtifact(file);
    },
    [artifact, controls, openingFile],
  );
  const { addToChat, reference, recordSelection, viewerProps } = useSharedView(
    activeArtifact,
    setMessage,
    setError,
    controls,
    openXmlSource,
    showingXmlSource,
  );
  const onPreview = useCallback(
    (current: Artifact, readAsset?: AssetReader) => {
      if (artifact) setActivePreview({ owner: artifact, artifact: current, readAsset });
    },
    [artifact],
  );
  const allowFileSwitch = () => {
    if (textDirtyRef.current || controls.blocksFileSwitch()) {
      setError(
        textDirtyRef.current
          ? 'Save or revert your text changes before opening another file.'
          : `Ask ${assistantName()} to finish or discard the open edit before opening another file.`,
      );
      return false;
    }
    return true;
  };
  const allowHostFileSwitch = useEffectEvent(allowFileSwitch);
  const openFile = async (load: (signal: AbortSignal) => Promise<Artifact | undefined>) => {
    if (!allowFileSwitch()) return;
    pendingFile.current?.abort();
    const controller = new AbortController();
    pendingFile.current = controller;
    setError('');
    setOpeningFile(true);
    try {
      const next = await load(controller.signal);
      if (!next) return;
      if (controller.signal.aborted || !allowFileSwitch()) releaseLocalFile(next);
      else {
        cancelHostFile();
        setXmlSourceArtifact(undefined);
        setModelTab((tab) => tab + 1);
        setArtifact(next);
      }
    } catch (error) {
      if (!controller.signal.aborted)
        setError(error instanceof Error ? error.message : 'Couldn’t open file.');
    } finally {
      if (!controller.signal.aborted) setOpeningFile(false);
    }
  };
  const copyReference = async () => {
    if (!reference) return;
    try {
      await navigator.clipboard.writeText(reference);
      setMessage('Reference copied');
    } catch {
      referenceInput.current?.focus();
      referenceInput.current?.select();
    }
  };
  useEffect(() => {
    const showArtifact = (a: Artifact, savedFrom?: string) => {
      pendingFile.current?.abort();
      setOpeningFile(false);
      setXmlSourceArtifact(undefined);
      if (!savedFrom) setModelTab((tab) => tab + 1);
      setArtifact(a);
      setError('');
    };
    connect(
      showArtifact,
      (theme) => {
        document.documentElement.dataset.theme = theme;
      },
      setError,
      setFilePicker,
      (fullscreen, available) => {
        setIsFullscreen(fullscreen);
        setCanFullscreen(available);
      },
      () => allowHostFileSwitch(),
      async (signal) => await flushTextDraft.current?.(signal),
    ).catch((e) => setError(e.message));
    return () => {
      pendingFile.current?.abort();
    };
  }, []);
  useEffect(() => {
    // Leave the original revision in place during review so a conflict keeps the draft available.
    if (!artifact || reviewingDraft || !canRefreshArtifact(artifact)) return;
    const controller = new AbortController();
    let checking = false;
    let queued = false;
    let timer: number | undefined;
    const schedule = () => {
      clearTimeout(timer);
      const delay = artifactRefreshDelay(artifact);
      if (delay !== undefined && !controller.signal.aborted)
        timer = window.setTimeout(() => {
          if (artifactRefreshDelay(artifact) !== undefined) void check();
        }, delay);
    };
    const check = async () => {
      if (controller.signal.aborted || document.hidden || textDirtyRef.current) return;
      if (checking) {
        queued = true;
        return;
      }
      clearTimeout(timer);
      checking = true;
      try {
        const next = await state(artifact, controller.signal, () => !textDirtyRef.current);
        if (!controller.signal.aborted && !textDirtyRef.current)
          setArtifact((current) =>
            current !== artifact || (current.id === next.id && current.revision === next.revision)
              ? current
              : next,
          );
      } catch (error) {
        if (!controller.signal.aborted && !artifact.id.startsWith('local-'))
          setError((error as Error).message);
      } finally {
        checking = false;
        if (queued) {
          queued = false;
          void check();
        } else schedule();
      }
    };
    window.addEventListener(artifactChangedEvent, check);
    document.addEventListener('visibilitychange', check);
    if (hasPendingArtifactUpdate(artifact)) void check();
    else schedule();
    return () => {
      clearTimeout(timer);
      controller.abort();
      window.removeEventListener(artifactChangedEvent, check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [artifact, reviewingDraft]);
  const fullscreen = useCallback(() => {
    if (!canFullscreen) return;
    toggleFullscreen()
      .then(setIsFullscreen)
      .catch((e) => setError(e.message));
  }, [canFullscreen]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape' && isFullscreen && canFullscreen) {
        e.preventDefault();
        e.stopPropagation();
        fullscreen();
        return;
      }
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.target instanceof HTMLElement && e.target.isContentEditable) return;
      if (e.key.toLowerCase() === 'f') fullscreen();
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [fullscreen, isFullscreen, canFullscreen]);
  useEffect(() => {
    setMessage('');
  }, [activeArtifact?.id, activeArtifact?.revision]);
  useEffect(
    () => () => {
      if (artifact) releaseLocalFile(artifact);
    },
    [artifact],
  );
  const onSelect = useCallback(
    (selection: Selection) => {
      recordSelection(selection);
      void select(selection).catch((e) => setError(e.message));
    },
    [recordSelection],
  );
  const onDeselect = useCallback(
    (opened: Artifact) => {
      recordSelection(undefined);
      void clearSelection(opened).catch((e) => setError(e.message));
    },
    [recordSelection],
  );
  const onSaveCopy = useCallback(
    (run?: () => Promise<void>) => {
      setSaveCopy((previous) =>
        run && activeArtifact
          ? { artifact: activeArtifact, run }
          : previous?.artifact === activeArtifact
            ? undefined
            : previous,
      );
    },
    [activeArtifact],
  );
  const exportModel = async () => {
    if (!saveCopy || saveCopy.artifact !== activeArtifact || saving === activeArtifact) return;
    setSaving(activeArtifact);
    try {
      await saveCopy.run();
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Couldn’t save model.');
    } finally {
      setSaving((current) => (current === activeArtifact ? undefined : current));
    }
  };
  const readSelectedAsset = selectedPreview?.readAsset;
  const resolveDraftAsset = useMemo<AssetReader | undefined>(
    () =>
      draft
        ? (readSelectedAsset ?? ((path, signal) => readAsset(draft.source, path, signal)))
        : undefined,
    [draft, readSelectedAsset],
  );
  const renderFile = (renderedArtifact: Artifact, reviewing = false) => {
    const Renderer = resolveViewer(renderedArtifact.format);
    if (!Renderer) return null;
    const preserved = savedTextPreview.current;
    const key =
      renderedArtifact.format.kind === 'model' && !showingXmlSource
        ? `model-${modelTab}`
        : preserved?.artifact === renderedArtifact
          ? preserved.key
          : `${renderedArtifact.id}-${renderedArtifact.revision}`;
    const textEditor =
      !reviewing &&
      (canSaveFile(renderedArtifact) || (showingXmlSource && canEditPickedXml(renderedArtifact)))
        ? {
            dirty: textDirty,
            busy: openingFile || editing || Boolean(draft),
            setDirty: setTextDraft,
            registerFlush: registerTextFlush,
            save: async (
              bytes: Uint8Array<ArrayBuffer>,
              signal: AbortSignal,
              member?: Artifact,
            ) => {
              const previous = savedTextPreview.current;
              const target = previous?.key === key ? previous.artifact : renderedArtifact;
              const saved = await saveTextFile(target, bytes, signal);
              savedTextPreview.current = { artifact: saved, key };
              setXmlSourceArtifact((current) => (current === target ? saved : current));
              setActivePreview(member ? { owner: saved, artifact: member } : undefined);
              setArtifact(saved);
            },
          }
        : undefined;
    return (
      <PreviewBoundary key={key}>
        <Suspense
          fallback={
            <div className="empty" role="status">
              Loading preview…
            </div>
          }
        >
          {!reviewing && showingXmlSource ? (
            <div className="model-source-view">
              <div className="model-source-content">
                <TextViewer
                  artifact={renderedArtifact}
                  onSelect={onSelect}
                  textEditor={textEditor}
                  autoFocus
                  {...viewerProps}
                />
              </div>
              <div className="model-source-actions">
                <button
                  type="button"
                  disabled={openingFile || editing || textDirty}
                  onClick={() => setXmlSourceArtifact(undefined)}
                >
                  Preview model
                </button>
              </div>
            </div>
          ) : (
            <Renderer
              artifact={renderedArtifact}
              onSelect={onSelect}
              onDeselect={onDeselect}
              onSaveCopy={onSaveCopy}
              onPreview={reviewing ? undefined : onPreview}
              textEditor={textEditor}
              readAsset={reviewing ? resolveDraftAsset : undefined}
              {...((reviewing || !draft) && viewerProps)}
            />
          )}
        </Suspense>
      </PreviewBoundary>
    );
  };
  let preview: ReactNode;
  if (artifact) {
    preview = renderFile(artifact);
  } else if (!openingFile && (filePicker || error)) {
    preview = (
      <div className="file-drop">
        <span className="file-drop-icon">
          <Icon name="file" />
        </span>
        <button
          type="button"
          className="primary-button"
          onClick={() => {
            if (filePicker?.nativePicker) void openFile(openPickedFile);
            else input.current?.click();
          }}
        >
          Open file
        </button>
        <span>or drop a file here</span>
      </div>
    );
  } else if (!openingFile) {
    preview = (
      <div className="empty" role="status">
        Waiting for file…
      </div>
    );
  }
  return (
    <main
      className="viewer"
      aria-label={artifact?.name ?? 'Tesseract'}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) event.preventDefault();
      }}
      onDrop={(event) => {
        const file = event.dataTransfer.files[0];
        if (!file) return;
        event.preventDefault();
        void openFile((signal) =>
          openDroppedFile(file, signal, filePicker && Boolean(filePicker.nativePicker)),
        );
      }}
    >
      <input
        ref={input}
        hidden
        type="file"
        aria-label="Choose a file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) void openFile((signal) => openLocalFile(file, signal));
        }}
      />
      {reference && (
        <div className="view-reference">
          <input ref={referenceInput} aria-label="View reference" value={reference} readOnly />
          <button type="button" onClick={() => void copyReference()}>
            Copy reference
          </button>
        </div>
      )}
      {error && (
        <div className="error" role="alert">
          <span>{error}</span>
          {canRetryHostFile() && !reviewingDraft && !editing && (
            <button
              onClick={() => {
                setError('');
                void retryHostFile();
              }}
            >
              Retry file
            </button>
          )}
          <button
            className="icon-button"
            aria-label="Dismiss error"
            title="Dismiss error"
            onClick={() => setError('')}
          >
            <Icon name="close" />
          </button>
        </div>
      )}
      <section
        className="viewport"
        aria-label="Artifact preview"
        onClickCapture={(event) => {
          // Chromium handles fullscreen on the preceding clicks, before dblclick.
          if (event.target instanceof HTMLVideoElement && event.detail > 0) event.preventDefault();
        }}
        onDoubleClick={(event) => {
          if (
            activeArtifact?.format.kind === 'model' ||
            activeArtifact?.format.kind === 'mcap' ||
            openingFile
          )
            return;
          if (
            event.target instanceof Element &&
            event.target.closest('button, input, textarea, select, summary, a, [role="button"]')
          )
            return;
          void addToChat();
        }}
      >
        {artifact?.format.kind === 'model' ? (
          <div className="preview-body" ref={draftViewport}>
            {draft ? renderFile(draft.preview, true) : preview}
          </div>
        ) : (
          <>
            {(!draft || draft.source !== artifact) && (
              <div className="preview-body" hidden={Boolean(draft)}>
                {preview}
              </div>
            )}
            {draft && (
              <div className="preview-body" ref={draftViewport}>
                {renderFile(draft.preview, true)}
              </div>
            )}
          </>
        )}
        {(canFullscreen || (!draft && saveCopy && saveCopy.artifact === activeArtifact)) && (
          <div className="preview-actions" role="group" aria-label="Preview actions">
            {saveCopy && saveCopy.artifact === activeArtifact && !draft && (
              <button
                type="button"
                className="icon-button"
                aria-label="Save copy"
                title="Save copy"
                disabled={saving === activeArtifact || openingFile}
                onClick={() => void exportModel()}
              >
                <Icon name="download" />
              </button>
            )}
            {canFullscreen && (
              <button
                type="button"
                className="icon-button"
                aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
                title={`${isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'} (F)`}
                onClick={fullscreen}
              >
                <Icon name={isFullscreen ? 'collapse' : 'expand'} />
              </button>
            )}
          </div>
        )}
        {openingFile && (
          <div className="opening-file">
            <span role="status">Opening file…</span>
            <button
              type="button"
              onClick={() => {
                pendingFile.current?.abort();
                setOpeningFile(false);
                setFilePicker((picker) => picker ?? {});
              }}
            >
              Cancel
            </button>
          </div>
        )}
      </section>
      {artifact && message && (
        <footer>
          <span className="status" role="status">
            {message}
          </span>
        </footer>
      )}
    </main>
  );
}
if (window.parent !== window) {
  const root = createRoot(document.getElementById('root')!);
  window.addEventListener('tesseract-teardown', () => root.unmount(), { once: true });
  root.render(<Viewer />);
}
