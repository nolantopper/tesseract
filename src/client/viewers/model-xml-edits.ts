import { DOMParser, XMLSerializer, type Element, type Node } from '@xmldom/xmldom';
import type { ModelFormatAction } from '../model-format-actions';

type XmlAction = Extract<
  ModelFormatAction,
  {
    kind: 'set_simulation_joint_limits' | 'set_simulation_position' | 'set_collada_unit_scale';
  }
>;
type SimulationFormat = 'urdf' | 'sdf' | 'mjcf';
const maxBytes = 8 * 1024 * 1024;
const roots: Record<string, string> = { urdf: 'robot', sdf: 'sdf', mjcf: 'mujoco', dae: 'COLLADA' };
const isElement = (node: Node | null): node is Element => node?.nodeType === 1;
export const childElements = (parent: Element) => Array.from(parent.childNodes).filter(isElement);
const child = (parent: Element, tag: string) => {
  const matches = childElements(parent).filter(
    (item) => item.localName === tag && item.namespaceURI === parent.namespaceURI,
  );
  if (matches.length > 1) throw new Error(`Several ${tag} elements were found.`);
  return matches[0];
};
function childOrCreate(parent: Element, tag: string, before?: Element): Element {
  const existing = child(parent, tag);
  if (existing) return existing;
  const qualified = parent.prefix ? `${parent.prefix}:${tag}` : tag;
  const created = parent.ownerDocument!.createElementNS(parent.namespaceURI, qualified);
  parent.insertBefore(created, before ?? null);
  return created;
}

function findNamed(elements: Element[], eligible: Set<Element>, type: string, name: string) {
  const matches = elements.filter(
    (element) =>
      eligible.has(element) && element.localName === type && element.getAttribute('name') === name,
  );
  if (matches.length !== 1)
    throw new Error(
      matches.length
        ? `Several ${type} elements are named "${name}".`
        : `No locally authored ${type} named "${name}" was found.`,
    );
  return matches[0];
}

function modelElements(root: Element, elements: Element[], format: SimulationFormat) {
  const parents: Record<string, string[]> =
    format === 'urdf'
      ? { joint: ['robot'], visual: ['link'], collision: ['link'], link: ['robot'] }
      : format === 'sdf'
        ? {
            world: ['sdf'],
            model: ['sdf', 'world', 'model'],
            link: ['model'],
            joint: ['model'],
            visual: ['link'],
            collision: ['link'],
            frame: ['world', 'model'],
          }
        : {
            worldbody: ['mujoco'],
            body: ['worldbody', 'body', 'frame'],
            frame: ['worldbody', 'body', 'frame'],
            joint: ['body'],
            geom: ['worldbody', 'body', 'frame'],
          };
  const valid = new Set([root]);
  for (const element of elements) {
    const parent = element.parentNode;
    if (
      isElement(parent) &&
      valid.has(parent) &&
      element.namespaceURI === root.namespaceURI &&
      parents[element.localName ?? '']?.includes(parent.localName ?? '')
    )
      valid.add(element);
  }
  return valid;
}

function editJointLimits(
  format: SimulationFormat,
  root: Element,
  joint: Element,
  lower: number,
  upper: number,
) {
  if (lower > upper) throw new Error('The lower joint limit must be at or below the upper limit.');
  const type = joint.getAttribute('type');
  if (format === 'mjcf') {
    const defaults = directMjcfDefaults(root, 'joint', mjcfClass(joint));
    if (!['hinge', 'slide'].includes(type || defaults.type || 'hinge'))
      throw new Error('Joint limits require a MuJoCo hinge or slide joint.');
    if (lower === upper) throw new Error('MuJoCo requires an increasing joint range.');
    joint.setAttribute('limited', 'true');
    joint.setAttribute('range', `${lower} ${upper}`);
    return;
  }
  if (!['revolute', 'prismatic'].includes(type ?? ''))
    throw new Error('Joint limits require a revolute or prismatic joint.');
  if (format === 'urdf') {
    const limit = child(joint, 'limit');
    if (!limit || !limit.hasAttribute('effort') || !limit.hasAttribute('velocity'))
      throw new Error('URDF needs existing effort and velocity limits.');
    limit.setAttribute('lower', String(lower));
    limit.setAttribute('upper', String(upper));
    return;
  }
  const axis = child(joint, 'axis');
  if (!axis) throw new Error('SDF needs an authored joint axis.');
  const limit = childOrCreate(axis, 'limit');
  childOrCreate(limit, 'lower').textContent = String(lower);
  childOrCreate(limit, 'upper').textContent = String(upper);
}

function mjcfClass(element: Element) {
  let name = element.getAttribute('class');
  for (
    let parent = element.parentNode;
    name === null && isElement(parent);
    parent = parent.parentNode
  )
    name = parent.getAttribute('childclass');
  return name;
}

function directMjcfDefaults(root: Element, tag: string, className: string | null) {
  const classes = new Map<string, Record<string, string>>();
  function visit(element: Element, inherited: Record<string, string>) {
    const entry = child(element, tag);
    const attrs = entry
      ? Object.fromEntries(Array.from(entry.attributes, ({ name, value }) => [name, value]))
      : {};
    const data = { ...inherited, ...attrs };
    const name = element.getAttribute('class') ?? '';
    if (classes.has(name)) throw new Error('Several MuJoCo defaults use the same class.');
    classes.set(name, data);
    for (const nested of childElements(element).filter((item) => item.localName === 'default'))
      visit(nested, data);
  }
  const defaults = childElements(root).filter((item) => item.localName === 'default');
  for (const entry of defaults.filter((item) => !item.getAttribute('class'))) visit(entry, {});
  for (const entry of defaults.filter((item) => item.getAttribute('class')))
    visit(entry, classes.get('') ?? {});
  const attributes = classes.get(className || '');
  if (className && !attributes)
    throw new Error(`MuJoCo default class "${className}" is unavailable locally.`);
  return attributes ?? {};
}

