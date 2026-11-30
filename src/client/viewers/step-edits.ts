import type { CadResult } from 'occt-import-js';
import { Color, SRGBColorSpace } from 'three';
import { part21StringContents, readPart21Text } from './part21';

export type StepFacePaint = { mesh: number; face: number; color: string };
type StepPartPaint = { kind: 'paintPart'; mesh: number; color: string };
type StepProductRename = { kind: 'renameProduct'; name: string; productId?: number };
export type StepEdit = StepFacePaint | StepPartPaint | StepProductRename;
type ReadStep = (bytes: Uint8Array, options: null) => CadResult;
type RGB = [number, number, number];

const same = (a: number[] | undefined, b: number[] | undefined) =>
  a?.length === b?.length && (!a || a.every((value, index) => value === b![index]));

function sameGeometry(before: CadResult, after: CadResult, allowRenames = false) {
  return (
    after.success &&
    after.meshes.length === before.meshes.length &&
    before.meshes.every((a, index) => {
      const b = after.meshes[index];
      return (
        (allowRenames || a.name === b.name) &&
        same(a.color, b.color) &&
        same(a.attributes.position.array, b.attributes.position.array) &&
        same(a.attributes.normal?.array, b.attributes.normal?.array) &&
        same(a.index.array, b.index.array) &&
        a.brep_faces?.length === b.brep_faces?.length &&
        (!a.brep_faces ||
          a.brep_faces.every(
            (face, i) =>
              face.first === b.brep_faces![i].first && face.last === b.brep_faces![i].last,
          ))
      );
    })
  );
}

function nearColor(color: number[] | undefined, expected: Color) {
  return (
    !!color &&
    [expected.r, expected.g, expected.b].every(
      (component, index) => Math.abs(color[index] - component) < 1e-6,
    )
  );
}

function renameStepProduct(source: Uint8Array, edit: StepProductRename, read: ReadStep) {
  if (!edit.name.trim() || edit.name.length > 256 || /[\p{Cc}\p{Cs}]/u.test(edit.name))
    throw new Error('Enter a STEP product name of 1–256 characters without control characters.');
  const { text, structure, dataStart } = readPart21Text(source, 'STEP');
  const products = [...structure.matchAll(/#(\d+)\s*=\s*PRODUCT\s*\(/gi)].flatMap((header) => {
    const args = /\s*(_+)\s*,\s*(_+)/dy;
    args.lastIndex = header.index + header[0].length;
    const ranges = args.exec(structure)?.indices;
    if (!ranges || text[dataStart + ranges[1][0]] !== "'") return [];
    const begin = dataStart + ranges[2][0];
    const end = dataStart + ranges[2][1];
    return text[begin] === "'"
      ? [{ id: Number(header[1]), name: text.slice(begin, end), begin, end }]
      : [];
  });
  const product =
    edit.productId === undefined
      ? products.length === 1
        ? products[0]
        : undefined
      : products.find(({ id }) => id === edit.productId);
  if (!product) {
    const options = products.slice(0, 20).map(({ id, name }) => `#${id} ${name.slice(0, 100)}`);
    throw new Error(
      options.length
        ? `Select a STEP product ID. Available products: ${options.join(', ')}.`
        : 'This STEP file contains no editable products.',
    );
  }
  const literal = part21StringContents(edit.name);
  const output = new TextEncoder().encode(
    `${text.slice(0, product.begin)}'${literal}'${text.slice(product.end)}`,
  );
  const before = read(source, null);
  const after = read(output, null);
  if (
    !before.success ||
    !sameGeometry(before, after, true) ||
    !before.meshes.every((mesh, index) =>
      (mesh.brep_faces ?? []).every((face, faceIndex) =>
        same(face.color, after.meshes[index].brep_faces![faceIndex].color),
      ),
    )
  )
    throw new Error('The renamed STEP product could not be verified.');
  return output.buffer;
}

export function editStep(source: Uint8Array, edit: StepEdit, read: ReadStep): ArrayBuffer {
  if ('kind' in edit && edit.kind === 'renameProduct') return renameStepProduct(source, edit, read);
  return repaintStep(source, edit, read);
}

export function repaintStepFace(
  source: Uint8Array,
  edit: StepFacePaint,
  read: ReadStep,
): ArrayBuffer {
  return repaintStep(source, edit, read);
}

