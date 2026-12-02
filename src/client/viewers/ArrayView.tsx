import { useLayoutEffect, useMemo, useState } from 'react';
import type { ViewerProps } from '../../shared/types';
import type { ViewAction } from '../../shared/view';
import Select from '../Select';
import { usePreviewCommand } from './preview-command';
import './structured.css';

type Dataset = {
  name: string;
  dtype?: string;
  shape?: number[];
  storage?: string;
  values: (number | string | boolean | null)[];
};
type Window = { dataset: string; index: number; length: number };
const defaultLength = 32;

function datasetsFor(artifact: ViewerProps['artifact'], text: string): Dataset[] {
  type Entry = {
    path?: string;
    name?: string;
    type?: string;
    dtype?: unknown;
    shape?: number[] | null;
    dimensions?: number[];
    storage?: string;
    preview?: unknown;
  };
  const value = JSON.parse(text) as Entry & {
    variables?: Entry[];
    dimensions?: { size: number }[];
    datasets?: Entry[];
  };
  const sources =
    artifact.format.id === 'npy'
      ? [{ ...value, name: artifact.name }]
      : artifact.format.id === 'netcdf'
        ? (value.variables ?? [])
        : (value.datasets ?? []);
  const datasets: Dataset[] = [];
  for (const entry of sources) {
    const name = entry.path ?? entry.name;
    if (!name || name.length > 1024) continue;
    const dtype = typeof entry.dtype === 'string' ? entry.dtype : entry.type;
    const shape = entry.shape ?? entry.dimensions?.map((id) => value.dimensions?.[id]?.size);
    const values = Array.isArray(entry.preview)
      ? entry.preview
          .flat(Infinity)
          .filter(
            (cell): cell is Dataset['values'][number] =>
              cell === null ||
              typeof cell === 'number' ||
              typeof cell === 'string' ||
              typeof cell === 'boolean',
          )
      : [];
    datasets.push({
      name,
      dtype: dtype?.slice(0, 160),
      shape:
        shape &&
        shape.length <= 64 &&
        shape.every((size) => Number.isSafeInteger(size) && size! >= 0)
          ? (shape as number[])
          : undefined,
      storage: entry.storage,
      values,
    });
    if (datasets.length >= 500) break;
  }
  return datasets;
}

export function ArrayView({
  artifact,
  text,
  command,
  onContext,
  onCommandResult,
}: Pick<ViewerProps, 'artifact' | 'command' | 'onContext' | 'onCommandResult'> & { text: string }) {
  const datasets = useMemo(() => datasetsFor(artifact, text), [artifact, text]);
  const descriptions = useMemo(
    () =>
      datasets.map(({ name, dtype, shape, values }) => ({
        name,
        dtype,
        shape,
        previewCount: values.length,
      })),
    [datasets],
  );
  const [window, setWindow] = useState<Window>();
  const [error, setError] = useState('');
  const current = datasets.find(({ name }) => name === window?.dataset) ?? datasets[0];
  const index = window?.index ?? 0;
  const length = window?.length ?? defaultLength;
  const visible = Math.max(0, Math.min(length, (current?.values.length ?? 0) - index));

  function change(action: Omit<Extract<ViewAction, { kind: 'array_view' }>, 'kind'>) {
    if (action.dataset === undefined && action.index === undefined && action.length === undefined)
      throw new Error('Choose a dataset or value range.');
    const dataset = action.dataset ? datasets.find(({ name }) => name === action.dataset) : current;
    if (!dataset) throw new Error('Choose an available dataset.');
    const start = action.index ?? (dataset === current ? index : 0);
    const count = action.length ?? length;
    if (action.index !== undefined && (start < 0 || start >= dataset.values.length))
      throw new Error('That index is outside the decoded array preview.');
    if (!Number.isSafeInteger(count) || count < 1 || count > 256)
      throw new Error('Show between 1 and 256 values.');
    setWindow({ dataset: dataset.name, index: start, length: count });
    setError('');
    return 'Updated array view.';
  }
  usePreviewCommand(command, onCommandResult, 'array_view', change);
  useLayoutEffect(() => {
    if (current)
      onContext?.({
        kind: 'array',
        dataset: current.name,
        datasets: descriptions,
        index,
        length: visible,
      });
  }, [current, descriptions, index, visible, onContext]);

  const apply = (action: Parameters<typeof change>[0]) => {
    try {
      change(action);
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Couldn’t change the array view.');
    }
  };
  const data =
    current && window
      ? JSON.stringify(
          {
            dataset: current.name,
            dtype: current.dtype,
            shape: current.shape,
            storage: current.storage,
            index,
            preview: current.values.slice(index, index + length),
          },
          null,
          2,
        )
      : text;

  return (
    <div className="text-view">
      {error && (
        <p className="preview-note" role="status">
          {error}
        </p>
      )}
      <pre className="raw-preview" tabIndex={0} aria-label="Data preview">
        {data}
      </pre>
      {current && (
        <form
          className="structured-controls array-controls"
          aria-label="Array controls"
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            apply({ index: Number(form.get('index')), length: Number(form.get('length')) });
          }}
        >
          {datasets.length > 1 && (
            <Select
              aria-label="Dataset"
              value={current.name}
              onChange={(event) => apply({ dataset: event.currentTarget.value })}
            >
              {datasets.map(({ name }) => (
                <option key={name}>{name}</option>
              ))}
            </Select>
          )}
          <label>
            Index{' '}
            <input
              type="number"
              name="index"
              min={0}
              max={Math.max(0, current.values.length - 1)}
              key={current.name + ':' + index}
              defaultValue={index}
              disabled={!current.values.length}
              required
            />
          </label>
          <label>
            Length{' '}
            <input
              type="number"
              name="length"
              min={1}
              max={256}
              key={length}
              defaultValue={length}
              disabled={!current.values.length}
              required
            />
          </label>
          <button type="submit" disabled={!current.values.length}>
            Go
          </button>
          {window && (
            <button
              type="button"
              onClick={() => {
                setWindow(undefined);
                setError('');
              }}
            >
              Overview
            </button>
          )}
        </form>
      )}
    </div>
  );
}
