import { CrateArrayParser as USDCParser } from './usdc-parser';
import { usdPrimPath } from './usd';
import { checkUsdDimensions, type UsdDimensions } from './usd-parts';

export type UsdcEdit = {
  kind: 'set_usdc_numeric';
  primPath: string;
  property: keyof UsdDimensions | 'xformOp:translate';
  value: number | [number, number, number];
};

type ValueRep = {
  typeEnum: number;
  isArray: boolean;
  isCompressed: boolean;
  isInlined: boolean;
  payload: number;
};
type Field = { tokenIndex: number; valueRep: ValueRep };
type CrateParser = USDCParser & {
  tokens: string[];
  paths: string[];
  fields: Field[];
  fieldSets: Uint32Array | number[];
  specs: Array<{ pathIndex: number; fieldSetIndex: number }>;
};

const sectionNames = ['TOKENS', 'STRINGS', 'FIELDS', 'FIELDSETS', 'PATHS', 'SPECS'];
const maxBytes = 8 * 1024 * 1024;
const bootstrapSize = 88;
const limit = 250_000;

function payloadEnd(source: ArrayBuffer) {
  if (source.byteLength < bootstrapSize || source.byteLength > maxBytes)
    throw new Error('Binary USD numeric edits require a crate of up to 8 MiB.');
  const text = new TextDecoder();
  if (text.decode(source.slice(0, 8)) !== 'PXR-USDC')
    throw new Error('Numeric binary USD edits require a USDC crate.');
  const view = new DataView(source);
  if (view.getUint8(8) !== 0 || view.getUint8(9) < 4)
    throw new Error('This USDC crate version is unsupported for numeric edits.');
  const toc = Number(view.getBigUint64(16, true));
  if (!Number.isSafeInteger(toc) || toc < bootstrapSize || toc > source.byteLength - 8)
    throw new Error('The USDC table of contents is invalid.');
  const count = Number(view.getBigUint64(toc, true));
  if (count !== sectionNames.length || toc + 8 + count * 32 > source.byteLength)
    throw new Error('The USDC crate uses unsupported structural sections.');
  const sections = new Set<string>();
  const ranges: [number, number][] = [];
  for (let i = 0; i < count; i++) {
    const record = toc + 8 + i * 32;
    const name = text.decode(source.slice(record, record + 16)).split('\0')[0];
    const start = Number(view.getBigUint64(record + 16, true));
    const size = Number(view.getBigUint64(record + 24, true));
    if (
      !sectionNames.includes(name) ||
      sections.has(name) ||
      !Number.isSafeInteger(start) ||
      start < bootstrapSize ||
      !Number.isSafeInteger(size) ||
      size < 8 ||
      size > toc - start
    )
      throw new Error('The USDC structural section layout is invalid.');
    const entries = view.getBigUint64(start, true);
    if (
      entries > BigInt(limit) ||
      (name === 'TOKENS' && (size < 24 || view.getBigUint64(start + 8, true) > BigInt(maxBytes)))
    )
      throw new Error('The USDC structure exceeds editing limits.');
    sections.add(name);
    ranges.push([start, start + size]);
  }
  ranges.sort(([left], [right]) => left - right);
  if (ranges.some(([start], index) => index > 0 && start < ranges[index - 1][1]))
    throw new Error('The USDC structural sections overlap.');
  return ranges[0][0];
}

function defaults(parser: CrateParser, fieldSetIndex: number) {
  const found: number[] = [];
  for (let i = fieldSetIndex; i < parser.fieldSets.length; i++) {
    if (i - fieldSetIndex >= 10_000) throw new Error('The USDC property field set is oversized.');
    const fieldIndex = parser.fieldSets[i];
    if (fieldIndex === -1 || fieldIndex === 0xffffffff) return found;
    const field = parser.fields[fieldIndex];
    if (!field) throw new Error('The USDC field index is invalid.');
    if (parser.tokens[field.tokenIndex] === 'default') found.push(fieldIndex);
  }
  throw new Error('The USDC property field set is truncated.');
}

