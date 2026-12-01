import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ViewerProps } from '../../shared/types';
import type { ViewAction } from '../../shared/view';
import { Icon } from '../Icon';
import Select from '../Select';
import { useStructuredPreview } from './use-structured-preview';
import { usePreviewCommand } from './preview-command';
import { revealTableSelection } from './reveal-table-selection';
import type { MachineModel, ModelItem } from './structured';
import './structured.css';

const pageSize = 100;
type ModelView = Omit<Extract<ViewAction, { kind: 'ml_view' }>, 'kind'>;

function modelSections(data: MachineModel, graph: number) {
  const current = data.graphs[graph];
  const sections: {
    id: NonNullable<ModelView['section']>;
    name: string;
    items: ModelItem[];
  }[] = [
    { id: 'operators', name: 'Operators', items: current?.operators ?? [] },
    { id: 'tensors', name: 'Tensors', items: current?.tensors ?? [] },
    { id: 'metadata', name: 'Metadata', items: data.metadata },
  ];
  return sections.filter(({ items }) => items.length > 0);
}

function filterItems(items: ModelItem[], filter: string) {
  const query = filter.toLowerCase().trim();
  return query
    ? items.filter(({ label, type, shape }) =>
        [label, type, shape].some((value) => value?.toLowerCase().includes(query)),
      )
    : items;
}

