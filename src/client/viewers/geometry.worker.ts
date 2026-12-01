import ManifoldModule, { type ManifoldToplevel } from 'manifold-3d';
import manifoldWasmUrl from 'manifold-3d/manifold.wasm?url&inline';
import { drillGlb, type GlbDrill, type GlbDrillTarget } from './gltf-geometry-edits';
import { editStl, type StlEdit } from './stl-geometry-edits';
import type { StlPoint } from './stl-mesh';
import { inspectStl, repairStl } from './stl-repair';
import { bundleStlSplit, splitStl } from './stl-split';
import { patternStl } from './stl-pattern';
import { booleanStl, type StlBooleanOptions } from './stl-boolean';
import { hollowStl } from './stl-hollow';
import { simplifyStl } from './stl-simplify';
import { readObjSolidInput, writeObjSolid } from './obj-solid';

export type StlTask =
  | { kind: 'stl-edit'; edit: StlEdit }
  | { kind: 'stl-inspect' }
  | { kind: 'stl-repair'; options: Parameters<typeof repairStl>[1] }
  | { kind: 'stl-split'; plane: { point: StlPoint; normal: StlPoint }; name: string }
  | { kind: 'stl-pattern'; pattern: Parameters<typeof patternStl>[1] }
  | { kind: 'stl-boolean'; operand: ArrayBuffer; operandFormat?: 'obj'; options: StlBooleanOptions }
  | { kind: 'stl-hollow'; options: Parameters<typeof hollowStl>[1] }
  | { kind: 'stl-simplify'; options: Parameters<typeof simplifyStl>[1] };

export type GeometryTask =
  | (StlTask & { meshFormat?: 'obj' })
  | { kind: 'glb-drill'; target: GlbDrillTarget; drill: GlbDrill };
export type GeometryResponse = { bytes?: ArrayBuffer; report?: object; error?: string };

type SolidTask = Exclude<GeometryTask, { kind: 'stl-inspect' | 'stl-repair' }>;

function runTask(
  source: ArrayBuffer,
  task: SolidTask,
  engine: ManifoldToplevel,
  obj?: { name?: string },
): GeometryResponse {
  switch (task.kind) {
    case 'glb-drill':
      return { bytes: drillGlb(source, task.target, task.drill, engine) };
    case 'stl-edit':
      return { bytes: editStl(source, task.edit, engine) };
    case 'stl-split': {
      const result = splitStl(source, task.plane, engine);
      if (obj)
        return {
          bytes: bundleStlSplit(
            {
              positive: writeObjSolid(result.positive, obj.name),
              negative: writeObjSolid(result.negative, obj.name),
            },
            task.name,
            'obj',
          ),
        };
      return { bytes: bundleStlSplit(result, task.name) };
    }
    case 'stl-pattern':
      return { bytes: patternStl(source, task.pattern, engine) };
    case 'stl-boolean': {
      const operand =
        task.operandFormat === 'obj' ? readObjSolidInput(task.operand).bytes : task.operand;
      const bytes = booleanStl(source, operand, task.options, engine);
      const { clearance } = task.options;
      return { bytes, ...(clearance && { report: { clearance, resolution: clearance / 2 } }) };
    }
    case 'stl-hollow':
      return hollowStl(source, task.options, engine);
    case 'stl-simplify':
      return simplifyStl(source, task.options, engine);
  }
}

self.onmessage = async ({ data }: MessageEvent<{ source: ArrayBuffer; task: GeometryTask }>) => {
  try {
    const { task } = data;
    const obj =
      'meshFormat' in task && task.meshFormat === 'obj'
        ? readObjSolidInput(data.source)
        : undefined;
    const source = obj?.bytes ?? data.source;
    if (task.kind === 'stl-inspect') {
      self.postMessage({ report: inspectStl(source) });
      return;
    }
    if (task.kind === 'stl-repair') {
      const before = inspectStl(source);
      const repaired = repairStl(source, task.options);
      const bytes = obj ? writeObjSolid(repaired, obj.name) : repaired;
      self.postMessage(
        { bytes, report: { before, after: inspectStl(repaired) } },
        { transfer: [bytes] },
      );
      return;
    }

    const encoded = manifoldWasmUrl.slice(manifoldWasmUrl.indexOf(',') + 1);
    const wasmBinary = Uint8Array.from(atob(encoded), (value) => value.charCodeAt(0));
    const options = { wasmBinary, locateFile: () => manifoldWasmUrl };
    const engine = await ManifoldModule(options);
    engine.setup();
    const result = runTask(source, task, engine, obj);
    if (obj && result.bytes && task.kind !== 'stl-split')
      result.bytes = writeObjSolid(result.bytes, obj.name);
    self.postMessage(result, { transfer: result.bytes ? [result.bytes] : [] });
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : 'Geometry editing failed.',
    });
  }
};
