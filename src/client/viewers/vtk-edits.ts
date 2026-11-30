import { childElements, editableModelXml } from './model-xml-edits';

type Offset = [number, number, number];
const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const maxPoints = 6_000_000;

function translated(value: number, delta: number) {
  const next = value + delta;
  if (!Number.isFinite(value) || !Number.isFinite(Math.fround(next)))
    throw new Error('The translated VTK points exceed the supported coordinate range.');
  return next;
}

function translateAscii(text: string, pointCount: number, offset: Offset, round: boolean) {
  if (!Number.isSafeInteger(pointCount) || pointCount <= 0 || pointCount > maxPoints)
    throw new Error('Invalid VTK point count.');
  let index = 0;
  const updated = text.replace(/\S+/g, (value) => {
    const axis = index++ % 3;
    if (index > pointCount * 3 || !number.test(value)) throw new Error('Invalid VTK point data.');
    const next = translated(Number(value), offset[axis]);
    return offset[axis] === 0 ? value : String(round ? Math.fround(next) : next);
  });
  if (index !== pointCount * 3) throw new Error('The VTK points do not match the declared count.');
  return updated;
}

function translateLegacy(source: ArrayBuffer, offset: Offset) {
  if (source.byteLength > 16 * 1024 * 1024)
    throw new Error('Legacy VTK edits are limited to 16 MiB.');
  // A legacy POLYDATA dataset begins with POINTS immediately after its four header lines.
  const prefix = new TextDecoder('latin1').decode(source.slice(0, 32 * 1024));
  const header =
    /^# vtk DataFile Version [^\r\n]+\r?\n[^\r\n]*\r?\n(ASCII|BINARY)[\t ]*\r?\nDATASET POLYDATA[\t ]*\r?\n(?:[\t ]*\r?\n)*POINTS[\t ]+(\d+)[\t ]+(float|double)[\t ]*\r?\n/.exec(
      prefix,
    );
  if (!header) throw new Error('Expected a legacy VTK POLYDATA file with float or double points.');
  const [, mode, count, type] = header;
  const points = Number(count);
  if (!Number.isSafeInteger(points) || points < 1 || points > maxPoints)
    throw new Error('Invalid VTK point count.');
  const start = header[0].length;
  if (mode === 'BINARY') {
    if (type !== 'float') throw new Error('The VTK viewer requires float points in binary files.');
    if (header[0].includes('\r')) throw new Error('Binary VTK requires LF header lines.');
    const end = start + points * 12;
    const before = new DataView(source);
    if (end >= source.byteLength || before.getUint8(end) !== 10)
      throw new Error('The binary VTK point data is truncated or has an unsupported separator.');
    const output = source.slice(0);
    const result = new DataView(output);
    for (let at = start, i = 0; at < end; at += 4, i++) {
      const delta = offset[i % 3];
      const value = translated(before.getFloat32(at), delta);
      if (delta !== 0) result.setFloat32(at, value);
    }
    return output;
  }
  const content = text.decode(source);
  const textStart = text.decode(source.slice(0, start)).length;
  const cellHeader =
    /^[\t ]*(?:VERTICES|LINES|POLYGONS|TRIANGLE_STRIPS|POINT_DATA|CELL_DATA|FIELD)\s/gm;
  cellHeader.lastIndex = textStart;
  const end = cellHeader.exec(content)?.index ?? content.length;
  const payload = translateAscii(content.slice(textStart, end), points, offset, type === 'float');
  const output = new TextEncoder().encode(
    content.slice(0, textStart) + payload + content.slice(end),
  );
  if (output.byteLength > 16 * 1024 * 1024) throw new Error('Edited VTK exceeds 16 MiB.');
  return output.buffer;
}

function translateXml(source: ArrayBuffer, format: string, offset: Offset) {
  const { root, serialize } = editableModelXml(source, 'VTKFile');
  const type = format === 'vtp' ? 'PolyData' : 'UnstructuredGrid';
  if (root.namespaceURI || root.getAttribute('type') !== type)
    throw new Error('Unexpected VTK XML dataset type.');
  const choose = (parent: typeof root, tag: string) => {
    const matches = childElements(parent).filter(
      (element) => element.localName === tag && !element.namespaceURI,
    );
    if (matches.length !== 1) throw new Error(`VTK needs one editable ${tag} element.`);
    return matches[0];
  };
  const piece = choose(choose(root, type), 'Piece');
  const coordinates = choose(choose(piece, 'Points'), 'DataArray');
  const components = coordinates.getAttribute('NumberOfComponents');
  const encoding = coordinates.getAttribute('format');
  const pointType = coordinates.getAttribute('type');
  if (
    (components && components !== '3') ||
    (encoding && encoding !== 'ascii') ||
    (pointType && !['Float32', 'Float64'].includes(pointType)) ||
    childElements(coordinates).length
  )
    throw new Error('VTK XML editing requires ASCII float triplets.');
  const points = Number(piece.getAttribute('NumberOfPoints'));
  coordinates.textContent = translateAscii(
    coordinates.textContent ?? '',
    points,
    offset,
    pointType !== 'Float64',
  );
  // These optional cached norms would describe the old coordinates after translation.
  coordinates.removeAttribute('RangeMin');
  coordinates.removeAttribute('RangeMax');
  return serialize();
}

export function translateVtkPoints(source: ArrayBuffer, format: string, offset: Offset) {
  return format === 'vtk' ? translateLegacy(source, offset) : translateXml(source, format, offset);
}