function repaintStep(
  source: Uint8Array,
  edit: StepFacePaint | StepPartPaint,
  read: ReadStep,
): ArrayBuffer {
  if (!/^#[0-9a-f]{6}$/i.test(edit.color)) throw new Error('Invalid STEP color.');
  const { text, structure, end } = readPart21Text(source, 'STEP');
  const faces: number[] = [];
  const contexts = new Set<number>();
  const representationContexts = new Set<number>();
  let lastId = 0;
  for (const [, id, entity] of structure.matchAll(/#(\d+)\s*=\s*([^;]+);/g)) {
    lastId = Math.max(lastId, Number(id));
    if (/^ADVANCED_FACE\s*\(/i.test(entity)) faces.push(Number(id));
    if (/^\(\s*GEOMETRIC_REPRESENTATION_CONTEXT\s*\(\s*3\s*\)/i.test(entity))
      contexts.add(Number(id));
    const context = /^(?:[A-Z_]*SHAPE_REPRESENTATION)\s*\([\s\S]*,\s*#(\d+)\s*\)\s*$/i.exec(
      entity,
    )?.[1];
    if (context) representationContexts.add(Number(context));
  }
  if (!faces.length || faces.length > 2048 || !Number.isSafeInteger(lastId + 20000))
    throw new Error('STEP face edits support up to 2,048 authored surfaces.');
  const candidates = [...new Set([...representationContexts, ...contexts])]
    .filter((id) => contexts.has(id))
    .slice(0, 8);
  const original = read(source, null);
  const mesh = original.meshes[edit.mesh];
  const face = 'face' in edit ? edit.face : undefined;
  const target = mesh?.brep_faces;
  if (!original.success || !target?.length || (face !== undefined && !target[face]))
    throw new Error(`The selected STEP ${face === undefined ? 'part' : 'face'} is unavailable.`);
  const requested = new Color(edit.color);
  const changes = new Set(
    [...target.keys()].filter(
      (index) =>
        (face === undefined || index === face) &&
        !nearColor(target[index].color ?? mesh.color, requested),
    ),
  );
  if (!changes.size) return new Uint8Array(source).buffer;

  const styled = (context: number, edits: [number, RGB][]) => {
    const records: string[] = [];
    const add = (record: string) => {
      const reference = `#${lastId + records.length + 1}`;
      records.push(`${reference}=${record};`);
      return reference;
    };
    const assignments = new Map<string, string>();
    const items = edits.map(([face, rgb]) => {
      const components = rgb.map((c) => c.toFixed(8)).join(',');
      const known = assignments.get(components);
      if (known) return add(`STYLED_ITEM('',(${known}),#${face})`);
      const color = add(`COLOUR_RGB('',${components})`);
      const fillColor = add(`FILL_AREA_STYLE_COLOUR('',${color})`);
      const fill = add(`FILL_AREA_STYLE('',(${fillColor}))`);
      const surface = add(`SURFACE_STYLE_FILL_AREA(${fill})`);
      const side = add(`SURFACE_SIDE_STYLE('',(${surface}))`);
      const usage = add(`SURFACE_STYLE_USAGE(.BOTH.,${side})`);
      const assignment = add(`PRESENTATION_STYLE_ASSIGNMENT((${usage}))`);
      assignments.set(components, assignment);
      return add(`STYLED_ITEM('',(${assignment}),#${face})`);
    });
    add(
      `MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION('',(${items.join(',')}),#${context})`,
    );
    const lineEnding = text.includes('\r\n') ? '\r\n' : '\n';
    return new TextEncoder().encode(
      text.slice(0, end) + records.join(lineEnding) + lineEnding + text.slice(end),
    );
  };
  const srgb: RGB = [1, 3, 5].map(
    (offset) => Number.parseInt(edit.color.slice(offset, offset + 2), 16) / 255,
  ) as RGB;
  const verifiesEdit = (output: Uint8Array) => {
    const verified = read(output, null);
    return (
      sameGeometry(original, verified) &&
      original.meshes.every((mesh, meshIndex) =>
        (mesh.brep_faces ?? []).every(({ color }, faceIndex) => {
          const next = verified.meshes[meshIndex].brep_faces![faceIndex].color;
          return meshIndex === edit.mesh && changes.has(faceIndex)
            ? nearColor(next, requested)
            : same(color, next);
        }),
      )
    );
  };
  // Single solids often follow their authored order. Verify it before building a probe.
  if (
    original.meshes.length === 1 &&
    faces.length === original.meshes[0].brep_faces?.length &&
    candidates.length
  ) {
    const output = styled(
      candidates[0],
      [...changes].map((index) => [faces[index], srgb]),
    );
    if (verifiesEdit(output)) return output.buffer;
  }
  // The CAD decoder can reorder faces. Probe presentation references and verify the final edit
  // by decoding again, refusing shared or ambiguous faces that would change another surface.
  const probe: [number, RGB][] = faces.map((face, index) => [
    face,
    [0.237, (1 + (index % 127)) / 128, (1 + Math.floor(index / 127)) / 32],
  ]);
  const probeColors = probe.map(([, rgb]) => new Color().setRGB(...rgb, SRGBColorSpace));
  for (const context of candidates) {
    const tagged = read(styled(context, probe), null);
    if (!sameGeometry(original, tagged)) continue;
    const taggedFaces = tagged.meshes[edit.mesh].brep_faces!;
    const indices = [...changes].map((index) => {
      const { color } = taggedFaces[index];
      return same(target[index].color, color)
        ? -1
        : probeColors.findIndex((probeColor) => nearColor(color, probeColor));
    });
    if (indices.includes(-1) || new Set(indices).size !== indices.length) continue;
    const output = styled(
      context,
      indices.map((index) => [faces[index], srgb]),
    );
    if (verifiesEdit(output)) return output.buffer;
  }
  throw new Error(
    `The selected STEP ${face === undefined ? 'part' : 'face'} could not be mapped to editable surfaces.`,
  );
}
