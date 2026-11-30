import { DOMParser, XMLSerializer, type Element } from '@xmldom/xmldom';

const pageSize = 1024;
const dataPerPage = 1020;
const maxXml = 8 * 1024 * 1024;
const namespace = 'http://www.astm.org/COMMIT/E57/2010-e57-v1.0';
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0x82f63b78 : 0);
  return crc;
});
function checksum(data: Uint8Array, pageStart: number) {
  let crc = 0xffffffff;
  for (let i = pageStart; i < pageStart + dataPerPage; i++)
    crc = (crc >>> 8) ^ crcTable[(crc ^ data[i]) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}
const elementChildren = (parent: Element, label: string) =>
  Array.from(parent.childNodes).filter(
    (node): node is Element =>
      node.nodeType === 1 &&
      (node as Element).localName === label &&
      (node as Element).namespaceURI === namespace,
  );

export function renameE57Scan(source: ArrayBuffer, scanIndex: number, name: string) {
  const original = new Uint8Array(source);
  const input = new DataView(source);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  if (
    !original.length ||
    original.length % pageSize ||
    decoder.decode(original.subarray(0, 8)) !== 'ASTM-E57' ||
    input.getUint32(8, true) !== 1 ||
    input.getUint32(12, true) !== 0 ||
    input.getBigUint64(16, true) !== BigInt(original.length) ||
    input.getBigUint64(40, true) !== BigInt(pageSize)
  )
    throw new Error('Only standard E57 1.0 files can be edited.');
  const offset = Number(input.getBigUint64(24, true));
  const xmlLength = Number(input.getBigUint64(32, true));
  if (
    offset < 48 ||
    offset >= original.length ||
    offset % pageSize >= dataPerPage ||
    xmlLength > maxXml
  )
    throw new Error('Invalid E57 XML metadata range.');

  const verified = new Set<number>();
  function verify(page: number) {
    if (verified.has(page)) return;
    if (
      page + pageSize > original.length ||
      checksum(original, page) !== input.getUint32(page + dataPerPage)
    )
      throw new Error('E57 page checksum does not match.');
    verified.add(page);
  }
  const firstPage = offset - (offset % pageSize);
  const xml = new Uint8Array(xmlLength);
  let position = offset % pageSize;
  let written = 0;
  let page = firstPage;
  verify(0);
  while (written < xmlLength) {
    verify(page);
    const length = Math.min(dataPerPage - position, xmlLength - written);
    xml.set(original.subarray(page + position, page + position + length), written);
    written += length;
    position += length;
    if (written < xmlLength) {
      page += pageSize;
      position = 0;
    }
  }
  const sourceXml = decoder.decode(xml);
  if (/<!DOCTYPE/i.test(sourceXml)) throw new Error('E57 document types are unsupported.');
  const dom = new DOMParser({
    onError: () => {
      throw new Error('Invalid E57 metadata XML.');
    },
  }).parseFromString(sourceXml, 'application/xml');
  const root = dom.documentElement;
  if (!root || root.localName !== 'e57Root' || root.namespaceURI !== namespace)
    throw new Error('Invalid E57 metadata XML.');
  const [data] = elementChildren(root, 'data3D');
  const scan = data && elementChildren(data, 'vectorChild')[scanIndex];
  if (!scan) throw new Error('The selected E57 scan is unavailable.');
  if (!name.trim() || /[\p{Cc}\p{Cs}\ufffe\uffff]/u.test(name))
    throw new Error('Enter a scan name without control characters.');
  let [label] = elementChildren(scan, 'name');
  if (!label) {
    label = dom.createElementNS(namespace, scan.prefix ? `${scan.prefix}:name` : 'name');
    label.setAttribute('type', 'String');
    scan.appendChild(label);
  }
  if (label.getAttribute('type') !== 'String') throw new Error('Invalid E57 scan name.');
  label.textContent = name;
  const edited = new TextEncoder().encode(new XMLSerializer().serializeToString(dom));
  if (edited.length > maxXml) throw new Error('E57 XML exceeds 8 MiB.');
  // A larger XML section can be appended without moving any indexed packets.
  const append = edited.length > xmlLength;
  const start = append ? original.length : offset;
  const editedPage = start - (start % pageSize);
  const length = append
    ? original.length + Math.ceil(edited.length / dataPerPage) * pageSize
    : original.length;
  if (length > 64 * 1024 * 1024) throw new Error('Edited E57 exceeds 64 MiB.');
  const bytes = new Uint8Array(length);
  bytes.set(original);
  const output = new DataView(bytes.buffer);
  output.setBigUint64(16, BigInt(bytes.length), true);
  output.setBigUint64(24, BigInt(start), true);
  output.setBigUint64(32, BigInt(edited.length), true);
  position = start % pageSize;
  written = 0;
  for (page = editedPage; written < edited.length; page += pageSize) {
    const length = Math.min(dataPerPage - position, edited.length - written);
    bytes.set(edited.subarray(written, written + length), page + position);
    output.setUint32(page + dataPerPage, checksum(bytes, page));
    written += length;
    position = 0;
  }
  if (editedPage !== 0) output.setUint32(dataPerPage, checksum(bytes, 0));
  return bytes.buffer;
}
