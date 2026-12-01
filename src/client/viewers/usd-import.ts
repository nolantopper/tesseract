import { loadUsdStage, usdImportFolder, type UsdSpecs } from './usd';
import type { UsdPlacement } from './usd-parts';
import { readUsdPackage } from './usdz-edits';

export type UsdAssetImportInput = UsdPlacement & {
  kind: 'import_usd_asset';
  name: string;
  parentPath?: string;
  sourcePrimPath?: string;
};
export type UsdAssetImport = UsdAssetImportInput & {
  source: { name: string; bytes: ArrayBuffer };
};

const rootPrim = /^\/[A-Za-z_][A-Za-z_0-9]*$/;
const renderable = new Set([
  'Mesh',
  'Points',
  'Cube',
  'Sphere',
  'Cylinder',
  'Cone',
  'Capsule',
  'Plane',
]);

function inTree(path: string, root: string) {
  return (
    path === root ||
    path.startsWith(root + '/') ||
    path.startsWith(root + '.') ||
    path.startsWith(root + '{')
  );
}

function canRenderTree(specs: UsdSpecs, root: string) {
  return Object.entries(specs).some(
    ([path, { fields }]) =>
      inTree(path, root) &&
      fields.active !== false &&
      (renderable.has(fields.typeName) || fields.references || fields.payload),
  );
}

function chooseSourcePrim(specs: UsdSpecs, requested?: string) {
  let path =
    requested ?? (specs['/'].fields.defaultPrim ? '/' + specs['/'].fields.defaultPrim : '');
  if (!path) {
    const roots = Object.keys(specs).filter(
      (name) => rootPrim.test(name) && canRenderTree(specs, name),
    );
    if (roots.length !== 1) throw new Error('Choose a top-level model prim in the source file.');
    [path] = roots;
  }
  if (
    !rootPrim.test(path) ||
    !specs[path] ||
    specs[path].fields.active === false ||
    !canRenderTree(specs, path)
  )
    throw new Error('Choose a top-level source prim with visible model geometry.');

  for (const [name, { fields }] of Object.entries(specs)) {
    if (!inTree(name, path)) continue;
    if (name.endsWith('.xformOpOrder') && fields.default?.includes('!resetXformStack!'))
      throw new Error('This USD model resets parent transforms and cannot be placed as an asset.');
    for (const paths of [fields.targetPaths, fields.connectionPaths]) {
      const values = Array.isArray(paths)
        ? paths
        : [
            ...(paths?.explicitItems ?? []),
            ...(paths?.addedItems ?? []),
            ...(paths?.prependedItems ?? []),
            ...(paths?.appendedItems ?? []),
          ];
      if (
        values.some(
          (value: unknown) =>
            typeof value !== 'string' ||
            (value.startsWith('/') && !inTree(value, path)) ||
            value.includes('../') ||
            [...value.matchAll(/<([^>]+)>/g)].some(
              ([, target]) => target.startsWith('/') && !inTree(target, path),
            ),
        )
      )
        throw new Error(
          'The source prim has targets outside its model tree. Import a self-contained model prim.',
        );
    }
  }
  return path;
}

function referenceFrom(rootLayer: string, assetLayer: string, sourcePrim: string) {
  if (!rootPrim.test(sourcePrim) || /[@<>\[\]\r\n?#]/.test(assetLayer))
    throw new Error('Unsupported USD asset reference path.');
  const from = rootLayer.split('/').slice(0, -1);
  const to = assetLayer.split('/');
  let common = 0;
  while (common < from.length && common < to.length - 1 && from[common] === to[common]) common++;
  const prefix = common === from.length ? './' : '../'.repeat(from.length - common);
  return `@${prefix}${to.slice(common).join('/')}@<${sourcePrim}>`;
}

export function packagedUsdReference(
  references: unknown,
  layerPaths: ReadonlyMap<string, string>,
  entries: ReadonlyMap<string, ArrayBuffer>,
  rootLayer: string,
) {
  const reference = Array.isArray(references) && references.length === 1 && references[0];
  const match = typeof reference === 'string' && /^@([^@]+)@<(\/[^<>]+)>$/.exec(reference);
  const assetLayer = match ? layerPaths.get(match[1]) : undefined;
  if (!match || !assetLayer?.startsWith(`${usdImportFolder}/`) || !entries.has(assetLayer))
    return undefined;
  return referenceFrom(rootLayer, assetLayer, match[2]);
}

function getBasis(
  source: Record<string, unknown>,
  destination: Record<string, unknown>,
): UsdPlacement {
  const units = (fields: Record<string, unknown>) => {
    const unit = fields.metersPerUnit ?? 0.01;
    if (typeof unit !== 'number' || !Number.isFinite(unit) || unit <= 0)
      throw new Error('USD stage units must be finite and positive.');
    return unit;
  };
  const up = (fields: Record<string, unknown>) => {
    const axis = fields.upAxis ?? 'Y';
    if (axis !== 'Y' && axis !== 'Z') throw new Error('USD stage up axis must be Y or Z.');
    return axis;
  };
  const scale = units(source) / units(destination);
  if (scale < 1e-6 || scale > 1e6) throw new Error('The USD unit conversion is out of range.');
  const from = up(source);
  const to = up(destination);
  return {
    ...(scale === 1 ? {} : { scale }),
    ...(from === to ? {} : { rotationDegrees: [from === 'Z' ? -90 : 90, 0, 0] }),
  };
}

export async function embedUsdAsset(
  edit: UsdAssetImport,
  entries: Map<string, ArrayBuffer>,
  rootLayer: string,
  destination: Record<string, unknown>,
) {
  const { bytes, name } = edit.source;
  const members = /\.usdz$/i.test(name) ? await readUsdPackage(bytes) : undefined;
  const { layer, rootName, hasAssetAttributes } = await loadUsdStage(
    bytes,
    async () => {
      throw new Error('Package the source model and its linked files as a USDZ first.');
    },
    name,
  );
  if (!members && hasAssetAttributes)
    throw new Error('Package the source model and its linked assets as a USDZ first.');
  const sourcePrim = chooseSourcePrim(layer.specsByPath, edit.sourcePrimPath);
  const basis = getBasis(layer.specsByPath['/'].fields, destination);
  const occupied = new Set(
    [...entries.keys()].flatMap((path) => {
      const [folder, id] = path.split('/');
      return folder === usdImportFolder ? [id] : [];
    }),
  );
  let id = 1;
  while (occupied.has(String(id))) id++;
  const directory = `${usdImportFolder}/${id}`;
  const reference = referenceFrom(rootLayer, `${directory}/${rootName}`, sourcePrim);
  for (const [path, data] of members ?? [[rootName, bytes] as const])
    entries.set(`${directory}/${path}`, data);
  return { reference, basis };
}
