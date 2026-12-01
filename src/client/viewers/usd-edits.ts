import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { loadUsdStage, usdAdjustment, usdPrimPath, type UsdSpecs } from './usd';
import { readUsdSolid, usdMeshGeometry, usdSolidOpinions } from './usd-solid';
import { readUsdPackage, writeUsdPackage } from './usdz-edits';
import { embedUsdAsset, packagedUsdReference, type UsdAssetImport } from './usd-import';
import type { UsdcEdit } from './usdc-edits';
import {
  checkUsdDimensions,
  duplicateUsdPart,
  makeUsdAsset,
  makeUsdPart,
  usdDisplayColor,
  type UsdDimensions,
  type UsdPartEdit,
} from './usd-parts';

type XYZ = [number, number, number];
export type UsdPrimEdit = {
  primPath: string;
  translation?: XYZ;
  rotationDegrees?: XYZ;
  scale?: number | XYZ;
  materialPath?: string;
  visible?: boolean;
  color?: string;
  dimensions?: UsdDimensions;
};
type UsdSolidReplacement = { kind: 'replace_usd_solid'; primPath: string; bytes: ArrayBuffer };
export type UsdEdit = UsdPrimEdit | UsdPartEdit | UsdcEdit | UsdSolidReplacement | UsdAssetImport;

type Location = { start: number; end: number; unassigned?: boolean };
type Prim = {
  body: number;
  header?: number;
  metadata?: number;
  active?: Location;
  schemas?: Location;
  properties: Map<string, Location>;
};
type Frame = {
  close: string;
  path?: string;
  pending?: { path: string; prim: Prim };
  prim?: Prim;
  metadata?: Prim;
  metadataPath?: string;
};
type Opinion = { type: string; value: string };

const authoredNames = new Set([
  'visibility',
  'primvars:displayColor',
  'material:binding',
  'xformOpOrder',
  usdAdjustment,
  'size',
  'radius',
  'height',
  'width',
  'length',
  ...usdMeshGeometry,
]);
const closing: Record<string, string> = { '{': '}', '(': ')', '[': ']' };
const primDeclaration = /^(?:def|over|class)\s+(?:[\w:]+\s+)?"([A-Za-z_][A-Za-z_0-9]*)"$/;

