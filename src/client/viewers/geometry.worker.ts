import ManifoldModule from 'manifold-3d';
import manifoldWasmUrl from 'manifold-3d/manifold.wasm?url&inline';
import { drillGlb, type GlbDrill, type GlbDrillTarget } from './gltf-geometry-edits';

self.onmessage = async ({
  data,
}: MessageEvent<{
  source: ArrayBuffer;
  target: GlbDrillTarget;
  drill: GlbDrill;
}>) => {
  try {
    const encoded = manifoldWasmUrl.slice(manifoldWasmUrl.indexOf(',') + 1);
    const wasmBinary = Uint8Array.from(atob(encoded), (value) => value.charCodeAt(0));
    const options = { wasmBinary, locateFile: () => manifoldWasmUrl };
    const engine = await ManifoldModule(options);
    engine.setup();
    const bytes = drillGlb(data.source, data.target, data.drill, engine);
    self.postMessage({ bytes }, { transfer: [bytes] });
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : 'Geometry editing failed.',
    });
  }
};
