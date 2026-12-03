import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DOMParser } from '@xmldom/xmldom';
import DxfParser from 'dxf-parser';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { ColladaLoader } from 'three/examples/jsm/loaders/ColladaLoader.js';
import { VTKLoader } from 'three/examples/jsm/loaders/VTKLoader.js';
import { Box3, Group, Vector3 } from 'three';
import { TDSLoader } from 'three/examples/jsm/loaders/TDSLoader.js';
import { IfcAPI } from 'web-ifc';
import { applyModelFormatAction } from '../src/client/model-format-actions';
import { parseLas, parseLaz } from '../src/client/viewers/las';
import { parseSimulation } from '../src/client/viewers/simulation';
import { parseVtkXml } from '../src/client/viewers/vtk-xml';

const source = (path: string) => new Uint8Array(readFileSync(path)).buffer;
const encode = (value: string) => new TextEncoder().encode(value).buffer;
const decode = (value: ArrayBuffer) => new TextDecoder().decode(value);
const unavailable = async () => {
  throw new Error('Unexpected simulation asset reference.');
};

test('MuJoCo joint limits use compiler units and its geometry can move by center', async () => {
  const bytes = source('test/fixtures/artifacts/simulation/scene.xml');
  const ranged = await applyModelFormatAction('mjcf', bytes, {
    kind: 'set_simulation_joint_limits',
    joint: 'shoulder',
    lower: -30,
    upper: 60,
  });
  const edited = await applyModelFormatAction('mjcf', ranged, {
    kind: 'set_simulation_position',
    element: 'geom',
    name: 'gripper',
    position: [2, 1, 0],
  });
  const preview = await parseSimulation(edited, 'mjcf', unavailable, unavailable);
  assert.equal(preview.joints[0].min, -Math.PI / 6);
  assert.equal(preview.joints[0].max, Math.PI / 3);
  assert.deepEqual(
    preview.object.getObjectByName('gripper')?.parent?.position.toArray(),
    [2, 1, 0],
  );
  assert.match(decode(edited), /fromto="1.4 1 0 2.6 1 0"/);
  assert.doesNotMatch(decode(bytes), /limited="true"/);
});

test('URDF edits preserve joint effort, velocity, orientation, and linked assets', async () => {
  const ranged = await applyModelFormatAction(
    'urdf',
    source('test/fixtures/artifacts/simulation/robot.urdf'),
    {
      kind: 'set_simulation_joint_limits',
      joint: 'shoulder',
      lower: -0.6,
      upper: 0.7,
    },
  );
  const edited = await applyModelFormatAction('urdf', ranged, {
    kind: 'set_simulation_position',
    element: 'joint',
    name: 'shoulder',
    position: [0, 0, 2],
  });
  const links: string[] = [];
  const preview = await parseSimulation(
    edited,
    'urdf',
    async (path) => {
      links.push(path);
      return new ArrayBuffer(0);
    },
    async () => new Group(),
  );
  assert.equal(preview.joints[0].min, -0.6);
  assert.equal(preview.joints[0].max, 0.7);
  assert.deepEqual(preview.object.getObjectByName('tool')?.position.toArray(), [0, 0, 2]);
  assert.deepEqual(links, ['meshes/tool.obj']);
  assert.match(decode(edited), /effort="10" velocity="1"/);
});

test('SDF positions preserve named frames and quaternion rotation, and limits preserve other axis fields', async () => {
  const initial = encode(
    '<sdf version="1.9"><model name="arm"><link name="base"/><link name="tool">' +
      '<pose relative_to="base" rotation_format="quat_xyzw">0 0 1 0 0 0 1</pose>' +
      '<visual name="tool_surface"><geometry><sphere><radius>1</radius></sphere></geometry></visual>' +
      '</link><joint name="rotate" type="revolute"><parent>base</parent><child>tool</child>' +
      '<axis><xyz>0 1 0</xyz><limit><effort>20</effort></limit></axis></joint></model></sdf>',
  );
  const ranged = await applyModelFormatAction('sdf', initial, {
    kind: 'set_simulation_joint_limits',
    joint: 'rotate',
    lower: -0.5,
    upper: 0.8,
  });
  const edited = await applyModelFormatAction('sdf', ranged, {
    kind: 'set_simulation_position',
    element: 'link',
    name: 'tool',
    position: [0, 0, 2],
  });
  const result = await parseSimulation(edited, 'sdf', unavailable, unavailable);
  assert.equal(result.joints[0].min, -0.5);
  assert.equal(result.joints[0].max, 0.8);
  assert.deepEqual(result.object.getObjectByName('tool')?.position.toArray(), [0, 0, 2]);
  assert.match(decode(edited), /relative_to="base" rotation_format="quat_xyzw">0 0 2 0 0 0 1/);
  assert.match(decode(edited), /<xyz>0 1 0<\/xyz><limit><effort>20<\/effort>/);
});