// Index prim bodies and property value ranges without interpreting comments, assets, or variants.
function locatePrim(text: string, path: string, findSchemas = false) {
  const tokens =
    /#.*|\/\*[\s\S]*?\*\/|(?:def|over|class)\s+(?:[\w:]+\s+)?"[A-Za-z_][A-Za-z_0-9]*"|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|@@@[\s\S]*?@@@|@[^@]*@|<[^>]*>|[^\s{}()[\]=,"'@<>#]+|[^\s]/g;
  const frames: Frame[] = [{ path: '', close: '' }];
  const root: Prim = { body: text.length, properties: new Map<string, Location>() };
  let nearest = { path: '', prim: root };
  let value: { name: string; depth: number; start: number; first?: number; prim: Prim } | undefined;
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    if (token.startsWith('#') || token.startsWith('/*')) continue;
    const frame = frames.at(-1)!;
    const after = match.index + token.length;
    const declaration = primDeclaration.exec(token);
    if (declaration && frame.path !== undefined) {
      frame.pending = {
        path: `${frame.path}/${declaration[1]}`,
        prim: { header: after, body: 0, properties: new Map() },
      };
      continue;
    }
    if (frame.metadata && token === 'active') {
      const assignment = /^\s*=\s*(true|false)\b/.exec(text.slice(after));
      if (!assignment || frame.metadata.active) throw new Error('Unsupported USD active metadata.');
      frame.metadata.active = {
        start: after + assignment[0].length - assignment[1].length,
        end: after + assignment[0].length,
      };
    }
    if (findSchemas && frame.metadata && frame.metadataPath === path && token === 'apiSchemas') {
      const assignment = /^\s*=\s*\[([^\]]*)\]/.exec(text.slice(after));
      if (!assignment || frame.metadata.schemas)
        throw new Error('Unsupported USD API schema metadata.');
      frame.metadata.schemas = {
        start: after + assignment[0].indexOf('[') + 1,
        end: after + assignment[0].length - 1,
      };
    }
    if (frame.path === path && frame.prim && authoredNames.has(token)) {
      const tail = text.slice(after);
      const assignment = /^(?:\s|#[^\r\n]*|\/\*[\s\S]*?\*\/)*=/.exec(tail);
      const unassigned = /^[\t ]*(?:[\r\n(;}]|$)/.test(tail);
      if (assignment || unassigned) {
        if (frame.prim.properties.has(token)) throw new Error(`Duplicate USD property: ${token}.`);
        if (assignment) {
          const start = after + assignment[0].length;
          value = {
            name: token,
            depth: frames.length,
            start,
            prim: frame.prim,
          };
        } else frame.prim.properties.set(token, { start: after, end: after, unassigned: true });
      }
    }
    if (value && match.index >= value.start) value.first ??= match.index;
    if (Object.hasOwn(closing, token)) {
      if (token === '(' && frame.pending) {
        frame.pending.prim.metadata = after;
        frames.push({ close: ')', metadata: frame.pending.prim, metadataPath: frame.pending.path });
      } else if (token === '{' && frame.pending) {
        const { path: candidate, prim } = frame.pending;
        frame.pending = undefined;
        prim.body = after;
        if (candidate === path || path.startsWith(`${candidate}/`)) {
          if (nearest.path === candidate) throw new Error(`Duplicate USD prim: ${candidate}.`);
          if (candidate.length > nearest.path.length) nearest = { path: candidate, prim };
        }
        frames.push({ path: candidate, close: '}', prim });
      } else frames.push({ close: closing[token] });
    } else if (token === frame.close) frames.pop();
    else if (['}', ')', ']'].includes(token)) throw new Error('Unsupported USDA syntax.');
    if (value?.first !== undefined && frames.length === value.depth) {
      value.prim.properties.set(value.name, { start: value.first, end: after });
      value = undefined;
    }
  }
  if (frames.length !== 1) throw new Error('Unbalanced USDA layer.');
  return nearest;
}

function insertPart(text: string, parent: string, declaration: string) {
  const target = locatePrim(text, parent);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const missing = parent.slice(target.path.length).split('/').filter(Boolean);
  for (const component of missing.reverse()) {
    declaration = `over "${component}"\n{\n${indentPart(declaration, 1)}\n}`;
  }
  const at = target.prim.body;
  return (
    text.slice(0, at) +
    eol +
    indentPart(declaration, target.path.split('/').length - 1).replaceAll('\n', eol) +
    eol +
    text.slice(at)
  );
}

function indentPart(text: string, depth: number) {
  const padding = '    '.repeat(depth);
  return padding + text.replaceAll('\n', '\n' + padding);
}

function authorActive(text: string, path: string, active: boolean) {
  const target = locatePrim(text, path);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const { header, metadata, active: previous } = target.prim;
  if (target.path !== path) {
    const slash = path.lastIndexOf('/');
    return insertPart(
      text,
      path.slice(0, slash),
      `over "${path.slice(slash + 1)}" (\n    active = ${active}\n)\n{\n}`,
    );
  }
  if (previous) return text.slice(0, previous.start) + String(active) + text.slice(previous.end);
  const indent = '    '.repeat(path.split('/').length - 1);
  const line = `${eol}${indent}active = ${active}${eol}`;
  if (metadata !== undefined)
    return text.slice(0, metadata) + line + indent.slice(4) + text.slice(metadata);
  return text.slice(0, header!) + ' (' + line + indent.slice(4) + ')' + text.slice(header);
}

