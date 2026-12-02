import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { ViewerProps } from '../../shared/types';
import { Icon } from '../Icon';
import Select from '../Select';
import { useStructuredPreview } from './use-structured-preview';
import { usePreviewCommand } from './preview-command';
import { revealTableSelection } from './reveal-table-selection';
import type { TablePreview } from './structured';
import './structured.css';

type Sort = { column: string; direction: 'asc' | 'desc' };
const sortText = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const integer = /^[+-]?\d+$/;
function rowsInView(data: TablePreview, filter: string, sort?: Sort) {
  const query = filter.trim().toLowerCase();
  const rows = data.rows
    .map((values, index) => ({ values, index: data.offset + index }))
    .filter(({ values }) => !query || values.some((cell) => cell?.toLowerCase().includes(query)));
  const field = data.columns.findIndex(({ name }) => name === sort?.column);
  if (field !== -1)
    rows.sort((a, b) => {
      const left = a.values[field] ?? null;
      const right = b.values[field] ?? null;
      if (left === right) return 0;
      if (left === null) return 1;
      if (right === null) return -1;
      const numbers =
        left.trim() &&
        right.trim() &&
        Number.isFinite(Number(left)) &&
        Number.isFinite(Number(right));
      let order = sortText.compare(left, right);
      if (integer.test(left) && integer.test(right)) {
        const a = BigInt(left);
        const b = BigInt(right);
        order = a < b ? -1 : a > b ? 1 : 0;
      } else if (numbers) order = Number(left) - Number(right);
      return sort?.direction === 'desc' ? -order : order;
    });
  return rows;
}

function tableId(data: TablePreview) {
  return data.table ? `table-${data.tables.indexOf(data.table)}` : 'parquet';
}