test('XML edits reject external entities, ambiguous parts, and inherited multi-axis MuJoCo joints', async () => {
  const setPosition = (bytes: ArrayBuffer) =>
    applyModelFormatAction('mjcf', bytes, {
      kind: 'set_simulation_position',
      element: 'body',
      name: 'x',
      position: [0, 0, 2],
    });
  await assert.rejects(setPosition(encode('<!DOCTYPE mujoco><mujoco/>')), /entities/);
  await assert.rejects(
    setPosition(encode('<mujoco><worldbody><body name="x"/><body name="x"/></worldbody></mujoco>')),
    /Several body elements/,
  );
  await assert.rejects(
    applyModelFormatAction(
      'mjcf',
      encode(
        '<mujoco><default><default class="ballClass"><joint type="ball"/></default></default>' +
          '<worldbody><body childclass="ballClass"><joint name="x"/></body></worldbody></mujoco>',
      ),
      { kind: 'set_simulation_joint_limits', joint: 'x', lower: 0, upper: 1 },
    ),
    /hinge or slide/,
  );
});

test('Collada keeps its mesh and loads with the edited document unit', async () => {
  const edited = await applyModelFormatAction(
    'dae',
    source('test/fixtures/artifacts/simulation/meshes/triangle.dae'),
    {
      kind: 'set_collada_unit_scale',
      metersPerUnit: 0.01,
    },
  );
  const previous = globalThis.DOMParser;
  try {
    Reflect.set(globalThis, 'DOMParser', DOMParser);
    const next = new ColladaLoader().parse(decode(edited), '')!;
    assert.deepEqual(next.scene.scale.toArray(), [0.01, 0.01, 0.01]);
    assert.ok(next.scene.getObjectByName('Triangle'));
  } finally {
    Reflect.set(globalThis, 'DOMParser', previous);
  }
});

test('DXF recolors its named layer and preserves hidden state, entities, and line endings', async () => {
  const drawing =
    '  0\r\nSECTION\r\n  2\r\nTABLES\r\n  0\r\nTABLE\r\n  2\r\nLAYER\r\n  70\r\n1\r\n' +
    '  0\r\nLAYER\r\n  2\r\nCutouts\r\n  70\r\n0\r\n  62\r\n -1 \r\n  6\r\nCONTINUOUS\r\n' +
    '  0\r\nENDTAB\r\n  0\r\nENDSEC\r\n  0\r\nSECTION\r\n  2\r\nENTITIES\r\n' +
    '  0\r\nLINE\r\n  8\r\nCutouts\r\n10\r\n0\r\n20\r\n0\r\n11\r\n1\r\n21\r\n1\r\n  0\r\nENDSEC\r\n  0\r\nEOF\r\n';
  const bytes = await applyModelFormatAction('dxf', encode(drawing), {
    kind: 'set_dxf_layer_color',
    layer: 'cutouts',
    colorIndex: 3,
  });
  assert.equal(decode(bytes), drawing.replace(' -1 \r\n', ' -3 \r\n'));
  const parsed = new DxfParser().parseSync(decode(bytes));
  assert.equal(parsed?.tables.layer.layers.Cutouts.colorIndex, 3);
  assert.equal(parsed?.tables.layer.layers.Cutouts.visible, false);
  assert.equal(parsed?.entities.length, 1);
});

test('LAS and LAZ translate preview points with no rewrites outside the coordinate header', async () => {
  const wasm = source('node_modules/laz-perf/lib/node/laz-perf.wasm');
  const offset: [number, number, number] = [2, -4, 5];
  for (const format of ['las', 'laz']) {
    const input = source(`test/fixtures/artifacts/scientific/points.${format}`);
    const output = await applyModelFormatAction(format, input, {
      kind: 'translate_point_cloud',
      offset,
    });
    assert.deepEqual(new Uint8Array(output, 0, 155), new Uint8Array(input, 0, 155));
    assert.deepEqual(new Uint8Array(output, 227), new Uint8Array(input, 227));
    const before = format === 'las' ? parseLas(input) : await parseLaz(input, wasm);
    const after = format === 'las' ? parseLas(output) : await parseLaz(output, wasm);
    const first = before.getAttribute('position').array;
    const next = after.getAttribute('position').array;
    assert.equal(first.length, next.length);
    for (let i = 0; i < first.length; i++)
      assert.ok(Math.abs(next[i] - first[i] - offset[i % 3]) < 1e-6);
    assert.deepEqual(after.getAttribute('color').array, before.getAttribute('color').array);
    before.dispose();
    after.dispose();
  }
});