function authorMaterialBindingSchema(text: string, path: string) {
  const target = locatePrim(text, path, true);
  const { header, metadata, schemas } = target.prim;
  if (target.path !== path) throw new Error('The USD material binding prim could not be authored.');
  if (schemas) {
    const entries = text.slice(schemas.start, schemas.end);
    if (!/^\s*(?:"[\w:]+"\s*(?:,\s*"[\w:]+"\s*)*,?\s*)?$/.test(entries))
      throw new Error('Unsupported USD API schema list.');
    const lineStart = Math.max(text.lastIndexOf('\n', schemas.start), metadata ?? 0);
    const operation = /\b(delete|reorder|add)\s+apiSchemas\b/.test(
      text.slice(lineStart, schemas.start),
    );
    if (operation) throw new Error('Unsupported USD API schema list operation.');
    if (entries.includes('"MaterialBindingAPI"')) return text;
    return (
      text.slice(0, schemas.start) +
      '"MaterialBindingAPI"' +
      (entries.trim() ? ', ' : '') +
      text.slice(schemas.start)
    );
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const indent = '    '.repeat(path.split('/').length - 1);
  const line = `${eol}${indent}prepend apiSchemas = ["MaterialBindingAPI"]${eol}`;
  if (metadata !== undefined)
    return text.slice(0, metadata) + line + indent.slice(4) + text.slice(metadata);
  return text.slice(0, header!) + ' (' + line + indent.slice(4) + ')' + text.slice(header);
}

function author(text: string, path: string, opinions: Map<string, Opinion>) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const target = locatePrim(text, path);
  const missing = path.slice(target.path.length).split('/').filter(Boolean);
  const depth = target.path.split('/').length - 1;
  const indent = (level: number) => '    '.repeat(level);
  const declarations: string[] = [];
  const changes: (Location & { value: string })[] = [];
  for (const [name, opinion] of opinions) {
    const previous = missing.length ? undefined : target.prim.properties.get(name);
    if (previous)
      changes.push({
        ...previous,
        value: previous.unassigned ? ` = ${opinion.value}` : opinion.value,
      });
    else
      declarations.push(
        `${indent(depth + missing.length)}${opinion.type} ${name} = ${opinion.value}`,
      );
  }
  if (declarations.length) {
    const openings = missing.flatMap((name, index) => [
      `${indent(depth + index)}over "${name}"`,
      `${indent(depth + index)}{`,
    ]);
    const closings = missing.map((_, index) => `${indent(depth + missing.length - index - 1)}}`);
    const insert = ['', ...openings, ...declarations, ...closings, ''].join(eol);
    changes.push({ start: target.prim.body, end: target.prim.body, value: insert });
  }
  for (const { start, end, value } of changes.sort((a, b) => b.start - a.start))
    text = text.slice(0, start) + value + text.slice(end);
  return text;
}

const stageNumbers = [
  'metersPerUnit',
  'kilogramsPerUnit',
  'startTimeCode',
  'endTimeCode',
  'timeCodesPerSecond',
  'framesPerSecond',
];

function overlay(root: string, fields: Record<string, unknown>) {
  if (/[@<>\[\]\r\n]/.test(root)) throw new Error('Unsupported USDZ root layer path.');
  const metadata = [`subLayers = [@./${root}@]`];
  for (const key of ['defaultPrim', 'upAxis', 'orientation']) {
    const value = fields[key];
    if (typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value))
      metadata.push(`${key} = "${value}"`);
  }
  for (const key of stageNumbers) {
    const value = fields[key];
    if (typeof value === 'number' && Number.isFinite(value)) metadata.push(`${key} = ${value}`);
  }
  return `#usda 1.0\n(\n    ${metadata.join('\n    ')}\n)\n`;
}

const geometry = new Set([
  'Mesh',
  'Cube',
  'Sphere',
  'Plane',
  'Cylinder',
  'Cone',
  'Capsule',
  'Points',
]);

