import { z } from 'zod';

const name = z.string().min(1).max(256);
const coordinate = z.number().min(-1e9).max(1e9);
const position = z.tuple([coordinate, coordinate, coordinate]);
const simulationFormats = ['urdf', 'sdf', 'mjcf'];

export const modelFormatActions = [
  z.strictObject({
    kind: z.literal('set_simulation_joint_limits'),
    joint: name.describe('Name of a locally authored joint.'),
    lower: coordinate.describe('Lower limit in units used by the source simulation file.'),
    upper: coordinate.describe('Upper limit in units used by the source simulation file.'),
  }),
  z.strictObject({
    kind: z.literal('set_simulation_position'),
    element: z.enum(['joint', 'visual', 'collision', 'model', 'link', 'body', 'geom', 'frame']),
    name: name.describe('Unique name for this element type in the source file.'),
    position: position.describe('Absolute position in the element’s authored local frame.'),
  }),
  z.strictObject({
    kind: z.literal('set_dxf_layer_color'),
    layer: name,
    colorIndex: z.number().int().min(1).max(255).describe('AutoCAD Color Index, from 1 to 255.'),
  }),
  z.strictObject({
    kind: z.literal('rename_ifc_object'),
    expressId: z
      .number()
      .int()
      .positive()
      .describe('Numeric ID printed after # in the object label.'),
    name,
  }),
  z.strictObject({
    kind: z.literal('set_3ds_master_scale'),
    scale: z.number().min(1e-6).max(1e6).describe('Absolute 3DS scene master scale.'),
  }),
  z.strictObject({
    kind: z.literal('translate_point_cloud'),
    offset: position.describe('Translation along X, Y, and Z in source coordinate units.'),
  }),
  z.strictObject({
    kind: z.literal('translate_vtk_points'),
    offset: position.describe('Translation along X, Y, and Z in authored VTK coordinate units.'),
  }),
  z.strictObject({
    kind: z.literal('set_collada_unit_scale'),
    metersPerUnit: z.number().min(1e-9).max(1e9),
  }),
  z.strictObject({
    kind: z.literal('set_3mf_build_position'),
    item: z
      .number()
      .int()
      .nonnegative()
      .max(1999)
      .describe('Zero-based item in the 3MF build list.'),
    position: position.describe('Absolute build position in the model’s authored units.'),
  }),
  z.strictObject({
    kind: z.literal('set_amf_unit'),
    unit: z.enum(['millimeter', 'inch', 'feet', 'meter', 'micron']),
  }),
] as const;

export type ModelFormatAction = z.infer<(typeof modelFormatActions)[number]>;

export const modelFormats: Record<ModelFormatAction['kind'], string[]> = {
  set_simulation_joint_limits: simulationFormats,
  set_simulation_position: simulationFormats,
  set_dxf_layer_color: ['dxf'],
  rename_ifc_object: ['ifc'],
  set_3ds_master_scale: ['3ds'],
  translate_point_cloud: ['las', 'laz'],
  translate_vtk_points: ['vtk', 'vtp', 'vtu'],
  set_collada_unit_scale: ['dae'],
  set_3mf_build_position: ['3mf'],
  set_amf_unit: ['amf'],
};

export async function applyModelFormatAction(
  format: string,
  source: ArrayBuffer,
  action: ModelFormatAction,
): Promise<ArrayBuffer> {
  if (!modelFormats[action.kind].includes(format))
    throw new Error('This edit does not match the file format.');
  switch (action.kind) {
    case 'set_simulation_joint_limits':
    case 'set_simulation_position':
    case 'set_collada_unit_scale':
      return (await import('./viewers/model-xml-edits')).editModelXml(format, source, action);
    case 'set_dxf_layer_color':
      return (await import('./viewers/cad-source-edits')).setDxfLayerColor(
        source,
        action.layer,
        action.colorIndex,
      );
    case 'rename_ifc_object':
      return (await import('./viewers/cad-source-edits')).renameIfcObject(
        source,
        action.expressId,
        action.name,
      );
    case 'set_3ds_master_scale':
      return (await import('./viewers/cad-source-edits')).set3dsMasterScale(source, action.scale);
    case 'translate_point_cloud':
      return (await import('./viewers/point-cloud-edits')).translateLas(
        source,
        format,
        action.offset,
      );
    case 'translate_vtk_points':
      return (await import('./viewers/vtk-edits')).translateVtkPoints(
        source,
        format,
        action.offset,
      );
    case 'set_3mf_build_position':
    case 'set_amf_unit':
      return (await import('./viewers/print-model-edits')).editPrintModel(source, action);
  }
}