export default function MachineModelViewer({
  artifact,
  onShareItem,
  sharedItemId,
  onContext,
  command,
  onCommandResult,
}: ViewerProps) {
  const { data, error } = useStructuredPreview<MachineModel>(artifact);
  const [graph, setGraph] = useState(0);
  const [section, setSection] = useState<ModelView['section']>();
  const [filter, setFilter] = useState('');
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState('');
  const scroll = useRef<HTMLDivElement>(null);
  const current = data?.graphs[graph];
  const groups = useMemo(() => (data ? modelSections(data, graph) : []), [data, graph]);
  const group = groups.find(({ id }) => id === section) ?? groups[0];
  const items = useMemo(() => filterItems(group?.items ?? [], filter), [group, filter]);
  const item = items.find(({ id }) => id === selected);
  useLayoutEffect(() => revealTableSelection(scroll.current), [item, offset]);
  const previewItem = (item: ModelItem) => ({
    id: item.id,
    name: (item.label || item.id).slice(0, 300),
  });
  useLayoutEffect(() => {
    if (!data) return;
    const connections = (values?: string[]) =>
      values?.slice(0, 48).map((name) => name.slice(0, 300));
    onContext?.({
      kind: 'ml',
      hasDescriptionField: data.metadata.some(({ id }) => id === 'model-description'),
      graph: current ? graph : undefined,
      graphs: data.graphs.slice(0, 256).map(({ name }) => name.slice(0, 300)),
      section: group?.id,
      sections: groups.map(({ id }) => id),
      filter,
      offset,
      itemCount: items.length,
      items: items
        .slice(offset, offset + pageSize)
        .filter(({ id }) => id.length <= 1024)
        .map(previewItem),
      item:
        item && item.id.length <= 1024
          ? {
              ...previewItem(item),
              type: item.type?.slice(0, 300),
              shape: item.shape?.slice(0, 600),
              inputs: connections(item.inputs),
              outputs: connections(item.outputs),
              details: item.details?.slice(0, 4000),
            }
          : undefined,
    });
  }, [data, current, graph, group, groups, filter, offset, items, item, onContext]);

  function changeView(action: ModelView) {
    if (!data) throw new Error('Wait for the model to load.');
    if (
      action.graph === undefined &&
      !action.section &&
      action.filter === undefined &&
      action.offset === undefined &&
      !action.itemId
    )
      throw new Error('Choose a graph, section, filter, page, or item.');
    const nextGraph = action.graph ?? graph;
    if (action.graph !== undefined && !data.graphs[nextGraph])
      throw new Error('That graph is unavailable.');
    const available = modelSections(data, nextGraph);
    const requested = action.section && available.find(({ id }) => id === action.section);
    if (action.section && !requested) throw new Error('That model section is unavailable.');
    const byId =
      action.itemId && available.find(({ items }) => items.some(({ id }) => id === action.itemId));
    const nextGroup =
      requested || byId || available.find(({ id }) => id === group?.id) || available[0];
    const nextFilter = action.filter ?? filter;
    const nextItems = filterItems(nextGroup?.items ?? [], nextFilter);
    const nextItem = action.itemId ? nextItems.findIndex(({ id }) => id === action.itemId) : -1;
    if (action.itemId && nextItem === -1)
      throw new Error('That item is unavailable in this model view.');
    const resetsPage = nextGraph !== graph || nextGroup?.id !== group?.id || nextFilter !== filter;
    const nextOffset =
      nextItem !== -1
        ? Math.floor(nextItem / pageSize) * pageSize
        : (action.offset ?? (resetsPage ? 0 : offset));
    if (nextOffset >= Math.max(1, nextItems.length))
      throw new Error('That page is outside this model section.');
    setGraph(nextGraph);
    setSection(nextGroup?.id);
    setFilter(nextFilter);
    setOffset(nextOffset);
    setSelected(action.itemId ?? (resetsPage || nextOffset !== offset ? '' : selected));
    return 'Updated model inspection.';
  }
  usePreviewCommand(command, onCommandResult, 'ml_view', changeView);
  if (!data)
    return (
      <div className="empty" role={error ? 'alert' : 'status'}>
        {error || 'Loading model…'}
      </div>
    );

  const describeConnections = (connections: string[]) =>
    connections.map((name, index) => {
      const tensor = current?.tensors.find(({ label }) => label === name);
      return (
        <Fragment key={index}>
          {index > 0 && ', '}
          {tensor ? (
            <button
              type="button"
              className="model-connection"
              onClick={() => changeView({ itemId: tensor.id, filter: '' })}
            >
              {name}
            </button>
          ) : (
            name
          )}
        </Fragment>
      );
    });
  const share = (row: ModelItem) => {
    setSelected(row.id);
    onShareItem?.({
      id: row.id,
      label: row.label || row.id,
      details: JSON.stringify({
        graph: current?.name,
        type: row.type,
        shape: row.shape,
        inputs: row.inputs,
        outputs: row.outputs,
        description: row.details,
      }).slice(0, 4000),
    });
  };

  return (
    <div className="structured-view" onDoubleClick={(event) => event.stopPropagation()}>
      <div className="structured-controls">
        {data.graphs.length > 1 && (
          <Select
            aria-label="Graph"
            value={graph}
            onChange={(event) => changeView({ graph: Number(event.target.value) })}
          >
            {data.graphs.map(({ name }, index) => (
              <option value={index} key={index}>
                {name}
              </option>
            ))}
          </Select>
        )}
        {groups.length > 1 && (
          <Select
            aria-label="Model section"
            value={group?.id}
            onChange={(event) =>
              changeView({ section: event.target.value as ModelView['section'] })
            }
          >
            {groups.map(({ id, name, items }) => (
              <option key={id} value={id}>
                {name} · {items.length}
              </option>
            ))}
          </Select>
        )}
        <input
          type="search"
          aria-label="Filter model items"
          placeholder="Filter"
          value={filter}
          maxLength={256}
          onChange={(event) => changeView({ filter: event.target.value })}
        />
        {items.length > pageSize && (
          <div className="structured-pagination" role="group" aria-label="Pages">
            <button
              className="icon-button previous"
              title="Previous page"
              aria-label="Previous page"
              disabled={!offset}
              onClick={() => changeView({ offset: Math.max(0, offset - pageSize) })}
            >
              <Icon name="chevron" />
            </button>
            <span className="preview-note">
              {offset + 1}–{Math.min(offset + pageSize, items.length)}
            </span>
            <button
              className="icon-button"
              title="Next page"
              aria-label="Next page"
              disabled={offset + pageSize >= items.length}
              onClick={() => changeView({ offset: offset + pageSize })}
            >
              <Icon name="chevron" />
            </button>
          </div>
        )}
      </div>
      <div className="structured-scroll" tabIndex={0} aria-label="Model inspection" ref={scroll}>
        {items.length ? (
          <table className="structured-table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">{group?.name === 'Metadata' ? 'Value' : 'Type'}</th>
                {group?.name === 'Tensors' && <th scope="col">Shape</th>}
              </tr>
            </thead>
            <tbody>
              {items.slice(offset, offset + pageSize).map((row) => (
                <tr
                  key={row.id}
                  tabIndex={0}
                  data-selected={selected === row.id || undefined}
                  data-shared={sharedItemId === row.id || undefined}
                  onClick={() => setSelected(row.id)}
                  onDoubleClick={(event) => {
                    event.stopPropagation();
                    share(row);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === ' ') {
                      event.preventDefault();
                      setSelected(row.id);
                    }
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      if (selected === row.id) share(row);
                      else setSelected(row.id);
                    }
                  }}
                >
                  <th scope="row" title={row.label}>
                    {row.label}
                    {sharedItemId === row.id && <Icon name="check" />}
                  </th>
                  <td>{group?.name === 'Metadata' ? row.details : row.type}</td>
                  {group?.name === 'Tensors' && <td>{row.shape || '—'}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="empty">{filter.trim() ? 'No matching items' : 'No model items'}</div>
        )}
      </div>
      {item &&
      (item.type || item.shape || item.inputs?.length || item.outputs?.length || item.details) ? (
        <dl className="structured-detail" aria-label="Model item details">
          {item.type && (
            <>
              <dt>Type</dt>
              <dd>{item.type}</dd>
            </>
          )}
          {item.shape && (
            <>
              <dt>Shape</dt>
              <dd>{item.shape}</dd>
            </>
          )}
          {item.inputs?.length ? (
            <>
              <dt>Inputs</dt>
              <dd>{describeConnections(item.inputs)}</dd>
            </>
          ) : null}
          {item.outputs?.length ? (
            <>
              <dt>Outputs</dt>
              <dd>{describeConnections(item.outputs)}</dd>
            </>
          ) : null}
          {item.details && (
            <>
              <dt>Details</dt>
              <dd>{item.details}</dd>
            </>
          )}
        </dl>
      ) : null}
      {data.note && <div className="preview-note">{data.note}</div>}
    </div>
  );
}