export async function editUsdPrim(
  data: ArrayBuffer,
  name: string,
  edit: UsdEdit,
  loadAsset: (path: string) => Promise<ArrayBuffer>,
) {
  if ('kind' in edit && edit.kind === 'set_usdc_numeric') {
    const { editUsdcNumeric } = await import('./usdc-edits');
    return new Uint8Array(editUsdcNumeric(data, edit));
  }
  const { layer, rootName, layerPaths } = await loadUsdStage(data, loadAsset, name);
  const specs = layer.specsByPath;
  const packaged = new Uint8Array(data, 0, 2).every((byte, i) => byte === [0x50, 0x4b][i]);
  const entries = packaged ? await readUsdPackage(data) : undefined;
  const rootBytes = entries?.get(rootName) ?? data;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const crate = new TextDecoder().decode(rootBytes.slice(0, 8)) === 'PXR-USDC';
  if (crate && !entries) throw new Error('Binary USD edits require a USDZ package.');
  const text = crate ? overlay(rootName, specs['/'].fields) : decoder.decode(rootBytes);
  let outputRoot = rootName;
  if (crate) {
    outputRoot = '__tesseract_edits.usda';
    while (entries?.has(outputRoot)) outputRoot = `_${outputRoot}`;
  }
  let changed: string;
  if ('kind' in edit && edit.kind === 'import_usd_asset') {
    if (!entries) throw new Error('Open a USDZ package as the destination scene.');
    if (!/^[A-Za-z_][A-Za-z_0-9]{0,199}$/.test(edit.name))
      throw new Error('Choose a valid USD prim name for the imported asset.');
    const defaultPath = '/' + specs['/'].fields.defaultPrim;
    const parent =
      edit.parentPath === '/'
        ? ''
        : (edit.parentPath ?? (isUsdGroup(specs[defaultPath]?.fields) ? defaultPath : ''));
    const path = `${parent}/${edit.name}`;
    if (path.length > 4096 || !usdPrimPath.test(path))
      throw new Error('Choose an absolute USD parent path.');
    checkUsdParent(specs, parent);
    if (specs[path]) throw new Error(`A USD prim already exists: ${path}.`);
    const { reference, basis } = await embedUsdAsset(edit, entries, outputRoot, specs['/'].fields);
    changed = insertPart(text, parent, makeUsdAsset(edit.name, edit, reference, basis));
  } else {
    const { primPath: path } = edit;
    if (!usdPrimPath.test(path)) throw new Error('Use an absolute USD prim path.');
    if ('kind' in edit && edit.kind === 'replace_usd_solid') {
      const { hasExtent } = readUsdSolid(specs, path);
      changed = author(text, path, usdSolidOpinions(edit.bytes, hasExtent));
    } else {
      const reference = entries
        ? (path: string) =>
            packagedUsdReference(specs[path].fields.references, layerPaths, entries, outputRoot)
        : undefined;
      changed =
        'kind' in edit
          ? editParts(text, edit, specs, reference)
          : editProperties(text, edit, specs);
    }
  }
  const edited = new TextEncoder().encode(changed);
  if (!entries) return edited;
  if (!crate) {
    entries.set(rootName, edited.buffer);
    return writeUsdPackage(entries);
  }
  return writeUsdPackage(new Map([[outputRoot, edited.buffer], ...entries]));
}

function isUsdGroup(fields?: Record<string, unknown>) {
  return (
    !!fields &&
    fields.active !== false &&
    fields.instanceable !== true &&
    !fields.references &&
    !fields.payload &&
    ['', 'Xform', 'Scope', 'SkelRoot'].includes(String(fields.typeName ?? ''))
  );
}

function checkUsdParent(specs: UsdSpecs, parent: string) {
  for (let ancestor = parent; ancestor; ancestor = ancestor.slice(0, ancestor.lastIndexOf('/'))) {
    if (!isUsdGroup(specs[ancestor]?.fields))
      throw new Error(`Choose an active USD group as the parent: ${ancestor}.`);
  }
}

