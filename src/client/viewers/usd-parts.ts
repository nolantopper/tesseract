import type { UsdSpecs } from './usd';
import { usdAssetRoot, usdPrimPath } from './usd';

export type XYZ = [number, number, number];
export const usdShapes = ['Cube', 'Sphere', 'Cylinder', 'Cone', 'Capsule', 'Plane'] as const;
export type UsdDimensions = Partial<
  Record<'size' | 'radius' | 'height' | 'width' | 'length', number>
>;
export type UsdPlacement = { translation?: XYZ; rotationDegrees?: XYZ; scale?: number };
export type UsdPartEdit =
  | ({
      kind: 'add_usd_part';
      primPath: string;
      shape:
        | { type: (typeof usdShapes)[number]; dimensions?: UsdDimensions }
        | { type: 'Mesh'; points: XYZ[]; triangles: XYZ[] };
      color?: string;
    } & UsdPlacement)
  | ({ kind: 'duplicate_usd_part'; primPath: string; name: string } & UsdPlacement)
  | { kind: 'remove_usd_part'; primPath: string; restore?: boolean };

const shapeDimensions: Record<(typeof usdShapes)[number], (keyof UsdDimensions)[]> = {
  Cube: ['size'],
  Sphere: ['radius'],
  Cylinder: ['radius', 'height'],
  Cone: ['radius', 'height'],
  Capsule: ['radius', 'height'],
  Plane: ['width', 'length'],
};

export function checkUsdDimensions(type: string, dimensions: UsdDimensions) {
  const fields = shapeDimensions[type as keyof typeof shapeDimensions];
  const entries = Object.entries(dimensions);
  if (
    !Object.hasOwn(shapeDimensions, type) ||
    !entries.length ||
    entries.some(
      ([key, value]) =>
        !fields.includes(key as keyof UsdDimensions) ||
        !Number.isFinite(value) ||
        value <= 0 ||
        value > 1e9,
    )
  )
    throw new Error(`Invalid dimensions for a USD ${type || 'prim'}.`);
  return entries;
}

const tuple = (values: readonly number[]) => `(${values.join(', ')})`;

export function usdDisplayColor(color: string) {
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new Error('Use a hexadecimal USD display color.');
  return `[${tuple(
    color
      .slice(1)
      .match(/../g)!
      .map((pair) => parseInt(pair, 16) / 255),
  )}]`;
}

function property(type: string, name: string, value: string) {
  return `${type} ${name} = ${value}`;
}

function define(type: string, name: string, properties: string[], metadata: string[] = []) {
  const indent = (value: string) =>
    value
      .split('\n')
      .map((line) => `    ${line}`)
      .join('\n');
  const header = type ? `def ${type} "${name}"` : `def "${name}"`;
  return [
    ...(metadata.length ? [`${header} (`, ...metadata.map(indent), ')'] : [header]),
    '{',
    ...properties.map(indent),
    '}',
  ].join('\n');
}

function placement(edit: UsdPlacement) {
  const { translation, rotationDegrees, scale } = edit;
  const ops = [
    ...(translation ? [['translate', translation] as const] : []),
    ...(rotationDegrees ? [['rotateXYZ', rotationDegrees] as const] : []),
    ...(scale !== undefined ? [['scale', [scale, scale, scale]] as const] : []),
  ];
  const properties = ops.map(([op, value]) => property('double3', `xformOp:${op}`, tuple(value)));
  if (ops.length)
    properties.push(
      property(
        'uniform token[]',
        'xformOpOrder',
        JSON.stringify(ops.map(([op]) => `xformOp:${op}`)),
      ),
    );
  return properties;
}

const assetRootMarker = property('custom bool', usdAssetRoot, 'true');

export function makeUsdAsset(
  name: string,
  placementEdit: UsdPlacement,
  reference: string,
  basis: UsdPlacement,
) {
  return define('Xform', name, [
    assetRootMarker,
    ...placement(placementEdit),
    define('Xform', '__Basis', [
      ...placement(basis),
      define('', '__Asset', [], [`prepend references = ${reference}`]),
    ]),
  ]);
}

