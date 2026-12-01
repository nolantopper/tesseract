import { useEffect, useLayoutEffect, useMemo, useState, type CSSProperties } from 'react';
import type { Selection, ViewerProps } from '../../shared/types';
import { embeddedParserWorker, readBytes } from '../backend';
import { Icon } from '../Icon';
import { lastIndexAtOrBefore, recordingRange, recordingTimestamp } from './playback-view';
import { usePreviewCommand } from './preview-command';
import { ArrayView } from './ArrayView';
import { ReadonlyTextPreview } from './TextViewControls';
import dataWorkerUrl from './data.worker?worker&url';

function formatTime(nanoseconds: bigint, showTenths: boolean) {
  const seconds = Number(nanoseconds / 100_000_000n) / 10;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  const label = showTenths ? remainder.toFixed(1) : String(Math.floor(remainder));
  return `${minutes}:${label.padStart(showTenths ? 4 : 2, '0')}`;
}

export default function DataViewer({
  artifact,
  onSelect,
  onShareTime,
  onContext,
  command,
  onCommandResult,
}: ViewerProps) {
  const [messages, setMessages] = useState<
    {
      topic?: string;
      timestampNs?: string;
      channelId?: number;
      value?: unknown;
      message?: unknown;
    }[]
  >([]);
  const [index, setIndex] = useState(0),
    [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(false);
  const [range, setRange] = useState<{ startNs: string; endNs: string }>();
  const times = useMemo(
    () => messages.map(({ timestampNs }) => BigInt(timestampNs ?? '0')),
    [messages],
  );
  const start = times[0] ?? 0n;
  const end = times.at(-1) ?? start;
  const first = range ? times.findIndex((time) => time >= BigInt(range.startNs)) : 0;
  const last = range ? lastIndexAtOrBefore(times, BigInt(range.endNs)) : times.length - 1;
  useEffect(() => {
    if (!playing) return;
    const next = index < last ? index + 1 : loop && first < last ? first : undefined;
    if (next === undefined) {
      setPlaying(false);
      return;
    }
    const timer = setTimeout(() => setIndex(next), 500);
    return () => clearTimeout(timer);
  }, [playing, index, first, last, loop]);
  const [text, setText] = useState(''),
    [error, setError] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    const { signal } = abort;
    let worker: Worker | undefined;
    setText('');
    setError('');
    setMessages([]);
    setIndex(0);
    setPlaying(false);
    setLoop(false);
    setRange(undefined);
    const stop = () => {
      abort.abort();
      clearTimeout(timer);
      worker?.terminate();
    };
    const timer = setTimeout(() => {
      stop();
      setError('Data inspection exceeded 20 seconds.');
    }, 20000);
    async function inspect() {
      const data = await readBytes(artifact, undefined, false, signal);
      signal.throwIfAborted();
      const parser = await embeddedParserWorker(dataWorkerUrl, signal);
      if (signal.aborted) {
        parser.terminate();
        return;
      }
      worker = parser;
      parser.onmessage = (event) => {
        stop();
        setText(event.data.text ?? '');
        setMessages(event.data.messages ?? []);
        setError(event.data.error ?? '');
      };
      parser.onerror = () => {
        stop();
        setError('Data worker unavailable.');
      };
      parser.postMessage({ data, kind: artifact.format.id }, [data]);
    }
    void inspect().catch((error) => {
      if (!signal.aborted) {
        stop();
        setError(error.message);
      }
    });
    return stop;
  }, [artifact]);
  const message = messages[index];
  useLayoutEffect(() => {
    if (artifact.format.id !== 'bag' || error || !message?.timestampNs) return;
    onContext?.({
      kind: 'bag',
      topic: message.topic && message.topic.length <= 1024 ? message.topic : undefined,
      timestampNs: message.timestampNs,
      startNs: String(start),
      endNs: String(end),
      index,
      messageCount: times.length,
      playing,
      loop,
      range,
    });
  }, [
    artifact.format.id,
    error,
    message,
    start,
    end,
    index,
    times.length,
    playing,
    loop,
    range,
    onContext,
  ]);
  usePreviewCommand(command, onCommandResult, 'playback', (action) => {
    if (!message?.timestampNs) throw new Error('No decoded messages are available.');
    const nextRange =
      action.range === undefined
        ? range
        : action.range
          ? recordingRange(action.range, start)
          : undefined;
    const lower = BigInt(nextRange?.startNs ?? start);
    const upper = BigInt(nextRange?.endNs ?? end);
    if (lower < start || upper > end || (nextRange && lower >= upper))
      throw new Error('Choose a playback range inside the decoded messages.');
    const firstIndex = times.findIndex((time) => time >= lower);
    const lastIndex = lastIndexAtOrBefore(times, upper);
    if (firstIndex < 0 || firstIndex > lastIndex)
      throw new Error('No decoded messages in this range.');
    let next = index >= firstIndex && index <= lastIndex ? index : firstIndex;
    if (action.seek !== undefined) {
      const time = recordingTimestamp(action.seek, start);
      if (time < lower || time > upper) throw new Error('Seek time is outside the decoded range.');
      next = lastIndexAtOrBefore(times, time);
      if (next < firstIndex) next = firstIndex;
    }
    if (action.step) {
      next += action.step === 'next' ? 1 : -1;
      if (next < firstIndex || next > lastIndex)
        throw new Error('No adjacent message in this range.');
    }
    if (action.playing && firstIndex === lastIndex)
      throw new Error('Playback requires more than one message.');
    if (action.playing && next === lastIndex && action.seek === undefined) next = firstIndex;
    if (action.range !== undefined) setRange(nextRange);
    if (action.loop !== undefined) setLoop(action.loop);
    if (
      action.playing !== undefined ||
      action.step ||
      action.seek !== undefined ||
      action.range !== undefined
    )
      setPlaying(action.playing ?? false);
    setIndex(next);
    return 'Updated recording playback.';
  });
  if (error)
    return (
      <div className="empty" role="alert">
        {error}
      </div>
    );
  if (!text)
    return (
      <div className="empty" role="status">
        Loading data…
      </div>
    );
  if (!message) {
    if (['npy', 'netcdf', 'hdf5'].includes(artifact.format.id))
      return <ArrayView {...{ artifact, text, command, onContext, onCommandResult }} />;
    return (
      <ReadonlyTextPreview
        label="Data preview"
        {...{ text, command, onContext, onCommandResult }}
      />
    );
  }

  const togglePlayback = () => {
    if (!playing && index >= last) setIndex(first);
    setPlaying(!playing);
  };
  const progress = (100 * (index - first)) / Math.max(1, last - first);
  const duration = end - start;
  const elapsed = BigInt(message.timestampNs ?? start) - start;
  const showTenths = duration < 10_000_000_000n;
  const timeLabel =
    duration > 0 && elapsed >= 0 && elapsed <= duration
      ? `${formatTime(elapsed, showTenths)} / ${formatTime(duration, showTenths)}`
      : `${index + 1} / ${messages.length}`;
  const shareMessage = () => {
    if (!message.timestampNs) return;
    const selection: Selection = {
      artifactId: artifact.id,
      revision: artifact.revision,
      path: artifact.path,
      kind: 'time',
      timestampNs: message.timestampNs,
      channelId: message.channelId,
    };
    if (artifact.format.kind === 'mcap') onSelect(selection);
    onShareTime?.(selection);
  };
  return (
    <div className="text-view">
      <div className="message-player">
        <div className="preview-note" title={message.topic}>
          <code>{message.topic}</code>
        </div>
        <pre
          className="raw-preview"
          tabIndex={0}
          aria-label="Decoded message"
          aria-keyshortcuts="Enter"
          onDoubleClick={(event) => {
            event.stopPropagation();
            shareMessage();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') shareMessage();
          }}
        >
          {JSON.stringify(message, null, 2)}
        </pre>
        <div className="message-controls" role="group" aria-label="Message controls">
          <input
            type="range"
            aria-label="Message preview index"
            aria-valuetext={`Message ${index + 1} of ${messages.length}`}
            min={first}
            max={last}
            value={index}
            disabled={first >= last}
            style={{ '--progress': `${progress}%` } as CSSProperties}
            onChange={(event) => {
              setPlaying(false);
              setIndex(Number(event.target.value));
            }}
          />
          <button
            type="button"
            className="icon-button"
            disabled={first >= last}
            aria-label={playing ? 'Pause preview' : 'Play preview'}
            title={playing ? 'Pause preview' : 'Play preview (2 messages/s)'}
            onClick={togglePlayback}
          >
            <Icon name={playing ? 'pause' : 'play'} />
          </button>
          <span className="playback-time" title={`Message ${index + 1} of ${messages.length}`}>
            {timeLabel}
          </span>
        </div>
      </div>
    </div>
  );
}
