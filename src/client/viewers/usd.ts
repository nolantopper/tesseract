import { modelLimits } from '../../shared/preview-limits';
import {
  BoxGeometry,
  Color,
  SRGBColorSpace,
  type MeshStandardMaterial,
  BufferGeometry,
  Float32BufferAttribute,
  Points,
  PointsMaterial,
  Group,
  CapsuleGeometry,
  ConeGeometry,
  CylinderGeometry,
  SphereGeometry,
  PlaneGeometry,
  Mesh,
  Matrix4,
  Texture,
  type Object3D,
} from 'three';
import { USDAParser } from 'three/examples/jsm/loaders/usd/USDAParser.js';
import { CrateArrayParser as USDCParser } from './usdc-parser';
import { USDComposer } from 'three/examples/jsm/loaders/usd/USDComposer.js';
import { decodeZipEntry, indexZip, readZipEntry } from '../../shared/zip';
import {
  embeddedModelImage,
  modelTextureSlots,
  readModelImage,
  type ModelImage,
} from './model-textures';

type Layer = ReturnType<USDAParser['parseData']>;
export type UsdSpecs = Layer['specsByPath'];
type LoadAsset = (path: string) => Promise<ArrayBuffer>;
const maxBytes = modelLimits.inputBytes;
const maxValues = 18_000_000;
const isCrate = (data: ArrayBuffer) => new TextDecoder().decode(data.slice(0, 8)) === 'PXR-USDC';
const layerName = (path: string) => /\.(usd|usda|usdc)$/i.test(path);
export const usdPrimPath = /^(?:\/[A-Za-z_][A-Za-z_0-9]*)+$/;
export const usdAdjustment = 'xformOp:transform:tesseract';
export const usdAssetRoot = 'tesseract:assetRoot';
export const usdImportFolder = '__tesseract_imports';

// Avoid rebuilding large numeric arrays one character at a time when the layer
// contains neither block comments nor multiline strings.
class PreviewUSDAParser extends USDAParser {
  tree: Record<string, any> = {};
  override parseText(text: string) {
    this.tree = super.parseText(text);
    return this.tree;
  }
  override _stripBlockComments(text: string) {
    return text.includes('/*') ? super._stripBlockComments(text) : text;
  }
  override _collapseTripleQuotedStrings(text: string) {
    return /"{3}|'{3}/.test(text) ? super._collapseTripleQuotedStrings(text) : text;
  }
}

function applyTextPrimMetadata(tree: Record<string, unknown>, specs: UsdSpecs, parent = '') {
  for (const [key, value] of Object.entries(tree)) {
    const name = /^(?:def|over)\s+(?:[\w:]+\s+)?"([A-Za-z_][A-Za-z_0-9]*)"$/.exec(key)?.[1];
    if (!name || !value || typeof value !== 'object') continue;
    const path = `${parent}/${name}`;
    const body = value as Record<string, unknown>;
    const fields = specs[path]?.fields;
    if (fields && (body.active === 'false' || body.active === 'true'))
      fields.active = body.active === 'true';
    if (fields && body[`custom bool ${usdAssetRoot}`] === 'true') {
      specs[`${path}.${usdAssetRoot}`] = {
        specType: 1,
        fields: { typeName: 'bool', default: true },
      };
    }
    applyTextPrimMetadata(body, specs, path);
  }
}