test('3MF moves a single build instance while preserving its rotation, resources, and ZIP siblings', async () => {
  const item = '<item objectid="1" transform="0 1 0 -1 0 0 0 0 2 10 20 30"/>';
  const model =
    '<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="millimeter">' +
    '<resources><object id="1" name="Part"/></resources><build>' +
    '<item objectid="1"/>' +
    item +
    '</build></model>';
  const sibling = Uint8Array.of(1, 2, 3);
  const data = zipSync({ '3D/3dmodel.model': strToU8(model), 'Metadata/preset.bin': sibling });
  const output = await applyModelFormatAction('3mf', new Uint8Array(data).buffer, {
    kind: 'set_3mf_build_position',
    item: 1,
    position: [8, 9, 3],
  });
  const files = unzipSync(new Uint8Array(output));
  assert.deepEqual(files['Metadata/preset.bin'], sibling);
  assert.equal(strFromU8(files['3D/3dmodel.model']), model.replace('10 20 30', '8 9 3'));
  await assert.rejects(
    applyModelFormatAction(
      '3mf',
      new Uint8Array(
        zipSync({ '3D/3dmodel.model': strToU8(model), '_xmlsignatures/sig1.xml': sibling }),
      ).buffer,
      { kind: 'set_3mf_build_position', item: 1, position: [8, 9, 3] },
    ),
    /Signed model packages/,
  );
});

test('AMF changes units in standalone XML or a ZIP while preserving geometry and related entries', async () => {
  const amf = '<amf unit="millimeter"><object id="0"><mesh><vertices/></mesh></object></amf>';
  const updated = amf.replace('millimeter', 'inch');
  const action = { kind: 'set_amf_unit', unit: 'inch' } as const;
  assert.equal(decode(await applyModelFormatAction('amf', encode(amf), action)), updated);
  const thumbnail = Uint8Array.of(5, 42, 12);
  const zip = new Uint8Array(zipSync({ 'sample.amf': strToU8(amf), 'thumbnail.png': thumbnail }))
    .buffer;
  const files = unzipSync(new Uint8Array(await applyModelFormatAction('amf', zip, action)));
  assert.equal(strFromU8(files['sample.amf']), updated);
  assert.deepEqual(files['thumbnail.png'], thumbnail);
});

const vtkAction = { kind: 'translate_vtk_points', offset: [3, 5, 7] } as const;
const moveVtk = (format: string, input: ArrayBuffer) =>
  applyModelFormatAction(format, input, { ...vtkAction, offset: [...vtkAction.offset] });

test('legacy VTK moves ASCII points and preserves topology and normal records', async () => {
  const original =
    decode(source('test/fixtures/artifacts/scientific/surface.vtk')).replace(
      'Triangle',
      'Triángulo',
    ) + 'POINT_DATA 3\nNORMALS normals float\n0 0 1 0 0 1 0 0 1\n';
  const output = await moveVtk('vtk', encode(original));
  assert.equal(decode(output), original.replace('0 0 0 1 0 0 0 1 0', '3 5 7 4 5 7 3 6 7'));
  const preview = new VTKLoader().parse(encode(decode(output).padEnd(250)), '');
  assert.deepEqual(Array.from(preview.getAttribute('position').array), [3, 5, 7, 4, 5, 7, 3, 6, 7]);
  assert.deepEqual(Array.from(preview.index!.array), [0, 1, 2]);
  assert.deepEqual(Array.from(preview.getAttribute('normal').array), [0, 0, 1, 0, 0, 1, 0, 0, 1]);
});