export function makeUsdPart(edit: Extract<UsdPartEdit, { kind: 'add_usd_part' }>) {
  const { shape, color } = edit;
  const properties = placement(edit);
  if (shape.type === 'Mesh') {
    const { points, triangles } = shape;
    if (
      points.length < 3 ||
      !triangles.length ||
      points.some((point) => point.some((n) => !Number.isFinite(Math.fround(n)))) ||
      triangles.some(
        (face) =>
          new Set(face).size !== 3 ||
          face.some((i) => !Number.isSafeInteger(i) || i < 0 || i >= points.length),
      )
    )
      throw new Error('USD mesh needs finite points and triangles with three valid point indices.');
    properties.push(
      property('point3f[]', 'points', `[${points.map(tuple).join(', ')}]`),
      property('int[]', 'faceVertexCounts', `[${triangles.map(() => 3).join(', ')}]`),
      property('int[]', 'faceVertexIndices', `[${triangles.flat().join(', ')}]`),
      property('uniform token', 'subdivisionScheme', '"none"'),
    );
  } else if (shape.dimensions) {
    properties.push(
      ...checkUsdDimensions(shape.type, shape.dimensions).map(([name, value]) =>
        property('double', name, String(value)),
      ),
    );
  }
  if (color)
    properties.push(property('color3f[]', 'primvars:displayColor', usdDisplayColor(color)));
  return define(shape.type, edit.primPath.split('/').at(-1)!, properties);
}

// Copy only geometry, surface, and transform attributes. Animation and skin bindings stay on
// the source. Material bindings on the new geometry refer to the existing material prims.
const surface = new Set([
  'points',
  'normals',
  'extent',
  'faceVertexCounts',
  'faceVertexIndices',
  'subdivisionScheme',
  'orientation',
  'doubleSided',
  'holeIndices',
  'creaseIndices',
  'creaseLengths',
  'creaseSharpnesses',
  'cornerIndices',
  'cornerSharpnesses',
  'interpolateBoundary',
  'faceVaryingLinearInterpolation',
  'triangleSubdivisionRule',
  'visibility',
  'axis',
  'size',
  'radius',
  'height',
  'width',
  'length',
  'indices',
  'familyName',
  'elementType',
  'subsetFamily:materialBind:familyType',
  'xformOpOrder',
]);
const interpolation = new Set(['constant', 'uniform', 'vertex', 'varying', 'faceVarying']);
const copyable = new Set<string>(['Xform', 'Scope', 'Mesh', 'GeomSubset', ...usdShapes]);
const vectorType = /^(?:[a-zA-Z_]+)([234])(?:[dfhi])?$/;
const safeName = /^[a-zA-Z_][a-zA-Z_0-9:]*$/;

function serialize(type: string, value: unknown): string {
  const array = type.endsWith('[]');
  const item = array ? type.slice(0, -2) : type;
  const values = Array.isArray(value)
    ? value
    : ArrayBuffer.isView(value) && !(value instanceof DataView)
      ? Array.from(value as unknown as ArrayLike<number>)
      : [value];
  const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
  const width = Number(vectorType.exec(item)?.[1] ?? (item === 'matrix4d' ? 16 : 0));
  if (
    width &&
    values.length % width === 0 &&
    (array || values.length === width) &&
    values.every(number)
  ) {
    const rows = [];
    for (let i = 0; i < values.length; i += width) {
      const part = values.slice(i, i + width);
      rows.push(
        width === 16
          ? `(${[0, 4, 8, 12].map((offset) => tuple(part.slice(offset, offset + 4))).join(', ')})`
          : tuple(part),
      );
    }
    return array ? `[${rows.join(', ')}]` : rows[0];
  }
  if (!width && (array || values.length === 1)) {
    if (
      /^(?:token|string)$/.test(item) &&
      values.every((item) => typeof item === 'string' && !/[\x00-\x1f]/.test(item))
    )
      return array ? JSON.stringify(values) : JSON.stringify(values[0]);
    if (
      item === 'bool' &&
      values.every((value) => typeof value === 'boolean' || value === 0 || value === 1)
    ) {
      const booleans = values.map(Boolean);
      return array ? JSON.stringify(booleans) : String(booleans[0]);
    }
    if (/^(?:double|float|half|int|uint)$/.test(item) && values.every(number))
      return array ? `[${values.join(', ')}]` : String(values[0]);
  }
  throw new Error(`Unsupported USD attribute type or value: ${type}.`);
}

