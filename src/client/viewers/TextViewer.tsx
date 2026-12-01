import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { Artifact, ViewerProps } from '../../shared/types';
import {
  canDownloadArtifact,
  downloadArtifact,
  HostFileConflictError,
  readBytes,
} from '../backend';
import { SaveStatus } from '../SaveStatus';
import { decodeTextSource, encodeTextSource, textLimit } from '../text-source';

const autosaveDelay = 700;

function TextEditor({
  source,
  editor,
  artifact,
}: {
  source: ReturnType<typeof decodeTextSource>;
  editor: NonNullable<ViewerProps['textEditor']>;
  artifact: Artifact;
}) {
  const [typed, setTyped] = useState(source.text);
  const [saved, setSaved] = useState(source.text);
  const [error, setError] = useState<{ message: string; conflict?: boolean }>();
  const [saving, setSaving] = useState(false);
  const [composing, setComposing] = useState(false);
  const [hasSaved, setHasSaved] = useState(false);
  const latest = useRef(source.text);
  const written = useRef(source.text);
  const operation = useRef<{ controller: AbortController; result: Promise<boolean> }>(undefined);
  const { setDirty, registerFlush } = editor;
  const dirty = typed !== saved;

  useEffect(
    () => () => {
      operation.current?.controller.abort();
      setDirty(false);
    },
    [setDirty],
  );

  const save = (closing?: AbortSignal): Promise<boolean> => {
    if (operation.current) return operation.current.result;
    if (latest.current === written.current || composing || editor.busy)
      return Promise.resolve(false);
    const controller = new AbortController();
    const signal = closing ? AbortSignal.any([controller.signal, closing]) : controller.signal;
    const snapshot = latest.current;
    setSaving(true);
    setError(undefined);
    const result = Promise.resolve().then(async () => {
      try {
        await editor.save(encodeTextSource(snapshot, source), signal);
        if (signal.aborted) return false;
        written.current = snapshot;
        setSaved(snapshot);
        setHasSaved(true);
        setDirty(latest.current !== snapshot);
        return true;
      } catch (error) {
        if (!signal.aborted) {
          const conflict = error instanceof HostFileConflictError;
          setError({
            message: conflict
              ? 'The file changed. Your edits are still here.'
              : error instanceof Error
                ? error.message
                : 'Couldn’t save text.',
            conflict,
          });
          setDirty(latest.current !== written.current);
        }
        return false;
      } finally {
        operation.current = undefined;
        if (!controller.signal.aborted) setSaving(false);
      }
    });
    operation.current = { controller, result };
    return result;
  };
  const saveCurrent = useEffectEvent(save);
  const flush = useEffectEvent(async (signal: AbortSignal) => {
    while (operation.current || latest.current !== written.current) {
      signal.throwIfAborted();
      if (error) throw new Error(error.message);
      if (!(await saveCurrent(signal))) throw new Error('Couldn’t save text before closing.');
    }
  });
  useEffect(() => registerFlush((signal) => flush(signal)), [registerFlush]);
  const autosave = useEffectEvent(() => void save());
  useEffect(() => {
    if (!dirty || saving || composing || error || editor.busy) return;
    const timer = window.setTimeout(() => autosave(), autosaveDelay);
    return () => window.clearTimeout(timer);
  }, [typed, dirty, saving, composing, error, editor.busy]);

  const saveCopy = async () => {
    try {
      const bytes = encodeTextSource(latest.current, source);
      await downloadArtifact(artifact.name, artifact.format.mime, bytes.buffer);
    } catch (error) {
      setError((current) => ({
        ...current,
        message: error instanceof Error ? error.message : 'Couldn’t save a copy.',
      }));
    }
  };

  return (
    <div className="text-view text-view-editable">
      <textarea
        className="raw-preview text-editor"
        aria-label="File text"
        autoCapitalize="off"
        autoComplete="off"
        spellCheck={false}
        readOnly={editor.busy}
        rows={1}
        value={typed}
        onChange={(event) => {
          const next = event.target.value;
          latest.current = next;
          setTyped(next);
          setDirty(next !== saved || Boolean(operation.current));
        }}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onBlur={() => {
          if (!error) void save();
        }}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
            event.preventDefault();
            if (!error?.conflict) void save();
          }
        }}
      />
      {error ? (
        <div className="draft-controls">
          <span role="alert">{error.message}</span>
          {dirty && !error.conflict && (
            <button type="button" disabled={editor.busy} onClick={() => void save()}>
              Retry
            </button>
          )}
          {dirty && canDownloadArtifact() && (
            <button type="button" onClick={() => void saveCopy()}>
              Save copy
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              latest.current = saved;
              setTyped(saved);
              setError(undefined);
              setDirty(false);
            }}
          >
            {dirty ? 'Revert unsaved changes' : 'Dismiss'}
          </button>
        </div>
      ) : (
        <SaveStatus
          state={saving ? 'saving' : dirty ? 'pending' : hasSaved ? 'saved' : undefined}
        />
      )}
    </div>
  );
}

export default function TextViewer({ artifact: current, textEditor }: ViewerProps) {
  // The preview key changes on external revisions, but stays stable for its own writes.
  const artifact = useRef(current).current;
  const binary = artifact.format.kind === 'unknown';
  const limit = binary ? 512 : textLimit;
  const canType = Boolean(textEditor) && artifact.format.id === 'text' && artifact.size <= limit;
  const [text, setText] = useState<string>();
  const [source, setSource] = useState<ReturnType<typeof decodeTextSource>>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setText(undefined);
    setSource(undefined);
    setError('');
    readBytes(artifact, limit, true, controller.signal)
      .then((bytes) => {
        if (controller.signal.aborted) return;
        if (binary) {
          const head = new Uint8Array(bytes);
          setText(
            Array.from(
              { length: Math.ceil(head.length / 16) },
              (_, i) =>
                `${(i * 16).toString(16).padStart(8, '0')}  ${[...head.slice(i * 16, i * 16 + 16)].map((x) => x.toString(16).padStart(2, '0')).join(' ')}`,
            ).join('\n'),
          );
        } else {
          const decoded = new TextDecoder().decode(bytes);
          if (canType) {
            try {
              const source = decodeTextSource(bytes);
              setSource(source);
              setText(source.text);
              return;
            } catch {
              // Keep the preview available for legacy encodings or mixed line endings.
            }
          }
          if (artifact.name.endsWith('.json') && artifact.size <= limit) {
            try {
              setText(JSON.stringify(JSON.parse(decoded), null, 2));
            } catch {
              setText(decoded);
            }
          } else setText(decoded);
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [artifact, binary, canType, limit]);
  if (error)
    return (
      <div className="empty" role="alert">
        {error}
      </div>
    );
  if (text === undefined)
    return (
      <div className="empty" role="status">
        Loading preview…
      </div>
    );
  if (source && textEditor)
    return <TextEditor source={source} editor={textEditor} artifact={artifact} />;
  if (!artifact.size) return <div className="empty">Empty file</div>;
  return (
    <div className="text-view">
      {(binary || artifact.size > limit) && (
        <div className="preview-note">
          {binary
            ? artifact.size > limit
              ? 'Binary preview · First 512 bytes'
              : 'Binary preview'
            : 'First 256 KiB'}
        </div>
      )}
      <pre
        className="raw-preview"
        tabIndex={0}
        aria-label={binary ? 'Binary preview' : 'Text preview'}
      >
        {text}
      </pre>
    </div>
  );
}