function same(before: unknown, after: unknown, depth = 0): boolean {
  if (Object.is(before, after)) return true;
  if (
    !before ||
    !after ||
    typeof before !== 'object' ||
    typeof after !== 'object' ||
    before.constructor !== after.constructor ||
    depth > 64
  )
    return false;
  if (Array.isArray(before) && Array.isArray(after))
    return (
      before.length === after.length && before.every((item, i) => same(item, after[i], depth + 1))
    );
  if (ArrayBuffer.isView(before) && ArrayBuffer.isView(after)) {
    if (before.byteLength !== after.byteLength) return false;
    const a = new Uint8Array(before.buffer, before.byteOffset, before.byteLength);
    const b = new Uint8Array(after.buffer, after.byteOffset, after.byteLength);
    return a.every((byte, i) => byte === b[i]);
  }
  const a = before as Record<string, unknown>;
  const b = after as Record<string, unknown>;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key], depth + 1))
  );
}

export function editUsdcNumeric(source: ArrayBuffer, edit: UsdcEdit): ArrayBuffer {
  const end = payloadEnd(source);
  const { primPath, property, value } = edit;
  if (!usdPrimPath.test(primPath)) throw new Error('Use an absolute USD prim path.');
  const path = `${primPath}.${property}`;
  const parser = new USDCParser() as CrateParser;
  const { specsByPath: before } = parser.parseData(source);
  const prim = before[primPath];
  const prior = before[path];
  if (
    prim?.specType !== 6 ||
    prior?.specType !== 1 ||
    !Object.hasOwn(prior.fields, 'default') ||
    prior.fields.timeSamples ||
    prior.fields.connectionPaths
  )
    throw new Error('Choose a locally authored, static USDC property with a default value.');

  const position = property === 'xformOp:translate';
  if (position) {
    const order = before[`${primPath}.xformOpOrder`]?.fields.default;
    if (
      !Array.isArray(value) ||
      value.length !== 3 ||
      value.some((number) => !Number.isFinite(number) || Math.abs(number) > 1e9) ||
      !Array.isArray(order) ||
      order.filter((op) => op === property).length !== 1 ||
      order.includes(`!invert!${property}`)
    )
      throw new Error('Choose an ordered USDC translation and give three finite coordinates.');
  } else {
    if (typeof value !== 'number') throw new Error('Enter a numeric USD dimension.');
    if (before[`${primPath}.extent`])
      throw new Error('Choose a dimension without an authored extent.');
    checkUsdDimensions(prim.fields.typeName, { [property]: value });
  }

  const target = parser.specs.filter((spec) => parser.paths[spec.pathIndex] === path);
  if (target.length !== 1) throw new Error('The USDC property is ambiguous.');
  const fields = defaults(parser, target[0].fieldSetIndex);
  if (fields.length !== 1) throw new Error('The USDC property default is ambiguous.');
  const fieldIndex = fields[0];
  const rep = parser.fields[fieldIndex].valueRep;
  if (
    rep.isArray ||
    rep.isCompressed ||
    rep.isInlined ||
    !(position ? [23, 24] : [8, 9]).includes(rep.typeEnum)
  )
    throw new Error('This USDC property needs an existing uncompressed numeric payload.');
  const double = rep.typeEnum === 9 || rep.typeEnum === 23;
  const width = double ? 8 : 4;
  const coordinates = Array.isArray(value) ? value : [value];
  const start = rep.payload;
  const next = start + width * coordinates.length;
  if (start < bootstrapSize || next > end)
    throw new Error('The USDC numeric payload is out of bounds.');
  // Crates deduplicate identical fields and values. Never modify a shared default.
  if (
    parser.fieldSets.indexOf(fieldIndex) !== parser.fieldSets.lastIndexOf(fieldIndex) ||
    parser.specs.some(
      (spec) => spec !== target[0] && spec.fieldSetIndex === target[0].fieldSetIndex,
    ) ||
    parser.fields.some(
      ({ valueRep }, index) =>
        index !== fieldIndex &&
        !valueRep.isInlined &&
        valueRep.payload >= start &&
        valueRep.payload < next,
    )
  )
    throw new Error('This USDC numeric payload is shared with another property.');

  const output = source.slice(0);
  const bytes = new DataView(output);
  const expected = coordinates.map((coordinate, index) => {
    const at = start + index * width;
    if (double) bytes.setFloat64(at, coordinate, true);
    else bytes.setFloat32(at, coordinate, true);
    return double ? coordinate : Math.fround(coordinate);
  });
  const { specsByPath: after } = new USDCParser().parseData(output);
  const changed = after[path]?.fields.default;
  after[path].fields.default = prior.fields.default;
  if (!same(changed, position ? expected : expected[0]) || !same(before, after))
    throw new Error('The USDC edit would change additional authored data.');
  return output;
}