test('legacy binary VTK moves only its big-endian point coordinates', async () => {
  const header = new TextEncoder().encode(
    '# vtk DataFile Version 3.0\nTriangle\nBINARY\nDATASET POLYDATA\nPOINTS 3 float\n',
  );
  const cellHeader = new TextEncoder().encode('\nPOLYGONS 1 4\n');
  const input = new Uint8Array(250);
  input.fill(32);
  input.set(header);
  const points = new DataView(input.buffer, header.length, 36);
  for (const [i, point] of [0, 0, 0, 1, 0, 0, 0, 1, 0].entries()) points.setFloat32(i * 4, point);
  input.set(cellHeader, header.length + 36);
  const cellsAt = header.length + 36 + cellHeader.length;
  const cells = new DataView(input.buffer, cellsAt, 16);
  for (const [i, value] of [3, 0, 1, 2].entries()) cells.setUint32(i * 4, value);
  input[cellsAt + 16] = 10;
  const output = await moveVtk('vtk', input.buffer);
  assert.deepEqual(new Uint8Array(output, header.length + 36), input.subarray(header.length + 36));
  const preview = new VTKLoader().parse(output, '');
  assert.deepEqual(Array.from(preview.getAttribute('position').array), [3, 5, 7, 4, 5, 7, 3, 6, 7]);
  assert.deepEqual(Array.from(preview.index!.array), [0, 1, 2]);
});

test('VTP and VTU move points while retaining topology and scalar visualization', async () => {
  const vtp = decode(source('test/fixtures/artifacts/scientific/surface.vtp')).replace(
    '<Points><DataArray',
    '<Points><DataArray RangeMin="0" RangeMax="1"',
  );
  const vtu = vtp
    .replaceAll('PolyData', 'UnstructuredGrid')
    .replaceAll('Polys', 'Cells')
    .replace('</Cells>', '<DataArray Name="types" format="ascii">5</DataArray></Cells>');
  for (const [format, input] of [
    ['vtp', vtp],
    ['vtu', vtu],
  ]) {
    const original = encode(input);
    const output = await moveVtk(format, original);
    const preview = parseVtkXml(output);
    const before = parseVtkXml(original);
    assert.deepEqual(
      Array.from(preview.getAttribute('position').array),
      [3, 5, 7, 4, 5, 7, 3, 6, 7],
    );
    assert.deepEqual(preview.index!.array, before.index!.array);
    assert.deepEqual(preview.getAttribute('color').array, before.getAttribute('color').array);
    assert.doesNotMatch(decode(output), /RangeMin|RangeMax/);
  }
  await assert.rejects(
    moveVtk('vtp', encode(vtp.replace('format="ascii"', 'format="appended"'))),
    /ASCII float triplets/,
  );
});

test('3DS adds or changes scene scale without rebuilding mesh chunks', async () => {
  const input = source('test/fixtures/geometry/block.3ds');
  const scaled = await applyModelFormatAction('3ds', input, {
    kind: 'set_3ds_master_scale',
    scale: 2,
  });
  const edited = await applyModelFormatAction('3ds', scaled, {
    kind: 'set_3ds_master_scale',
    scale: 3,
  });
  assert.equal(scaled.byteLength, input.byteLength + 10);
  assert.equal(edited.byteLength, scaled.byteLength);
  assert.deepEqual(new Uint8Array(edited, 22), new Uint8Array(input, 12));
  const loader = new TDSLoader();
  const before = loader.parse(input, '');
  const after = loader.parse(edited, '');
  assert.equal(before.children[0].name, after.children[0].name);
  assert.equal(
    new Box3().setFromObject(after).getSize(new Vector3()).x,
    new Box3().setFromObject(before).getSize(new Vector3()).x * 3,
  );
});

test('IFC renames the selected Express ID while preserving its geometry and linked entities', async () => {
  const input = source('test/fixtures/geometry/block.ifc');
  const renamed = "Pièce d'atelier";
  const edited = await applyModelFormatAction('ifc', input, {
    kind: 'rename_ifc_object',
    expressId: 13,
    name: renamed,
  });
  assert.equal(
    decode(edited),
    decode(input).replace('Fixture block', "Pi\\X2\\00E8\\X0\\ce d''atelier"),
  );
  const api = new IfcAPI();
  await api.Init(undefined, true);
  const model = api.OpenModel(new Uint8Array(edited));
  assert.ok(model >= 0);
  try {
    assert.equal(api.GetLine(model, 13).Name.value, renamed);
    assert.equal(api.GetLine(model, 6).Name.value, 'Fixture project');
    const counts: Array<[number, number]> = [];
    api.StreamAllMeshes(model, (mesh) => counts.push([mesh.expressID, mesh.geometries.size()]));
    assert.deepEqual(counts, [[13, 1]]);
  } finally {
    api.CloseModel(model);
  }
  await assert.rejects(
    applyModelFormatAction('ifc', input, {
      kind: 'rename_ifc_object',
      expressId: 14,
      name: renamed,
    }),
    /does not have an editable object name/,
  );
});
