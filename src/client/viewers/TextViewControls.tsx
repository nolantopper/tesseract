import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { ViewerProps } from '../../shared/types';
import type { ViewAction } from '../../shared/view';
import { Icon } from '../Icon';
import { usePreviewCommand } from './preview-command';

type TextChange = Omit<Extract<ViewAction, { kind: 'text_view' }>, 'kind'>;
type TextPosition = { start: number; end: number; line: number };

function revealTextarea(node: HTMLTextAreaElement, start: number, wrap: boolean) {
  const style = getComputedStyle(node);
  const mirror = document.createElement('div');
  const marker = document.createElement('span');
  Object.assign(mirror.style, {
    position: 'fixed',
    top: '0',
    left: '0',
    visibility: 'hidden',
    font: style.font,
    padding: style.padding,
    boxSizing: 'border-box',
    width: node.clientWidth + 'px',
    whiteSpace: wrap ? 'pre-wrap' : 'pre',
    overflowWrap: wrap ? 'anywhere' : 'normal',
    tabSize: style.tabSize,
  });
  marker.textContent = node.value[start] ?? ' ';
  mirror.append(node.value.slice(0, start), marker, node.value.slice(start + 1));
  document.body.append(mirror);
  node.scrollTop = Math.max(0, marker.offsetTop - node.clientHeight / 3);
  if (!wrap) node.scrollLeft = Math.max(0, marker.offsetLeft - node.clientWidth / 3);
  mirror.remove();
}

export function useTextView<T extends HTMLTextAreaElement | HTMLPreElement>(
  text: string,
  {
    command,
    onCommandResult,
    onContext,
  }: Pick<ViewerProps, 'command' | 'onCommandResult' | 'onContext'>,
  defaultWrap = false,
) {
  const preview = useRef<T>(null);
  const marker = useRef<HTMLElement>(null);
  const [wrap, setWrap] = useState(defaultWrap);
  const [query, setQuery] = useState('');
  const [navigation, setNavigation] = useState<{
    text: string;
    position: TextPosition;
    find?: string;
  }>();
  const [status, setStatus] = useState('');
  const starts = useMemo(
    () => [
      0,
      ...Array.from(text.matchAll(/\r\n|\r|\n/g), (match) => match.index + match[0].length),
    ],
    [text],
  );
  const current = navigation?.text === text ? navigation : undefined;
  const position = current?.position;

  function change(action: TextChange) {
    const find = action.find ?? query;
    if (action.line !== undefined) {
      const start = starts[action.line - 1];
      if (start === undefined) throw new Error('That line is outside the text preview.');
      setNavigation({ text, position: { start, end: start, line: action.line } });
    } else if (action.find !== undefined || action.match) {
      setQuery(find);
      if (!find) {
        if (action.match) throw new Error('Enter text to find.');
        setNavigation(undefined);
      } else {
        const matches = Array.from(
          text.matchAll(new RegExp(find.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'giu')),
        );
        if (!matches.length) {
          setNavigation(undefined);
          throw new Error('No matches in the text preview.');
        }
        const from = current?.find === find ? position?.start : undefined;
        const previous = action.match === 'previous';
        const match =
          from === undefined
            ? previous
              ? matches.at(-1)!
              : matches[0]
            : previous
              ? (matches.filter(({ index }) => index < from).at(-1) ?? matches.at(-1)!)
              : (matches.find(({ index }) => index > from) ?? matches[0]);
        const line = starts.findIndex((start) => start > match.index);
        setNavigation({
          text,
          find,
          position: {
            start: match.index,
            end: match.index + match[0].length,
            line: line === -1 ? starts.length : line,
          },
        });
      }
    }
    if (action.wrap !== undefined) setWrap(action.wrap);
    setStatus('');
    return 'Updated text view.';
  }
  usePreviewCommand(command, onCommandResult, 'text_view', change);
  useLayoutEffect(() => {
    onContext?.({
      kind: 'text',
      line: position?.line ?? 1,
      lineCount: starts.length,
      wrap,
      find: current?.find,
    });
  }, [position?.line, starts.length, wrap, current?.find, onContext]);
  useLayoutEffect(() => {
    const node = preview.current;
    if (!position || !node) return;
    if (node instanceof HTMLTextAreaElement) {
      node.setSelectionRange(position.start, position.end);
      revealTextarea(node, position.start, wrap);
    } else if (marker.current) {
      const from = node.getBoundingClientRect();
      const to = marker.current.getBoundingClientRect();
      node.scrollTop += to.top - from.top - node.clientHeight / 3;
      if (!wrap) node.scrollLeft += to.left - from.left - node.clientWidth / 3;
    }
  }, [position, wrap]);

  function apply(action: TextChange) {
    try {
      change(action);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Couldn’t change the text view.');
    }
  }
  return { preview, marker, position, wrap, query, setQuery, status, apply };
}

export function TextViewControls({
  wrap,
  query,
  setQuery,
  status,
  apply,
}: Pick<ReturnType<typeof useTextView>, 'wrap' | 'query' | 'setQuery' | 'status' | 'apply'>) {
  return (
    <div className="text-view-controls" role="group" aria-label="Text controls">
      <input
        type="search"
        aria-label="Find in text"
        placeholder="Find"
        maxLength={256}
        value={query}
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          if (!event.currentTarget.value) apply({ find: '' });
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          apply({ match: event.shiftKey ? 'previous' : 'next' });
        }}
      />
      <button
        type="button"
        className="icon-button previous"
        aria-label="Previous match"
        title="Previous match"
        disabled={!query}
        onClick={() => apply({ match: 'previous' })}
      >
        <Icon name="chevron" />
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label="Next match"
        title="Next match"
        disabled={!query}
        onClick={() => apply({ match: 'next' })}
      >
        <Icon name="chevron" />
      </button>
      <input
        type="number"
        min={1}
        aria-label="Go to line"
        placeholder="Line"
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          const line = event.currentTarget.valueAsNumber;
          if (Number.isInteger(line) && line > 0) apply({ line });
        }}
      />
      <button
        type="button"
        aria-label="Wrap text"
        aria-pressed={wrap}
        onClick={() => apply({ wrap: !wrap })}
      >
        Wrap
      </button>
      {status && (
        <span className="preview-note" aria-live="polite">
          {status}
        </span>
      )}
    </div>
  );
}

export function ReadonlyTextPreview({
  text,
  label = 'Text preview',
  note,
  ...viewProps
}: Pick<ViewerProps, 'command' | 'onCommandResult' | 'onContext'> & {
  text: string;
  label?: string;
  note?: string;
}) {
  const view = useTextView<HTMLPreElement>(text, viewProps);
  return (
    <div className="text-view">
      <TextViewControls {...view} />
      {note && <div className="preview-note">{note}</div>}
      <pre
        ref={view.preview}
        className="raw-preview"
        data-wrap={view.wrap || undefined}
        tabIndex={0}
        aria-label={label}
      >
        <TextPreviewContent text={text} view={view} />
      </pre>
    </div>
  );
}

function TextPreviewContent({
  text,
  view,
}: {
  text: string;
  view: { position?: TextPosition; marker: RefObject<HTMLElement | null> };
}) {
  const { position, marker } = view;
  if (!position) return text;
  return (
    <>
      {text.slice(0, position.start)}
      {position.start === position.end ? (
        <span ref={marker as RefObject<HTMLSpanElement | null>} />
      ) : (
        <mark ref={marker}>{text.slice(position.start, position.end)}</mark>
      )}
      {text.slice(position.end)}
    </>
  );
}
