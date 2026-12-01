import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Artifact } from '../shared/types';
import {
  canDownloadArtifact,
  canSaveHostFile,
  confirmHostFileWriteAccess,
  downloadArtifact,
  openLocalFile,
  readBytes,
  releaseLocalFile,
  saveHostFile,
} from './backend';
import { hostPreviewLimit } from './host-file';

export type PrepareDraft = (
  file: Artifact,
  signal: AbortSignal,
  original: Artifact,
) => Promise<ArrayBuffer>;
export type DraftDecision = 'save' | 'copy' | 'discard';
type DraftStatus = 'loading' | 'ready' | 'error';

interface Draft {
  owner: Artifact;
  source: Artifact;
  preview: Artifact;
  autoSave: boolean;
}

export interface DraftControls {
  hasTextDraft: () => boolean;
  hasFileDraft: () => boolean;
  stage: (
    file: Artifact,
    prepare: PrepareDraft,
    signal?: AbortSignal,
    previewOnly?: boolean,
  ) => Promise<unknown>;
  finish: (file: Artifact, decision: DraftDecision, signal?: AbortSignal) => Promise<unknown>;
  review: (file: Artifact) =>
    | {
        status: DraftStatus;
        autoSave: boolean;
        canSave: boolean;
        canCopy: boolean;
        source: Artifact;
      }
    | undefined;
}

export function useFileDraft(
  owner: Artifact | undefined,
  source: Artifact | undefined,
  viewport: RefObject<HTMLElement | null>,
  textDirty: RefObject<boolean>,
) {
  const [pending, setPending] = useState(false);
  const [stored, setDraft] = useState<Draft>();
  const draft = stored?.owner === owner && stored?.source === source ? stored : undefined;
  const [rendered, setRendered] = useState<{ draft: Draft; status: DraftStatus }>();
  const status = rendered && rendered.draft === draft ? rendered.status : 'loading';
  const operation = useRef<AbortController>(undefined);
  const savedDraft = useRef<Draft>(undefined);
  const active = useRef({ owner, source, draft, status });
  useLayoutEffect(() => {
    active.current = { owner, source, draft, status };
  }, [owner, source, draft, status]);
  useLayoutEffect(() => () => operation.current?.abort(), [owner, source]);
  useEffect(
    () => () => {
      if (stored) releaseLocalFile(stored.preview);
    },
    [stored],
  );
  useEffect(() => {
    if (stored && !draft) setDraft(undefined);
  }, [stored, draft]);
  useEffect(() => {
    const element = viewport.current;
    if (!draft || !element) return;
    const check = () => {
      const status = element.querySelector('[role="alert"]')
        ? 'error'
        : !element.firstElementChild ||
            element.querySelector(
              '[aria-busy="true"], .empty[role="status"], .overlay[role="status"], .preview-note[role="status"]',
            )
          ? 'loading'
          : 'ready';
      setRendered((previous) =>
        previous?.draft === draft && previous.status === status ? previous : { draft, status },
      );
    };
    const observer = new MutationObserver(check);
    observer.observe(element, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['aria-busy', 'role'],
    });
    check();
    return () => observer.disconnect();
  }, [draft, viewport]);

  const controls = useMemo<DraftControls>(() => {
    function begin(signal?: AbortSignal) {
      if (textDirty.current) throw new Error('Wait for text changes in the viewer to autosave.');
      if (operation.current) throw new Error('A file edit is already in progress.');
      const controller = new AbortController();
      const stopped = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(120_000),
        ...(signal ? [signal] : []),
      ]);
      stopped.throwIfAborted();
      operation.current = controller;
      setPending(true);
      return stopped;
    }
    function end() {
      operation.current = undefined;
      setPending(false);
    }
    function verify(file: Artifact, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const current = active.current;
      if ((current.draft?.preview ?? current.source) !== file)
        throw new Error('The open file changed. Read it again before editing.');
      if (current.draft && current.draft === savedDraft.current)
        throw new Error('Wait for the saved file to open.');
      return current;
    }
    return {
      hasTextDraft: () => textDirty.current,
      hasFileDraft: () => Boolean(active.current.draft || operation.current),
      async stage(file, prepare, signal, previewOnly) {
        const { owner, source } = verify(file);
        if (!owner || !source || file.entries) throw new Error('Open a file to edit.');
        const stopped = begin(signal);
        try {
          const bytes = await prepare(file, stopped, source);
          verify(file, stopped);
          if (bytes.byteLength > hostPreviewLimit) throw new Error('Edit limit is 64 MiB.');
          const writable = await confirmHostFileWriteAccess(source, stopped);
          verify(file, stopped);
          const preview = await openLocalFile(new File([bytes], source.name), stopped);
          try {
            const current = verify(file, stopped);
            if (preview.format.id !== source.format.id)
              throw new Error('The edit changed the file format.');
            const autoSave =
              writable &&
              (previewOnly === undefined ? (current.draft?.autoSave ?? true) : !previewOnly);
            const next = { owner, source, preview, autoSave };
            active.current = { ...current, draft: next, status: 'loading' };
            setDraft(next);
            return {
              status: 'staged',
              name: preview.name,
              size: preview.size,
              ...(autoSave && { autoSave }),
            };
          } catch (error) {
            releaseLocalFile(preview);
            throw error;
          }
        } finally {
          end();
        }
      },
      async finish(file, decision, signal) {
        const current = verify(file, signal);
        const { draft, status } = current;
        if (!draft) throw new Error('No file edit is staged.');
        const stopped = begin(signal);
        try {
          if (decision === 'discard') {
            active.current = { ...current, draft: undefined, status: 'loading' };
            setDraft(undefined);
            return { status: 'discarded' };
          }
          if (status !== 'ready')
            throw new Error('Wait for the edited preview to load successfully.');
          const bytes = await readBytes(draft.preview, hostPreviewLimit, false, stopped);
          verify(file, stopped);
          if (decision === 'copy') {
            await downloadArtifact(draft.source.name, draft.preview.format.mime, bytes);
            return { status: 'copied' };
          }
          if (!canSaveHostFile(draft.source))
            throw new Error('Open the original in a writable Codex file tab or save a copy.');
          const closeDraft = () => {
            if (savedDraft.current === draft) savedDraft.current = undefined;
            if (active.current.draft === draft) {
              active.current = { ...active.current, draft: undefined, status: 'loading' };
              setDraft((current) => (current === draft ? undefined : current));
            }
          };
          // Keep displaying the edited model until the host publishes the saved revision.
          const keepPreview = draft.owner === draft.source && draft.preview.format.kind === 'model';
          const result = await saveHostFile(
            draft.source,
            bytes,
            stopped,
            keepPreview ? closeDraft : undefined,
          );
          if (keepPreview) savedDraft.current = draft;
          else closeDraft();
          return result;
        } finally {
          end();
        }
      },
      review(file) {
        const { draft, status } = active.current;
        if (draft?.preview !== file) return;
        return {
          status,
          autoSave: draft.autoSave,
          canSave: canSaveHostFile(draft.source),
          canCopy: canDownloadArtifact(),
          source: draft.source,
        };
      },
    };
  }, [textDirty]);
  return { draft, controls, status, pending };
}
