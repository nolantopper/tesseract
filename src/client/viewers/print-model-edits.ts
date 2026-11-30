import { decodeZipEntry, indexZip, readZipEntry } from '../../shared/zip';
import { editZipMember } from '../../shared/zip-member-edit';
import type { ModelFormatAction } from '../model-format-actions';
import { editableModelXml } from './model-xml-edits';

type PrintAction = Extract<ModelFormatAction, { kind: 'set_3mf_build_position' | 'set_amf_unit' }>;
const packageLimit = 32 * 1024 * 1024;
const coreNamespace = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
const identityTransform = ['1', '0', '0', '0', '1', '0', '0', '0', '1', '0', '0', '0'];
const scalar = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function editPrintXml(input: ArrayBuffer, action: PrintAction) {
  if (action.kind === 'set_amf_unit') {
    const { root, serialize } = editableModelXml(input, 'amf', 250_000);
    root.setAttribute('unit', action.unit);
    return serialize();
  }
  const { root, elements, serialize } = editableModelXml(input, 'model', 250_000);
  if (root.namespaceURI !== coreNamespace) throw new Error('3MF needs the Core model namespace.');
  const builds = elements.filter(
    (item) =>
      item.parentNode === root && item.localName === 'build' && item.namespaceURI === coreNamespace,
  );
  if (builds.length !== 1) throw new Error('3MF needs a single build list.');
  const items = elements.filter(
    (item) =>
      item.parentNode === builds[0] &&
      item.localName === 'item' &&
      item.namespaceURI === coreNamespace,
  );
  const selected = items[action.item];
  if (!selected || items.length > 2000) throw new Error('Select an available 3MF build item.');
  const values = selected.getAttribute('transform')?.trim().split(/\s+/) ?? identityTransform;
  if (
    values.length !== 12 ||
    values.some((value) => !scalar.test(value) || !Number.isFinite(Math.fround(Number(value))))
  )
    throw new Error('The 3MF build item has an invalid transform.');
  selected.setAttribute('transform', [...values.slice(0, 9), ...action.position].join(' '));
  return serialize();
}

export async function editPrintModel(
  source: ArrayBuffer,
  action: PrintAction,
): Promise<ArrayBuffer> {
  const format = action.kind === 'set_amf_unit' ? 'amf' : '3mf';
  if (format === 'amf' && (source.byteLength < 2 || new DataView(source).getUint16(0) !== 0x504b))
    return editPrintXml(source, action);
  if (source.byteLength > packageLimit) throw new Error('Model package exceeds 32 MiB.');
  const read = async (offset: number, count: number) => source.slice(offset, offset + count);
  const { entries } = await indexZip(source.byteLength, read);
  const extension = format === 'amf' ? /\.amf$/i : /\.model$/i;
  const matching = [...entries.values()].filter(
    (entry) => !entry.directory && extension.test(entry.path),
  );
  if (matching.length !== 1) throw new Error('This package needs exactly one editable model part.');
  const list = [...entries.values()];
  if (list.some(({ path }) => /(?:^|\/)(?:_xmlsignatures(?:\/|$)|origin\.sigs$)/i.test(path)))
    throw new Error('Signed model packages cannot be edited.');
  const expanded = list.reduce((total, entry) => total + entry.size, 0);
  if (expanded > packageLimit) throw new Error('Model package exceeds 32 MiB expanded size.');
  const [entry] = matching;
  if (entry.size > 8 * 1024 * 1024) throw new Error('Model package XML exceeds 8 MiB.');
  const bytes = decodeZipEntry(await readZipEntry(entry, read), entry);
  const edited = editPrintXml(bytes, action);
  if (expanded - entry.size + edited.byteLength > packageLimit)
    throw new Error('Edited model package exceeds 32 MiB expanded size.');
  const output = await editZipMember(source, entry.path, 'replace', new Uint8Array(edited));
  if (output.byteLength > packageLimit) throw new Error('Edited model package exceeds 32 MiB.');
  return output.buffer as ArrayBuffer;
}