export function duplicateUsdPart(
  edit: Extract<UsdPartEdit, { kind: 'duplicate_usd_part' }>,
  specs: UsdSpecs,
  packagedReference?: (path: string) => string | undefined,
) {
  const { primPath, name } = edit;
  const children = new Map<string, string[]>();
  const properties = new Map<string, string[]>();
  const bound = new Set<string>();
  for (const [path, spec] of Object.entries(specs)) {
    if (path !== primPath && !path.startsWith(`${primPath}/`) && !path.startsWith(`${primPath}.`))
      continue;
    const dot = path.indexOf('.');
    if (dot < 0) {
      if (spec.specType === 6 && path !== primPath && usdPrimPath.test(path)) {
        const parent = path.slice(0, path.lastIndexOf('/'));
        const siblings = children.get(parent) ?? [];
        siblings.push(path);
        children.set(parent, siblings);
      }
      continue;
    }
    const owner = path.slice(0, dot);
    if (!usdPrimPath.test(owner)) continue;
    const key = path.slice(dot + 1);
    const fields = spec.fields;
    let line: string;
    if (key === 'material:binding') {
      const targets = fields.targetPaths?.explicitItems ?? fields.targetPaths;
      if (
        !Array.isArray(targets) ||
        targets.length !== 1 ||
        !usdPrimPath.test(targets[0]) ||
        specs[targets[0]]?.fields.typeName !== 'Material'
      )
        throw new Error('The source has an unsupported USD material binding.');
      line = `rel material:binding = <${targets[0]}>`;
      bound.add(owner);
    } else {
      if (
        !safeName.test(key) ||
        (!surface.has(key) &&
          key !== usdAssetRoot &&
          !key.startsWith('xformOp:') &&
          (!key.startsWith('primvars:') || key.startsWith('primvars:skel:')))
      )
        continue;
      if (fields.timeSamples || fields.connectionPaths || typeof fields.typeName !== 'string')
        throw new Error(`The source has an unsupported USD attribute: ${key}.`);
      if (fields.default === undefined) continue;
      line =
        key === usdAssetRoot
          ? assetRootMarker
          : property(fields.typeName, key, serialize(fields.typeName, fields.default));
      if (interpolation.has(fields.interpolation))
        line += ` (\n    interpolation = "${fields.interpolation}"\n)`;
    }
    const list = properties.get(owner) ?? [];
    list.push(line);
    properties.set(owner, list);
  }
  let count = 0;
  const copy = (path: string, depth: number): string => {
    if (++count > 256 || depth > 32)
      throw new Error('The USD part has too many descendants to duplicate.');
    const fields = specs[path].fields;
    const reference = packagedReference?.(path);
    if (
      (!copyable.has(fields.typeName) && !(reference && fields.typeName === '')) ||
      (fields.references && !reference) ||
      fields.payload ||
      fields.variantSelection ||
      fields.active === false
    )
      throw new Error(`Unsupported USD prim in this part: ${path}.`);
    const items = [
      ...(properties.get(path) ?? []),
      ...(children.get(path) ?? []).map((child) => copy(child, depth + 1)),
    ];
    return define(fields.typeName, path.split('/').at(-1)!, items, [
      ...(bound.has(path) ? ['prepend apiSchemas = ["MaterialBindingAPI"]'] : []),
      ...(reference ? [`prepend references = ${reference}`] : []),
    ]);
  };
  return define('Xform', name, [
    ...(specs[`${primPath}.${usdAssetRoot}`]?.fields.default === true ? [assetRootMarker] : []),
    ...placement(edit),
    copy(primPath, 0),
  ]);
}
