import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { ViewerProps } from '../../shared/types';
import { binaryWindowLimit } from '../../shared/view';
import { readRange } from '../backend';
import { Icon } from '../Icon';
import { usePreviewCommand } from './preview-command';

const hex = (value: number) => value.toString(16).padStart(2, '0');
const address = (offset: number) => offset.toString(16).padStart(8, '0');
type ByteWindow = { offset: number; length: number; bytes: Uint8Array };

export default function BinaryViewer({
  artifact,
  onContext,
  command,
  onCommandResult,
}: ViewerProps) {
  const [view, setView] = useState<ByteWindow>();
  const [offsetText, setOffsetText] = useState('0x0');
  const [lengthText, setLengthText] = useState(String(binaryWindowLimit));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [copyStatus, setCopyStatus] = useState('');
  const [selectedHex, setSelectedHex] = useState<string>();
  const request = useRef<AbortController>(undefined);

  async function load(offset: number, length: number, signal?: AbortSignal) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= Math.max(1, artifact.size))
      throw new Error('That offset is outside the file.');
    if (!Number.isSafeInteger(length) || length < 1 || length > binaryWindowLimit)
      throw new Error('Display between 1 and 512 bytes.');
    request.current?.abort();
    const latest = new AbortController();
    request.current = latest;
    const active = signal ? AbortSignal.any([latest.signal, signal]) : latest.signal;
    setLoading(true);
    setError('');
    setCopyStatus('');
    setSelectedHex(undefined);
    try {
      const bytes = new Uint8Array(
        await readRange(artifact, offset, Math.min(length, artifact.size - offset), active),
      );
      active.throwIfAborted();
      setView({ offset, length, bytes });
      setOffsetText('0x' + offset.toString(16));
      setLengthText(String(length));
    } finally {
      if (request.current === latest) {
        request.current = undefined;
        setLoading(false);
      }
    }
  }
  const start = useEffectEvent(() => {
    void load(0, binaryWindowLimit).catch((error) => {
      if (error?.name !== 'AbortError') setError(error.message);
    });
  });
  useEffect(() => {
    start();
    return () => {
      request.current?.abort();
      request.current = undefined;
    };
  }, [artifact]);
  useLayoutEffect(() => {
    if (view)
      onContext?.({
        kind: 'binary',
        offset: view.offset,
        length: view.bytes.length,
        size: artifact.size,
      });
  }, [artifact.size, view, onContext]);
  usePreviewCommand(command, onCommandResult, 'binary_view', async (action, signal) => {
    await load(
      action.offset ?? view?.offset ?? 0,
      action.length ?? view?.length ?? binaryWindowLimit,
      signal,
    );
    return 'Updated byte range.';
  });

  const apply = (offset: number, length: number) => {
    void load(offset, length).catch((error) => {
      if (error?.name !== 'AbortError') setError(error.message);
    });
  };
  const go = () => {
    if (loading) return;
    const input = offsetText.trim();
    apply(/^(?:0x[a-f0-9]+|\d+)$/i.test(input) ? Number(input) : NaN, Number(lengthText));
  };
  const copy = async () => {
    if (!view?.bytes.length) return;
    const text = Array.from(view.bytes, hex).join(' ');
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus('Copied hex bytes.');
    } catch {
      setSelectedHex(text);
      setCopyStatus('Copy the selected hex bytes.');
    }
  };
  const dump =
    view &&
    Array.from({ length: Math.ceil(view.bytes.length / 16) }, (_, row) => {
      const index = row * 16;
      return (
        address(view.offset + index) +
        '  ' +
        Array.from(view.bytes.subarray(index, index + 16), hex).join(' ')
      );
    }).join('\n');
  const disabled = loading || !view?.bytes.length;

  return (
    <div className="text-view">
      <div
        className="text-view-controls binary-controls"
        role="group"
        aria-label="Binary controls"
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || !(event.target instanceof HTMLInputElement)) return;
          event.preventDefault();
          go();
        }}
      >
        <input
          aria-label="Byte offset"
          title="Decimal or hexadecimal byte offset"
          placeholder="Offset"
          value={offsetText}
          onChange={(event) => setOffsetText(event.currentTarget.value)}
        />
        <input
          type="number"
          min={1}
          max={binaryWindowLimit}
          aria-label="Byte length"
          title="Byte length"
          value={lengthText}
          onChange={(event) => setLengthText(event.currentTarget.value)}
        />
        <button type="button" disabled={loading} onClick={go}>
          Go
        </button>
        <button
          type="button"
          className="icon-button previous"
          aria-label="Previous bytes"
          title="Previous bytes"
          disabled={disabled || !view?.offset}
          onClick={() => view && apply(Math.max(0, view.offset - view.length), view.length)}
        >
          <Icon name="chevron" />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Next bytes"
          title="Next bytes"
          disabled={disabled || !view || view.offset + view.bytes.length >= artifact.size}
          onClick={() => view && apply(view.offset + view.bytes.length, view.length)}
        >
          <Icon name="chevron" />
        </button>
        <button type="button" disabled={!view?.bytes.length || loading} onClick={() => void copy()}>
          Copy hex
        </button>
      </div>
      {copyStatus && (
        <p className="preview-note" aria-live="polite">
          {copyStatus}
        </p>
      )}
      {selectedHex && (
        <input
          aria-label="Hex bytes"
          value={selectedHex}
          readOnly
          autoFocus
          onFocus={(event) => event.currentTarget.select()}
        />
      )}
      {error && (
        <p
          className="preview-note"
          role={view ? undefined : 'alert'}
          aria-live={view ? 'polite' : undefined}
        >
          {error}
        </p>
      )}
      {view ? (
        <>
          <p className="preview-note">
            {view.bytes.length
              ? '0x' +
                address(view.offset) +
                '–0x' +
                address(view.offset + view.bytes.length - 1) +
                ' · ' +
                view.bytes.length +
                ' bytes'
              : 'Empty file'}
          </p>
          <pre className="raw-preview" tabIndex={0} aria-label="Binary preview" aria-busy={loading}>
            {dump}
          </pre>
        </>
      ) : (
        loading && (
          <div className="empty" role="status">
            Loading preview…
          </div>
        )
      )}
    </div>
  );
}