export default function TableViewer({
  artifact,
  onShareItem,
  sharedItemId,
  onContext,
  command,
  onCommandResult,
}: ViewerProps) {
  const { data, loading, error, inspect } = useStructuredPreview<TablePreview>(artifact);
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState('');
  const [column, setColumn] = useState(-1);
  const [sort, setSort] = useState<Sort>();
  const [columns, setColumns] = useState<string[]>();
  const scroll = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => (data ? rowsInView(data, filter, sort) : []), [data, filter, sort]);
  const dataset = data ? tableId(data) : '';
  const selectedRow = rows.find(({ index }) => `${dataset}:${index}` === selected);
  const select = (id: string, cell = -1) => {
    setSelected(id);
    setColumn(cell);
  };
  useLayoutEffect(() => {
    revealTableSelection(scroll.current);
  }, [selectedRow, column, columns]);
  useLayoutEffect(() => {
    if (!data) return;
    const edit = selectedRow && data.edits?.[selectedRow.index - data.offset];
    onContext?.({
      kind: 'table',
      table: data.table,
      tables: data.tables,
      columns: data.columns.map(({ name }) => name),
      visibleColumns: columns,
      offset: data.offset,
      rowCount: rows.length,
      more: data.more,
      filter: filter || undefined,
      sort,
      row: selectedRow && selectedRow.index + 1,
      rowId: edit?.rowId,
      editableColumns:
        edit && data.columns.flatMap(({ name }, index) => (edit.types[index] ? [name] : [])),
      column: selectedRow && data.columns[column]?.name,
    });
  }, [data, rows.length, selectedRow, filter, sort, columns, column, onContext]);
  usePreviewCommand(command, onCommandResult, 'table_view', async (action, signal) => {
    if (!data || loading) throw new Error('Wait for the table to load.');
    if (!Object.keys(action).some((key) => key !== 'kind'))
      throw new Error('Choose a table view change.');
    if (action.table && !data.tables.includes(action.table))
      throw new Error('Choose an available table.');
    const table = action.table ?? data.table;
    const different = table !== data.table;
    const rowIndex = action.row === undefined ? undefined : action.row - 1;
    const offset =
      action.offset ??
      (rowIndex === undefined ? (different ? 0 : data.offset) : Math.floor(rowIndex / 64) * 64);
    const nextFilter = action.filter ?? (different ? '' : filter);
    const nextSort =
      action.sort === undefined ? (different ? undefined : sort) : (action.sort ?? undefined);
    const nextColumns =
      action.columns === undefined
        ? different
          ? undefined
          : columns
        : (action.columns ?? undefined);
    const commit = (next: TablePreview) => {
      signal?.throwIfAborted();
      const names = next.columns.map(({ name }) => name);
      if (nextSort && !names.includes(nextSort.column))
        throw new Error('Choose an available sort column.');
      if (nextColumns?.some((name) => !names.includes(name)))
        throw new Error('Choose available table columns.');
      const targetIndex =
        rowIndex ?? (!different && offset === data.offset ? selectedRow?.index : undefined);
      const target = rowsInView(next, nextFilter, nextSort).find(
        ({ index }) => index === targetIndex,
      );
      if (rowIndex !== undefined && !target)
        throw new Error('That row is outside the visible table page or filter.');
      if (
        action.column &&
        (!target ||
          !names.includes(action.column) ||
          (nextColumns && !nextColumns.includes(action.column)))
      )
        throw new Error('Choose an available cell in a visible row.');
      setFilter(nextFilter);
      setSort(nextSort);
      setColumns(nextColumns);
      if (target)
        select(
          `${tableId(next)}:${target.index}`,
          action.column ? names.indexOf(action.column) : action.row === undefined ? column : -1,
        );
      else select('');
    };
    if (different || offset !== data.offset) await inspect({ table, offset }, commit);
    else commit(data);
    return 'Updated table view.';
  });
  if (!data)
    return (
      <div className="empty" role={error ? 'alert' : 'status'}>
        {error || 'Loading table…'}
      </div>
    );

  const visibleColumns = data.columns
    .map((entry, index) => ({ ...entry, index }))
    .filter(({ name }) => !columns || columns.includes(name));
  const share = (index: number, values: (string | null)[]) => {
    const id = `${dataset}:${index}`;
    select(id, id === selected ? column : -1);
    const cells = data.columns.map(({ name }, j) => [name, values[j]]);
    const row = data.edits?.[index - data.offset];
    const details =
      row && data.table
        ? {
            table: data.table,
            rowId: row.rowId,
            column: data.columns[column]?.name,
            editableColumns: data.columns.flatMap(({ name }, j) => (row.types[j] ? [name] : [])),
            cells,
          }
        : cells;
    onShareItem?.({
      id,
      label: `${data.table ? data.table + ' · ' : ''}Row ${index + 1}`.slice(0, 256),
      details: JSON.stringify(details).slice(0, 4000),
    });
  };
  const rowKey = (event: KeyboardEvent, id: string, index: number, values: (string | null)[]) => {
    if (event.key === ' ') {
      event.preventDefault();
      select(id);
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (selected === id) share(index, values);
      else select(id);
    }
  };

  return (
    <div className="structured-view" onDoubleClick={(event) => event.stopPropagation()}>
      {error && (
        <div className="preview-note" role="alert">
          {error}
        </div>
      )}
      {loading && (
        <div className="preview-note" role="status">
          Loading rows…
        </div>
      )}
      {data.columns.length ? (
        <div className="structured-scroll" tabIndex={0} aria-label="Table preview" ref={scroll}>
          <table className="structured-table">
            <thead>
              <tr>
                <th scope="col">#</th>
                {visibleColumns.map(({ name, type, index }) => (
                  <th
                    key={index}
                    scope="col"
                    title={type}
                    aria-sort={
                      sort?.column === name
                        ? sort.direction === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : undefined
                    }
                  >
                    <button
                      type="button"
                      className="table-sort"
                      title={`Sort visible rows by ${name}`}
                      onClick={() => {
                        if (sort?.column === name && sort.direction === 'desc') setSort(undefined);
                        else
                          setSort({
                            column: name,
                            direction: sort?.column === name ? 'desc' : 'asc',
                          });
                      }}
                    >
                      {name}
                      {sort?.column === name && (
                        <span aria-hidden="true">{sort.direction === 'asc' ? ' ↑' : ' ↓'}</span>
                      )}
                    </button>
                    {type && <small>{type}</small>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ values, index }) => {
                const id = `${dataset}:${index}`;
                return (
                  <tr
                    key={id}
                    tabIndex={0}
                    data-selected={id === selected || undefined}
                    data-shared={id === sharedItemId || undefined}
                    onClick={() => select(id)}
                    onKeyDown={(event) => rowKey(event, id, index, values)}
                    onDoubleClick={(event) => {
                      event.stopPropagation();
                      share(index, values);
                    }}
                  >
                    <th scope="row">
                      {index + 1}
                      {id === sharedItemId && <Icon name="check" />}
                    </th>
                    {visibleColumns.map(({ index: j }) => (
                      <td
                        key={j}
                        title={values[j] ?? undefined}
                        data-selected={selected === id && column === j ? true : undefined}
                        onClick={(event) => {
                          event.stopPropagation();
                          select(id, j);
                        }}
                      >
                        {values[j] ?? <em>NULL</em>}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!rows.length && (
            <div className="empty">{filter.trim() ? 'No matching rows' : 'No rows'}</div>
          )}
        </div>
      ) : (
        <div className="empty">No tables</div>
      )}
      <div className="structured-controls">
        {data.table && (
          <Select
            aria-label="Table"
            value={data.table}
            disabled={loading}
            onChange={(event) => {
              select('');
              setFilter('');
              setSort(undefined);
              setColumns(undefined);
              void inspect({ table: event.target.value }).catch(() => {});
            }}
          >
            {data.tables.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </Select>
        )}
        <input
          type="search"
          aria-label="Filter visible rows"
          placeholder="Filter visible rows"
          value={filter}
          maxLength={256}
          onChange={(event) => setFilter(event.target.value)}
        />
        {columns && (
          <button type="button" onClick={() => setColumns(undefined)}>
            Show all columns
          </button>
        )}
        <div className="structured-pagination" role="group" aria-label="Pages">
          <button
            className="icon-button previous"
            title="Previous page"
            aria-label="Previous page"
            disabled={loading || !data.offset}
            onClick={() =>
              void inspect({ table: data.table, offset: Math.max(0, data.offset - 64) }).catch(
                () => {},
              )
            }
          >
            <Icon name="chevron" />
          </button>
          <span className="preview-note">
            {data.rows.length ? `${data.offset + 1}–${data.offset + data.rows.length}` : '0'}
          </span>
          <button
            className="icon-button"
            title="Next page"
            aria-label="Next page"
            disabled={loading || !data.more}
            onClick={() =>
              void inspect({ table: data.table, offset: data.offset + data.rows.length }).catch(
                () => {},
              )
            }
          >
            <Icon name="chevron" />
          </button>
        </div>
      </div>
      {data.note && <div className="preview-note">{data.note}</div>}
    </div>
  );
}