function editPosition(
  format: SimulationFormat,
  root: Element,
  element: Element,
  position: [number, number, number],
) {
  const tag = element.localName ?? '';
  if (format === 'urdf') {
    if (!['joint', 'visual', 'collision'].includes(tag))
      throw new Error('URDF position is authored on a joint, visual, or collision.');
    const origin = childOrCreate(element, 'origin', childElements(element)[0]);
    origin.setAttribute('xyz', position.join(' '));
    return;
  }
  if (format === 'sdf') {
    const pose = childOrCreate(element, 'pose', childElements(element)[0]);
    const rotation = pose.getAttribute('rotation_format') ?? 'euler_rpy';
    const count = rotation === 'quat_xyzw' ? 7 : 6;
    const raw = pose.textContent?.trim();
    const values = raw
      ? raw.split(/\s+/)
      : rotation === 'quat_xyzw'
        ? ['0', '0', '0', '0', '0', '0', '1']
        : ['0', '0', '0', '0', '0', '0'];
    if (
      !['euler_rpy', 'quat_xyzw'].includes(rotation) ||
      values.length !== count ||
      values.some((value) => !Number.isFinite(Number(value)))
    )
      throw new Error('The SDF pose has an unsupported rotation.');
    pose.textContent = [...position, ...values.slice(3)].join(' ');
    return;
  }
  if (child(root, 'compiler')?.getAttribute('coordinate') === 'global')
    throw new Error('MuJoCo positions must use local coordinates.');
  if (tag === 'geom') {
    const fromto =
      element.getAttribute('fromto') ?? directMjcfDefaults(root, tag, mjcfClass(element)).fromto;
    if (fromto) {
      const points = fromto.trim().split(/\s+/).map(Number);
      if (points.length !== 6 || points.some((value) => !Number.isFinite(value)))
        throw new Error('The MuJoCo geometry endpoints are invalid.');
      const next = points.map((value, index) => {
        const axis = index % 3;
        return value - (points[axis] + points[axis + 3]) / 2 + position[axis];
      });
      if (next.some((value) => !Number.isFinite(value) || Math.abs(value) > 1e9))
        throw new Error('The updated MuJoCo geometry endpoints exceed the coordinate range.');
      element.setAttribute('fromto', next.join(' '));
      return;
    }
  }
  element.setAttribute('pos', position.join(' '));
}

export function editableModelXml(source: ArrayBuffer, rootName: string, maxElements = 30_000) {
  if (source.byteLength > maxBytes) throw new Error('Model XML edits are limited to 8 MiB.');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source);
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('XML entities are not supported.');
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const value = text.slice(bom.length);
  const encoding = /^<\?xml\s+[^?>]*\bencoding\s*=\s*['"]([^'"]+)['"]/i.exec(value)?.[1];
  if (encoding && encoding.toLowerCase() !== 'utf-8')
    throw new Error('Model XML edits require UTF-8 files.');
  const document = new DOMParser({
    onError: () => {
      throw new Error('Malformed model XML.');
    },
  }).parseFromString(value, 'application/xml');
  const root = document.documentElement;
  if (!root || root.localName !== rootName) throw new Error('Model XML has an unexpected root.');
  const elements: Element[] = [];
  function visit(element: Element, depth: number) {
    if (depth > 64 || elements.length >= maxElements)
      throw new Error('Model XML exceeds edit complexity limits.');
    elements.push(element);
    for (const child of childElements(element)) visit(child, depth + 1);
  }
  visit(root, 0);
  return {
    root,
    elements,
    serialize() {
      const output = new TextEncoder().encode(
        bom + new XMLSerializer().serializeToString(document),
      );
      if (output.byteLength > maxBytes) throw new Error('Edited model XML exceeds 8 MiB.');
      return output.buffer;
    },
  };
}

export function editModelXml(format: string, source: ArrayBuffer, action: XmlAction): ArrayBuffer {
  const { root, elements, serialize } = editableModelXml(source, roots[format]);
  if (format !== 'dae' && root.namespaceURI)
    throw new Error('Unsupported simulation XML namespace.');
  if (action.kind === 'set_collada_unit_scale') {
    const asset = child(root, 'asset');
    if (!asset) throw new Error('Collada needs a document-level asset element.');
    const unit = childOrCreate(asset, 'unit', child(asset, 'up_axis'));
    unit.setAttribute('meter', String(action.metersPerUnit));
    unit.removeAttribute('name');
  } else {
    const simulation = format as SimulationFormat;
    const eligible = modelElements(root, elements, simulation);
    if (action.kind === 'set_simulation_joint_limits') {
      editJointLimits(
        simulation,
        root,
        findNamed(elements, eligible, 'joint', action.joint),
        action.lower,
        action.upper,
      );
    } else {
      editPosition(
        simulation,
        root,
        findNamed(elements, eligible, action.element, action.name),
        action.position,
      );
    }
  }
  return serialize();
}