function editParts(
  text: string,
  edit: UsdPartEdit,
  specs: Awaited<ReturnType<typeof loadUsdStage>>['layer']['specsByPath'],
  reference?: (path: string) => string | undefined,
) {
  const { primPath: path } = edit;
  const parent = path.slice(0, path.lastIndexOf('/'));
  const existing = specs[path];
  if (edit.kind === 'remove_usd_part') {
    if (existing?.specType !== 6) throw new Error(`USD prim not found: ${path}.`);
    if (path === '/' + specs['/'].fields.defaultPrim)
      throw new Error('Choose a USD part below the stage default prim.');
    return authorActive(text, path, edit.restore === true);
  }
  checkUsdParent(specs, parent);
  if (edit.kind === 'add_usd_part') {
    if (existing) throw new Error(`A USD prim already exists: ${path}.`);
    return insertPart(text, parent, makeUsdPart(edit));
  }
  if (existing?.specType !== 6) throw new Error(`USD prim not found: ${path}.`);
  const destination = `${parent}/${edit.name}`;
  if (
    destination.length > 4096 ||
    !usdPrimPath.test(destination) ||
    edit.name.includes('/') ||
    specs[destination]
  )
    throw new Error('Choose an unused USD name for the copy.');
  return insertPart(text, parent, duplicateUsdPart(edit, specs, reference));
}