function resolvePath(base: string, relative: string, packaged: boolean) {
  if (!relative || relative.length > 4096 || /[\\\0?#]|^[a-z][a-z0-9+.-]*:|^\//i.test(relative))
    throw new Error(`Unsupported USD asset path: ${relative.slice(0, 120)}`);
  const parts = base.split('/').slice(0, -1);
  for (const part of relative.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
    else if (part === '..' && packaged) throw new Error('USD asset escapes its package.');
    else parts.push(part);
  }
  return parts.join('/');
}

// The Three.js composer wraps a referenced prim under the local prim. Their
// purpose opinions apply to the same USD prim, with the local opinion stronger.
const authoredPurposes = new WeakMap<Object3D, string>();
const referenceRoots = new WeakSet<Object3D>();
function setPurpose(object: Object3D, purpose: string) {
  authoredPurposes.set(object, purpose);
  for (const child of object.children) if (referenceRoots.has(child)) setPurpose(child, purpose);
}

function omitGuideGeometry(parent: Object3D, inherited = 'default'): boolean {
  let omitted = false;
  for (const child of [...parent.children]) {
    const purpose = authoredPurposes.get(child) ?? inherited;
    if (omitGuideGeometry(child, purpose)) omitted = true;
    if (purpose !== 'guide' || !(child instanceof Mesh || child instanceof Points)) continue;
    const transform = new Group().copy(child, false);
    while (child.children.length) transform.add(child.children[0]);
    parent.remove(child);
    if (transform.children.length) parent.add(transform);
    omitted = true;
  }
  return omitted;
}

class StaticUsdComposer extends USDComposer {
  constructor(
    private texturePaths: ReadonlyMap<string, string>,
    private exposePaths = true,
  ) {
    super();
  }

  _applyPreviewSurface(material: MeshStandardMaterial, path: string) {
    super._applyPreviewSurface(material, path);
    this.saveFallback(material, path, 'inputs:diffuseColor');
  }
  _applyOpenPBRSurface(material: MeshStandardMaterial, path: string) {
    super._applyOpenPBRSurface(material, path);
    this.saveFallback(material, path, 'inputs:base_color');
  }
  private saveFallback(material: MeshStandardMaterial, path: string, field: string) {
    const color = this._getAttributes(path)[field];
    if (material.map && Array.isArray(color) && color.length >= 3)
      material.userData.usdFallbackColor = new Color()
        .setRGB(color[0], color[1], color[2], SRGBColorSpace)
        .toArray();
  }

  _loadTexture(
    path: string,
    attrs: Record<string, unknown> | null,
    transform: Record<string, unknown> | null,
  ) {
    const source = this.texturePaths.get(path.replace(/^@|@$/g, ''));
    if (!source) return null;
    const texture = new Texture();
    Reflect.set(texture.userData, embeddedModelImage, source);
    texture.userData.rawColor = attrs?.['inputs:sourceColorSpace'] === 'raw';
    if (attrs) {
      texture.wrapS = this._getWrapMode(attrs['inputs:wrapS']);
      texture.wrapT = this._getWrapMode(attrs['inputs:wrapT']);
    }
    this._applyTextureTransforms(texture, transform);
    return texture;
  }

  applyTransform(object: Object3D, fields: Record<string, any>, attrs: Record<string, any> = {}) {
    const order = attrs.xformOpOrder ?? fields.xformOpOrder;
    const offset = attrs[usdAdjustment] ?? fields[usdAdjustment];
    if (!Array.isArray(order) || !Array.isArray(offset) || offset.length !== 16) {
      super.applyTransform(object, fields, attrs);
      return;
    }
    const index = order[0] === '!resetXformStack!' ? 1 : 0;
    if (order[index] !== usdAdjustment) {
      super.applyTransform(object, fields, attrs);
      return;
    }
    const original = order.filter((op) => op !== usdAdjustment);
    // Keep an empty authored stack distinct from the composer's unordered legacy fallback.
    super.applyTransform(object, fields, {
      ...attrs,
      xformOpOrder: original.length ? original : ['!resetXformStack!'],
    });
    object.matrix.premultiply(new Matrix4().fromArray(offset));
    object.matrix.decompose(object.position, object.quaternion, object.scale);
    object.matrixAutoUpdate = false;
  }

  _buildHierarchy(parent: Object3D, path: string) {
    const start = parent.children.length;
    super._buildHierarchy(parent, path);
    for (const child of parent.children.slice(start)) {
      const prim = path === '/' ? `/${child.name}` : `${path}/${child.name}`;
      const spec = this.specsByPath[prim];
      if (!spec || spec.specType !== 6) continue;
      const purpose = this.specsByPath[`${prim}.purpose`]?.fields.default;
      if (typeof purpose === 'string') setPurpose(child, purpose);
      else {
        const roots = child.children.filter((node) => referenceRoots.has(node));
        const inherited = roots.length === 1 ? authoredPurposes.get(roots[0]) : undefined;
        if (inherited) authoredPurposes.set(child, inherited);
      }
      if (this.exposePaths && usdPrimPath.test(prim) && prim.length <= 4096)
        child.userData.usdPrimPath ??= prim;
      if (
        child.userData.usdPrimPath &&
        this.specsByPath[`${prim}.${usdAssetRoot}`]?.fields.default === true
      ) {
        child.traverse((part) => {
          if (part instanceof Mesh || part instanceof Points) part.userData.usdPrimPath = prim;
        });
      }
      if (spec.fields.typeName !== 'Points') continue;
      const positions = this.specsByPath[`${prim}.points`]?.fields.default as number[] | undefined;
      if (!positions?.length) continue;
      if (
        positions.length % 3 ||
        positions.length > maxValues ||
        positions.some((n) => !Number.isFinite(n))
      )
        throw new Error('USD point cloud contains invalid coordinates.');
      const geometry = new BufferGeometry();
      geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
      const points = new Points(geometry, new PointsMaterial({ size: 3, sizeAttenuation: false }));
      points.name = child.name;
      child.add(points);
    }
  }

  _findSingleMesh() {
    return null;
  }

  _resolveReference(reference: string, variants: Record<string, string> = {}) {
    const match = reference.match(/@([^@]+)@(?:\s*<([^>]+)>)?/);
    if (!match) throw new Error('Internal USD references are not supported in this preview.');
    const layer: Layer | undefined = this.assets[match[1]];
    if (!layer) throw new Error(`USD layer is missing: ${match[1]}`);
    // Referenced stages share the root stage axes; keep each prim's own transform intact.
    const root = layer.specsByPath['/'];
    const nested: Layer = {
      specsByPath: {
        ...layer.specsByPath,
        '/': { ...root, fields: { ...root?.fields, upAxis: 'Y' } },
      },
    };
    const object = new StaticUsdComposer(this.texturePaths, false).compose(nested, this.assets, {
      ...variants,
      ...this.externalVariantSelections,
    });
    const targetPath: string | undefined = match[2] ?? root?.fields.defaultPrim;
    if (!targetPath) {
      for (const child of object.children) referenceRoots.add(child);
      return object;
    }
    let target: Object3D | undefined = object;
    for (const name of targetPath.split('/').filter(Boolean))
      target = target?.children.find((child) => child.name === name);
    if (!target) throw new Error(`USD reference prim is missing: ${targetPath}`);
    target.removeFromParent();
    referenceRoots.add(target);
    return new Group().add(target);
  }
}

function mergeLayers(weak: Layer, strong: Layer): Layer {
  const result: Layer = { specsByPath: { ...weak.specsByPath } };
  for (const [path, spec] of Object.entries(strong.specsByPath)) {
    const prior = result.specsByPath[path];
    const fields = { ...prior?.fields, ...spec.fields };
    if (spec.fields.typeName === '' && prior?.fields.typeName)
      fields.typeName = prior.fields.typeName;
    if (prior?.fields.primChildren || spec.fields.primChildren)
      fields.primChildren = [
        ...new Set([...(spec.fields.primChildren ?? []), ...(prior?.fields.primChildren ?? [])]),
      ];
    result.specsByPath[path] = { ...spec, fields };
  }
  return result;
}

function addPrimitives(layer: Layer, warnings: Set<string>) {
  for (const [path, spec] of Object.entries(layer.specsByPath)) {
    if (spec.specType !== 6 || path === '/') continue;
    const type = spec.fields.typeName;
    const value = (name: string, fallback: number) => {
      const result = layer.specsByPath[`${path}.${name}`]?.fields.default ?? fallback;
      if (typeof result !== 'number' || !Number.isFinite(result) || result <= 0 || result > 1e9)
        throw new Error(`Invalid USD ${type} ${name}.`);
      return result;
    };
    let geometry: BufferGeometry | undefined;
    if (type === 'Cube')
      geometry = new BoxGeometry(value('size', 2), value('size', 2), value('size', 2));
    else if (type === 'Sphere') geometry = new SphereGeometry(value('radius', 1), 24, 16);
    else if (type === 'Cylinder')
      geometry = new CylinderGeometry(
        value('radius', 1),
        value('radius', 1),
        value('height', 2),
        24,
      );
    else if (type === 'Cone')
      geometry = new ConeGeometry(value('radius', 1), value('height', 2), 24);
    else if (type === 'Capsule')
      geometry = new CapsuleGeometry(value('radius', 0.5), value('height', 1), 8, 24);
    else if (type === 'Plane') geometry = new PlaneGeometry(value('width', 2), value('length', 2));
    else if (
      ['BasisCurves', 'NurbsCurves', 'NurbsPatch', 'PointInstancer', 'Volume', 'TetMesh'].includes(
        type,
      )
    )
      warnings.add(`${type} geometry is not supported in this static USD preview.`);
    if (!geometry) continue;
    if (!['Cube', 'Sphere'].includes(type)) {
      const axis = layer.specsByPath[`${path}.axis`]?.fields.default ?? 'Z';
      if (!['X', 'Y', 'Z'].includes(axis)) throw new Error(`Invalid USD ${type} axis.`);
      if (type === 'Plane') {
        if (axis === 'X') geometry.rotateY(Math.PI / 2);
        else if (axis === 'Y') geometry.rotateX(-Math.PI / 2);
      } else {
        if (axis === 'Z') geometry.rotateX(Math.PI / 2);
        else if (axis === 'X') geometry.rotateZ(-Math.PI / 2);
      }
    }
    const position = geometry.getAttribute('position');
    const index = geometry.index?.array ?? Array.from({ length: position.count }, (_, i) => i);
    spec.fields.typeName = 'Mesh';
    const attribute = (name: string, typeName: string, data: number[]) => {
      layer.specsByPath[`${path}.${name}`] = { specType: 1, fields: { default: data, typeName } };
    };
    attribute('points', 'point3f[]', Array.from(position.array));
    attribute('faceVertexIndices', 'int[]', Array.from(index));
    attribute(
      'faceVertexCounts',
      'int[]',
      Array.from({ length: index.length / 3 }, () => 3),
    );
    geometry.dispose();
  }
}

function validateLayer(layer: Layer) {
  if (Object.keys(layer.specsByPath).length > 100_000)
    throw new Error('USD scene has too many properties.');
  for (const [path, spec] of Object.entries(layer.specsByPath)) {
    const value = spec.fields.default;
    if (Array.isArray(value) || ArrayBuffer.isView(value)) {
      const numbers = value as ArrayLike<unknown>;
      if (numbers.length > maxValues) throw new Error('USD geometry exceeds the vertex limit.');
      if (
        path.endsWith('.points') ||
        path.endsWith('.faceVertexIndices') ||
        path.endsWith('.faceVertexCounts')
      ) {
        for (let i = 0; i < numbers.length; i++)
          if (typeof numbers[i] !== 'number' || !Number.isFinite(numbers[i]))
            throw new Error('USD geometry contains invalid values.');
      }
    }
    if (spec.fields.typeName === 'Mesh') {
      const positions = layer.specsByPath[`${path}.points`]?.fields.default as number[] | undefined;
      const indices = layer.specsByPath[`${path}.faceVertexIndices`]?.fields.default as
        number[] | undefined;
      const counts = layer.specsByPath[`${path}.faceVertexCounts`]?.fields.default as
        number[] | undefined;
      if (positions && (positions.length % 3 || positions.length > maxValues))
        throw new Error('USD mesh has an invalid point count.');
      if (
        indices &&
        (!positions ||
          indices.some(
            (index) => !Number.isSafeInteger(index) || index < 0 || index >= positions.length / 3,
          ))
      )
        throw new Error('USD mesh has an invalid face index.');
      if (
        counts &&
        (!indices ||
          counts.some((count) => !Number.isSafeInteger(count) || count < 3) ||
          counts.reduce((sum, count) => sum + count, 0) !== indices.length)
      )
        throw new Error('USD mesh face sizes do not match its indices.');
    }
  }
}

export async function loadUsdStage(
  data: ArrayBuffer,
  loadAsset: LoadAsset,
  name = 'scene.usd',
  previewTextures = false,
) {
  if (data.byteLength > maxBytes) throw new Error('USD exceeds the 128 MiB preview limit.');
  const warnings = new Set<string>();
  const assets: Record<string, Layer> = Object.create(null);
  const packageFiles = new Map<string, ArrayBuffer>();
  const texturePaths = new Map<string, string>();
  let readPackageImage: ((path: string) => Promise<ArrayBuffer | undefined>) | undefined;
  const loading = new Set<string>();
  const layers = new Map<string, Layer>();
  const aliases = new Map<string, string>();
  let totalBytes = 0;
  let hasAssetAttributes = false;
  const packaged = new Uint8Array(data)[0] === 0x50 && new Uint8Array(data)[1] === 0x4b;
  let rootName = name.split(/[\\/]/).at(-1) || 'scene.usd';
  if (packaged) {
    const read = async (offset: number, length: number) => data.slice(offset, offset + length);
    const zip = await indexZip(data.byteLength, read);
    const entries = [...zip.entries.values()].filter((entry) => !entry.directory);
    if (!entries.length || !layerName(entries[0].path))
      throw new Error('USDZ must begin with a USD root layer.');
    rootName = entries[0].path;
    const expanded = entries.reduce((sum, entry) => sum + entry.size, 0);
    if (expanded > modelLimits.assetBytes)
      throw new Error('USDZ expands beyond the 256 MiB preview limit.');
    for (const entry of entries) {
      if (!layerName(entry.path)) continue;
      packageFiles.set(
        entry.path,
        decodeZipEntry(await readZipEntry(entry, read, maxBytes), entry),
      );
    }
    if (previewTextures)
      readPackageImage = async (path) => {
        const entry = zip.entries.get(path);
        if (entry && !entry.directory)
          return decodeZipEntry(await readZipEntry(entry, read, maxBytes), entry);
      };
  }

  const texturePath = (layer: string, value: unknown) => {
    if (!previewTextures || typeof value !== 'string') return;
    try {
      const path = resolvePath(layer, value.replace(/^@|@$/g, ''), packaged);
      // Separate the composer's sampler cache for distinct shader bindings of the same image.
      const alias = `tesseract-usdz-texture-${texturePaths.size}`;
      texturePaths.set(alias, path);
      return alias;
    } catch {
      return;
    }
  };

  const load = async (path: string, bytes?: ArrayBuffer): Promise<Layer> => {
    if (loading.has(path)) throw new Error(`Cyclic USD layer reference: ${path}`);
    if (layers.has(path)) return layers.get(path)!;
    if (!aliases.has(path)) aliases.set(path, `layer-${aliases.size}.usd`);
    if (Object.keys(assets).length + loading.size >= 128)
      throw new Error('USD references exceed 128 layers.');
    loading.add(path);
    try {
      bytes ??= packageFiles.get(path);
      if (!bytes) {
        if (packaged) throw new Error(`USD layer is missing from the package: ${path}`);
        try {
          bytes = await loadAsset(path);
        } catch (error) {
          throw new Error(
            `Couldn’t load USD layer ${JSON.stringify(path)}: ${error instanceof Error ? error.message : 'missing asset'}`,
          );
        }
      }
      totalBytes += bytes.byteLength;
      if (totalBytes > maxBytes) throw new Error('USD layers exceed the 128 MiB preview limit.');
      let layer: Layer;
      let subLayers: string[] = [];
      if (isCrate(bytes)) {
        layer = new USDCParser().parseData(bytes);
        const sub = layer.specsByPath['/']?.fields.subLayers;
        if (Array.isArray(sub)) subLayers = sub.map(String);
      } else {
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          throw new Error('USD layer is neither valid USDA text nor a USDC crate.');
        }
        if (!/^\uFEFF?#usda 1\.0(?:\r?\n|$)/.test(text))
          throw new Error('USD layer header is invalid.');
        const parser = new PreviewUSDAParser();
        // Treat authored overrides as sparse definitions so sublayer opinions can merge.
        layer = parser.parseData(text.replace(/^(\s*)over\s+/gm, '$1def '));
        const tree = parser.tree;
        const header = tree['#usda 1.0'];
        subLayers = [...String(header?.subLayers ?? '').matchAll(/@([^@]+)@/g)].map((m) => m[1]);
        if (typeof header?.metersPerUnit === 'string')
          layer.specsByPath['/'].fields.metersPerUnit = Number(header.metersPerUnit);
        applyTextPrimMetadata(tree, layer.specsByPath);
        for (const [path, spec] of Object.entries(layer.specsByPath)) {
          if (!Array.isArray(spec.fields.xformOpOrder)) continue;
          layer.specsByPath[`${path}.xformOpOrder`] = {
            specType: 1,
            fields: { typeName: 'token[]', default: spec.fields.xformOpOrder },
          };
          delete spec.fields.xformOpOrder;
        }
      }
      validateLayer(layer);
      for (const [specPath, spec] of Object.entries(layer.specsByPath)) {
        if (['asset', 'asset[]'].includes(spec.fields.typeName)) hasAssetAttributes = true;
        if (specPath.endsWith('.inputs:file')) {
          const alias = texturePath(path, spec.fields.default);
          if (alias) spec.fields.default = alias;
          else {
            delete layer.specsByPath[specPath];
            warnings.add('Some USD textures are unavailable; material colors are shown.');
          }
        }
        if (spec.fields.timeSamples) warnings.add('USD animation is shown at its initial pose.');
        for (const key of ['references', 'payload']) {
          const raw = spec.fields[key];
          if (!raw) continue;
          const values = Array.isArray(raw) ? raw : [raw];
          const converted = values.map((value) =>
            typeof value === 'string'
              ? value
              : value.assetPath
                ? `@${value.assetPath}@${value.primPath ? `<${value.primPath}>` : ''}`
                : '',
          );
          const references = converted.flatMap((value) => [
            ...value.matchAll(/@([^@]+)@(?:\s*<([^>]+)>)?/g),
          ]);
          if (references.length > 1)
            warnings.add('USD prims with multiple references use their first reference.');
          for (const ref of references) {
            const resolved = resolvePath(path, ref[1], packaged);
            await load(resolved);
          }
          const remapped = converted.map((value) =>
            value.replace(
              /@([^@]+)@/g,
              (_, relative: string) => `@${aliases.get(resolvePath(path, relative, packaged))!}@`,
            ),
          );
          if (key === 'references') spec.fields[key] = remapped;
          else spec.fields[key] = remapped[0];
        }
      }
      let combined: Layer = { specsByPath: {} };
      for (const relative of [...subLayers].reverse()) {
        const sub = await load(resolvePath(path, relative.replace(/^@|@$/g, ''), packaged));
        combined = mergeLayers(combined, sub);
      }
      layer = mergeLayers(combined, layer);
      layers.set(path, layer);
      assets[aliases.get(path)!] = layer;
      return layer;
    } finally {
      loading.delete(path);
    }
  };

  const layer = await load(rootName, packaged ? undefined : data);
  const layerPaths = new Map([...aliases].map(([path, alias]) => [alias, path]));
  return {
    layer,
    rootName,
    rootKey: aliases.get(rootName)!,
    assets,
    warnings,
    layerPaths,
    hasAssetAttributes,
    readImage: readPackageImage ?? loadAsset,
    texturePaths,
  };
}

export async function parseUsd(
  data: ArrayBuffer,
  loadAsset: LoadAsset,
  name = 'scene.usd',
  deferLinkedImages = false,
): Promise<{
  object: Object3D;
  warnings: string[];
  images: Map<string, ModelImage>;
  empty?: true;
}> {
  const { rootKey, assets, warnings, readImage, texturePaths } = await loadUsdStage(
    data,
    loadAsset,
    name,
    true,
  );
  const images = new Map<string, ModelImage>();
  const geometryTypes = new Set([
    'Mesh',
    'Points',
    'Cube',
    'Sphere',
    'Cylinder',
    'Cone',
    'Capsule',
    'Plane',
  ]);
  const layered = Object.keys(assets).length > 1;
  let omittedGeometry = false;
  for (const [key, layer] of Object.entries(assets)) {
    const prepared: Layer = {
      specsByPath: Object.fromEntries(
        Object.entries(layer.specsByPath).map(([path, spec]) => [
          path,
          { ...spec, fields: { ...spec.fields } },
        ]),
      ),
    };
    const excluded = new Set<string>();
    const inactive = new Set<string>();
    for (const [path, spec] of Object.entries(prepared.specsByPath)) {
      if (spec.specType === 6 && spec.fields.active === false) {
        excluded.add(path);
        inactive.add(path);
      }
      if (!layered && spec.specType === 6 && geometryTypes.has(spec.fields.typeName)) {
        // Purpose is inherited. Keep the transform and children of guide geometry,
        // including descendants that explicitly author a render or default purpose.
        let prim = path;
        while (prim) {
          const purpose = prepared.specsByPath[`${prim}.purpose`]?.fields.default;
          if (purpose === 'guide') {
            spec.fields.typeName = 'Xform';
            omittedGeometry = true;
          }
          if (purpose) break;
          prim = prim.slice(0, prim.lastIndexOf('/'));
        }
      }
      if (path.endsWith('.visibility') && spec.fields.default === 'invisible')
        excluded.add(path.slice(0, -'.visibility'.length));
    }
    if (excluded.size) {
      for (const [path, spec] of Object.entries(prepared.specsByPath)) {
        let prim = path.split('.')[0];
        while (prim && !excluded.has(prim)) prim = prim.slice(0, prim.lastIndexOf('/'));
        if (prim) {
          if (
            key === rootKey &&
            inactive.has(prim) &&
            spec.specType === 6 &&
            geometryTypes.has(spec.fields.typeName)
          )
            omittedGeometry = true;
          delete prepared.specsByPath[path];
        }
      }
    }
    addPrimitives(prepared, warnings);
    assets[key] = prepared;
  }
  const object = new StaticUsdComposer(texturePaths).compose(assets[rootKey], assets);
  if (layered && omitGuideGeometry(object)) omittedGeometry = true;
  let vertices = 0;
  const emptyMeshes: Object3D[] = [];
  object.traverse((child) => {
    if (!(child instanceof Mesh || child instanceof Points)) return;
    const positions = child.geometry.getAttribute('position');
    if (!positions?.count) {
      emptyMeshes.push(child);
      return;
    }
    vertices += positions?.count ?? 0;
    if (vertices > modelLimits.vertices) throw new Error('USD exceeds the 6 million vertex limit.');
    if (positions)
      for (let i = 0; i < positions.array.length; i++)
        if (!Number.isFinite(positions.array[i]))
          throw new Error('USD contains invalid coordinates.');
  });
  for (const empty of emptyMeshes) empty.removeFromParent();
  if (emptyMeshes.length) warnings.add('USD meshes without point data are not displayed.');
  if (!vertices && omittedGeometry) return { object, warnings: [...warnings], images, empty: true };
  if (!vertices)
    throw new Error(warnings.size ? [...warnings].join(' ') : 'No renderable USD geometry found.');
  if (!deferLinkedImages) {
    const paths = new Set<string>();
    object.traverseVisible((child) => {
      if (!(child instanceof Mesh)) return;
      for (const surface of Array.isArray(child.material) ? child.material : [child.material]) {
        for (const slot of modelTextureSlots) {
          const texture = surface[slot] as Texture | undefined;
          if (!texture) continue;
          const path = Reflect.get(texture.userData, embeddedModelImage);
          if (
            typeof path === 'string' &&
            child.geometry.hasAttribute(texture.channel ? `uv${texture.channel}` : 'uv')
          )
            paths.add(path);
        }
      }
    });
    for (const path of [...paths].slice(0, modelLimits.assets)) {
      const bytes = await readImage(path).catch(() => undefined);
      const image = bytes && readModelImage(bytes);
      if (image) images.set(path, image);
    }
    if (images.size < paths.size)
      warnings.add('Some USD textures are unavailable; material colors are shown.');
  }
  return { object, warnings: [...warnings], images };
}
