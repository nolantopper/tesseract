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
  type ComponentProps,
  type ReactNode,
} from 'react';
import { createRoot } from 'react-dom/client';
import type { Artifact, AssetReader, Selection } from '../shared/types';
import {
  artifactChangedEvent,
  artifactRefreshDelay,
  cancelHostFile,
  canRefreshArtifact,
  canRetryHostFile,
  canSaveHostFile,
  clearSelection,
  connect,
  hasPendingArtifactUpdate,
  HostFileConflictError,
  fileSaveEvent,
  openLocalFile,
  readAsset,
  releaseLocalFile,
  retryHostFile,
  saveTextHostFile,
  select,
  state,
  toggleFullscreen,
  type FileSaveStatus,
} from './backend';
import { resolveViewer } from './registry';
import { Icon } from './Icon';
import { SaveStatus } from './SaveStatus';
import { useSharedView } from './view-session';
import { useFileDraft, type DraftDecision } from './file-draft';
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
  const [fileWrite, setFileWrite] = useState<FileSaveStatus>();
  const setTextDraft = useCallback((dirty: boolean) => {
    textDirtyRef.current = dirty;
    if (dirty) setFileWrite(undefined);
    setTextDirty(dirty);
  }, []);
  const savedTextPreview = useRef<{ artifact: Artifact; key: string }>(undefined);
  const [xmlSourceArtifact, setXmlSourceArtifact] = useState<Artifact>();
  const {
    draft,
    controls,
    status: draftStatus,
    pending: editing,
  } = useFileDraft(artifact, originalPreview, draftViewport, textDirtyRef);
  const reviewingDraft = Boolean(draft || textDirty);
  const activeArtifact = draft?.preview ?? originalPreview;
  const [error, setError] = useState('');
  const [failedAutosave, setFailedAutosave] = useState<{
    preview: Artifact;
    message: string;
    conflict: boolean;
  }>();
  const attemptedAutosave = useRef<Artifact>(undefined);
  const [message, setMessage] = useState('');
  const [filePicker, setFilePicker] = useState(false);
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
    if (textDirtyRef.current || controls.hasFileDraft()) {
      setError(
        textDirtyRef.current
          ? 'Save or revert your text changes before opening another file.'
          : 'Finish or discard the open edit before opening another file.',
      );
      return false;
    }
    return true;
  };
  const allowHostFileSwitch = useEffectEvent(allowFileSwitch);
  const openFile = async (file: File) => {
    if (!allowFileSwitch()) return;
    pendingFile.current?.abort();
    const controller = new AbortController();
    pendingFile.current = controller;
    setError('');
    setOpeningFile(true);
    try {
      const next = await openLocalFile(file, controller.signal);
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
      setFileWrite((current) =>
        current?.state === 'saved' && current.artifact.id === savedFrom
          ? { ...current, artifact: a }
          : undefined,
      );
      setError('');
    };
    const showFileWrite = (event: Event) => {
      const write = (event as CustomEvent<FileSaveStatus>).detail;
      setFileWrite((current) =>
        write.state === 'saving' || write.operation === current?.operation ? write : current,
      );
    };
    window.addEventListener(fileSaveEvent, showFileWrite);
    connect(
      showArtifact,
      (theme) => {
        document.documentElement.dataset.theme = theme;
      },
      setError,
      () => setFilePicker(true),
      (fullscreen, available) => {
        setIsFullscreen(fullscreen);
        setCanFullscreen(available);
      },
      () => allowHostFileSwitch(),
      async (signal) => await flushTextDraft.current?.(signal),
    ).catch((e) => setError(e.message));
    return () => {
      window.removeEventListener(fileSaveEvent, showFileWrite);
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
  const review = draft && controls.review(draft.preview);
  const previewFailed = draft?.autoSave && draftStatus === 'error';
  const currentWrite = fileWrite?.artifact === artifact ? fileWrite : undefined;
  const autosaveFailure = failedAutosave?.preview === draft?.preview ? failedAutosave : undefined;
  const writeFailure = draft
    ? autosaveFailure?.message
    : currentWrite?.state === 'error'
      ? currentWrite.message
      : undefined;
  let saveStatus: ComponentProps<typeof SaveStatus> = {};
  if (draft?.autoSave) {
    if (previewFailed) saveStatus = { state: 'error', label: 'Edited preview failed' };
    else if (writeFailure) saveStatus = { state: 'error' };
    else if (draftStatus === 'loading') saveStatus = { state: 'pending', label: 'Loading edit…' };
    else saveStatus = { state: 'saving' };
  } else if (!draft && editing) {
    saveStatus = { state: 'pending', label: 'Preparing edit…' };
  } else if (!draft && currentWrite) {
    saveStatus = { state: currentWrite.state };
  }
  const finishDraft = async (decision: DraftDecision) => {
    if (!draft) return;
    setError('');
    if (decision !== 'copy') setFailedAutosave(undefined);
    if (decision === 'discard')
      setFileWrite((current) => (current?.state === 'error' ? undefined : current));
    try {
      await controls.finish(draft.preview, decision);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Couldn’t finish the edit.';
      if (draft.autoSave && decision !== 'copy')
        setFailedAutosave({
          preview: draft.preview,
          message,
          conflict: error instanceof HostFileConflictError,
        });
      else setError(message);
    }
  };
  const autosaveDraft = useEffectEvent(() => void finishDraft('save'));
  useEffect(() => {
    if (
      !draft?.autoSave ||
      editing ||
      draftStatus !== 'ready' ||
      attemptedAutosave.current === draft.preview
    )
      return;
    attemptedAutosave.current = draft.preview;
    autosaveDraft();
  }, [draft, draftStatus, editing]);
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
      !reviewing && canSaveHostFile(renderedArtifact)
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
              const saved = await saveTextHostFile(target, bytes, signal);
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
        <button type="button" className="primary-button" onClick={() => input.current?.click()}>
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
        void openFile(file);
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
          if (file) void openFile(file);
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
        {artifact && (
          <div
            className="file-autosave"
            role="group"
            aria-label="Autosave file edit"
            data-error={saveStatus.state === 'error' || undefined}
          >
            <SaveStatus {...saveStatus} />
            {saveStatus.state === 'error' && (
              <>
                {writeFailure && <span role="alert">{writeFailure}</span>}
                <div className="file-autosave-actions">
                  {draft && writeFailure && !previewFailed && !autosaveFailure?.conflict && (
                    <button
                      type="button"
                      disabled={editing}
                      onClick={() => void finishDraft('save')}
                    >
                      Retry
                    </button>
                  )}
                  {draft && writeFailure && !previewFailed && review?.canCopy && (
                    <button
                      type="button"
                      disabled={editing || draftStatus !== 'ready'}
                      onClick={() => void finishDraft('copy')}
                    >
                      Save copy
                    </button>
                  )}
                  {draft ? (
                    <button
                      type="button"
                      disabled={editing}
                      onClick={() => void finishDraft('discard')}
                    >
                      Close preview
                    </button>
                  ) : (
                    <button type="button" onClick={() => setFileWrite(undefined)}>
                      Dismiss
                    </button>
                  )}
                </div>
              </>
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
                setFilePicker(true);
              }}
            >
              Cancel
            </button>
          </div>
        )}
      </section>
      {draft && !draft.autoSave && (
        <div className="draft-controls" role="group" aria-label="Review file edit">
          <span role="status">
            {editing
              ? 'Applying edit…'
              : draftStatus === 'loading'
                ? 'Loading draft…'
                : draftStatus === 'error'
                  ? 'Draft preview failed'
                  : 'Unsaved edit'}
          </span>
          <button type="button" disabled={editing} onClick={() => void finishDraft('discard')}>
            Discard
          </button>
          {review?.canCopy && (
            <button
              type="button"
              className={review.canSave ? undefined : 'primary-button'}
              disabled={editing || draftStatus !== 'ready'}
              onClick={() => void finishDraft('copy')}
            >
              Save copy
            </button>
          )}
          {review?.canSave && (
            <button
              type="button"
              className="primary-button"
              title="Save to the original file"
              disabled={editing || draftStatus !== 'ready'}
              onClick={() => void finishDraft('save')}
            >
              Save
            </button>
          )}
        </div>
      )}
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