function editProperties(
  text: string,
  edit: UsdPrimEdit,
  specs: Awaited<ReturnType<typeof loadUsdStage>>['layer']['specsByPath'],
) {
  const {
    primPath: path,
    color,
    visible,
    translation,
    rotationDegrees,
    scale,
    dimensions,
    materialPath,
  } = edit;
  const prim = specs[path];
  if (prim?.specType !== 6)
    throw new Error(`USD prim not found in the composed root layer: ${path}.`);
  const opinions = new Map<string, Opinion>();
  const set = (name: string, type: string, value: string) => opinions.set(name, { type, value });
  const attribute = (key: string) => specs[`${path}.${key}`]?.fields;
  const transform =
    translation !== undefined || rotationDegrees !== undefined || scale !== undefined;
  const type = prim.fields.typeName;
  if (materialPath !== undefined) {
    if (color !== undefined) throw new Error('Choose a material or a display color.');
    if (!geometry.has(type) || type === 'Points')
      throw new Error('Choose a USD mesh or geometric primitive for material assignment.');
    if (!isUsdMaterial(specs, materialPath))
      throw new Error('Choose an existing active USD material.');
    const binding = attribute('material:binding');
    const targets = binding?.targetPaths?.explicitItems ?? binding?.targetPaths;
    if (
      (binding && (!Array.isArray(targets) || targets.length !== 1)) ||
      Object.keys(specs).some(
        (key) =>
          key.startsWith(`${path}.material:binding:`) ||
          (key.startsWith(`${path}/`) && specs[key].fields.typeName === 'GeomSubset'),
      )
    )
      throw new Error(
        'USD material assignment requires a mesh without subset or purpose-specific bindings.',
      );
    set('material:binding', 'rel', `<${materialPath}>`);
  }
  if (visible !== undefined) {
    const authored = attribute('visibility');
    if (authored?.timeSamples) throw new Error('USD visibility is animated.');
    if (!geometry.has(type) && !['Xform', 'SkelRoot', 'Scope', ''].includes(type))
      throw new Error('Choose a USD geometry prim, group, or scope.');
    set('visibility', 'token', visible ? '"inherited"' : '"invisible"');
  }
  if (color !== undefined) {
    const display = attribute('primvars:displayColor');
    if (!geometry.has(type) || type === 'Points')
      throw new Error('Choose a USD mesh or geometric primitive for display color.');
    for (let ancestor = path; ancestor; ancestor = ancestor.slice(0, ancestor.lastIndexOf('/'))) {
      if (
        Object.keys(specs[ancestor]?.fields ?? {}).some((key) =>
          key.startsWith('material:binding'),
        ) ||
        specs[`${ancestor}.material:binding`]
      )
        throw new Error(
          'This USD prim has a material binding. Display color applies to unbound geometry.',
        );
    }
    if (
      display?.timeSamples ||
      display?.connectionPaths ||
      (display?.default && display.default.length !== 3) ||
      specs[`${path}.primvars:displayColor:indices`] ||
      specs[`${path}.primvars:displayColor.connect`] ||
      Object.keys(specs).some(
        (key) => key.startsWith(`${path}/`) && specs[key].fields.typeName === 'GeomSubset',
      )
    )
      throw new Error('This USD prim has animated, indexed, or varying display colors.');
    set('primvars:displayColor', 'color3f[]', usdDisplayColor(color));
  }
  if (dimensions) {
    if (attribute('extent')?.default || attribute('extent')?.timeSamples)
      throw new Error('Resize this prim with a transform because it has an authored extent.');
    for (const [key, value] of checkUsdDimensions(type, dimensions)) {
      const prior = attribute(key);
      if (prior?.timeSamples || prior?.connectionPaths)
        throw new Error(`The USD dimension ${key} is animated or connected.`);
      set(key, prior?.typeName === 'float' ? 'float' : 'double', String(value));
    }
  }
  if (transform) {
    if (!geometry.has(type) && !['Xform', 'SkelRoot', ''].includes(type))
      throw new Error('Choose a transformable USD prim.');
    const order = attribute('xformOpOrder');
    const stack: unknown = order?.default ?? [];
    if (
      order?.timeSamples ||
      !Array.isArray(stack) ||
      stack.some((op) => typeof op !== 'string') ||
      stack.includes('!resetXformStack!') ||
      (!order && Object.keys(specs).some((key) => key.startsWith(`${path}.xformOp:`)))
    )
      throw new Error('This USD prim has an unsupported transform stack.');
    const prior = attribute(usdAdjustment);
    if (
      prior &&
      (stack[0] !== usdAdjustment ||
        prior.timeSamples ||
        !Array.isArray(prior.default) ||
        prior.default.length !== 16 ||
        prior.default.some((n: number) => !Number.isFinite(n)))
    )
      throw new Error('This USD prim already has a conflicting Tesseract adjustment.');
    const angles = (rotationDegrees ?? [0, 0, 0]).map((value) => (value * Math.PI) / 180);
    const scales = Array.isArray(scale) ? scale : [scale ?? 1, scale ?? 1, scale ?? 1];
    if (scales.length !== 3 || scales.some((value) => !Number.isFinite(value) || value <= 0))
      throw new Error('Use positive finite USD scales.');
    const delta = new Matrix4().compose(
      new Vector3(...(translation ?? [0, 0, 0])),
      new Quaternion().setFromEuler(new Euler(angles[0], angles[1], angles[2], 'ZYX')),
      new Vector3(scales[0], scales[1], scales[2]),
    );
    if (prior) delta.multiply(new Matrix4().fromArray(prior.default));
    if (
      delta.elements.some((n) => !Number.isFinite(n)) ||
      !Number.isFinite(delta.determinant()) ||
      delta.determinant() === 0
    )
      throw new Error('The USD transform is invalid.');
    const rows = Array.from(
      { length: 4 },
      (_, row) => `(${delta.elements.slice(row * 4, row * 4 + 4).join(', ')})`,
    );
    set(usdAdjustment, 'matrix4d', `(${rows.join(', ')})`);
    set(
      'xformOpOrder',
      'uniform token[]',
      JSON.stringify([usdAdjustment, ...stack.filter((op) => op !== usdAdjustment)]),
    );
  }
  if (!opinions.size) throw new Error('Choose a USD prim edit.');

  const authored = author(text, path, opinions);
  return materialPath === undefined ? authored : authorMaterialBindingSchema(authored, path);
}

function isUsdMaterial(specs: UsdSpecs, path: string) {
  if (!usdPrimPath.test(path) || specs[path]?.fields.typeName !== 'Material') return false;
  for (let ancestor = path; ancestor; ancestor = ancestor.slice(0, ancestor.lastIndexOf('/')))
    if (specs[ancestor]?.fields.active === false) return false;
  return true;
}

export async function listUsdMaterials(
  data: ArrayBuffer,
  name: string,
  loadAsset: (path: string) => Promise<ArrayBuffer>,
) {
  const { layer } = await loadUsdStage(data, loadAsset, name);
  const specs = layer.specsByPath;
  const paths = Object.keys(specs)
    .filter((path) => isUsdMaterial(specs, path))
    .sort();
  return { paths: paths.slice(0, 100), total: paths.length };
}
