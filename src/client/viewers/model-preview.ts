import { modelLimits } from '../../shared/preview-limits';
import type { Object3D } from 'three';
import type { GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { joinAssetReference } from '../../shared/asset-path';
import type { Artifact, ViewerProps } from '../../shared/types';
import { cadDecoder, embeddedParserWorker, readAsset, readBytes } from '../backend';
import advancedWorkerUrl from './advanced.worker?worker&url';
import cadWorkerUrl from './cad.worker?worker&url';
import { parseMeshAsset } from './mesh-assets';
import type { Joint } from './model-joints';
import {
  disposeModel,
  previewObjectFromParts,
  partsFromObject,
  type Part,
  type TextureBindings,
} from './model-parts';
import { readModelImage, type ModelImage } from './model-textures';
import ModelWorker from './model.worker?worker&inline';
import { parsePrintModel } from './print-model';

type ModelPreview =
  | { empty: true }
  | {
      object: Object3D;
      loadTextures?: (progress: (done: number, total: number) => void) => Promise<void>;
      parser?: GLTFParser;
      source?: ArrayBuffer;
      joints?: Joint[];
      release?: () => void;
    };

type WorkerResult = {
  type?: undefined;
  parts?: Part[];
  images?: Map<string, ModelImage>;
  linkedImages?: boolean;
  joints?: Joint[];
  empty?: boolean;
  error?: string;
};
type WorkerMessage =
  | WorkerResult
  | { type: 'asset'; requestId: number; path: string }
  | { type: 'mesh'; requestId: number; path?: string; data: ArrayBuffer; format: string };

export async function loadModelPreview(
  artifact: Artifact,
  companion: ViewerProps['readAsset'],
  signal: AbortSignal,
): Promise<ModelPreview> {
  const data = await readBytes(artifact, modelLimits.inputBytes, false, signal);
  signal.throwIfAborted();
  const { id: format } = artifact.format;
  if (format === '3mf' || format === 'amf') return parsePrintModel(format, data, signal);

  const assets = new Map<string, Promise<ArrayBuffer>>();
  let assetBytes = artifact.size;
  const loadAsset = async (path: string) => {
    signal.throwIfAborted();
    let pending = assets.get(path);
    if (!pending) {
      if (assets.size >= modelLimits.assets)
        throw new Error('Model exceeds the 512 linked asset limit.');
      pending = (companion ? companion(path, signal) : readAsset(artifact, path, signal)).then(
        (bytes) => {
          if (assetBytes + bytes.byteLength > modelLimits.assetBytes)
            throw new Error('Model and linked assets exceed 256 MiB.');
          assetBytes += bytes.byteLength;
          return bytes;
        },
      );
      assets.set(path, pending);
    }
    return (await pending).slice(0);
  };

  if (format === 'glb' || format === 'gltf' || format === 'dae') {
    const parsed = await parseMeshAsset(format, data, loadAsset, signal);
    return { ...parsed, source: format === 'dae' ? undefined : data };
  }
  const result = await loadModelInWorker(artifact, data, loadAsset, signal);
  signal.throwIfAborted();
  if (result.empty) return { empty: true };
  const bindings: TextureBindings = new Map();
  const object = await previewObjectFromParts(result.parts ?? [], bindings, signal);
  const images = result.images ?? new Map<string, ModelImage>();
  for (const name of images.keys()) if (!bindings.has(name)) images.delete(name);
  if (!images.size && !(result.linkedImages && bindings.size))
    return { object, joints: result.joints };
  return {
    object,
    joints: result.joints,
    async loadTextures(progress) {
      if (result.linkedImages) {
        progress(0, bindings.size);
        for (const name of bindings.keys()) {
          signal.throwIfAborted();
          try {
            const image = readModelImage(await loadAsset(name));
            if (image) images.set(name, image);
          } catch {
            signal.throwIfAborted();
            // Missing or unsupported images leave the authored material color visible.
          }
        }
      }
      const requestedPixels = [...images.values()].reduce(
        (sum, image) => sum + image.width * image.height,
        0,
      );
      const scale = Math.min(1, Math.sqrt(modelLimits.texturePixels / requestedPixels));
      let pixels = 0;
      let done = 0;
      const total = images.size;
      for (const [name, { data, mime, width, height }] of images) {
        signal.throwIfAborted();
        const apply = bindings.get(name);
        const targetWidth = Math.max(1, Math.floor(width * scale));
        const targetHeight = Math.max(1, Math.floor(height * scale));
        const targetPixels = targetWidth * targetHeight;
        if (apply && pixels + targetPixels <= modelLimits.texturePixels) {
          const bitmap = await createImageBitmap(new Blob([data], { type: mime }), {
            ...(scale < 1 && {
              resizeWidth: targetWidth,
              resizeHeight: targetHeight,
              resizeQuality: 'high',
            }),
            imageOrientation: 'flipY',
            premultiplyAlpha: 'none',
            colorSpaceConversion: 'none',
          }).catch(() => undefined);
          if (signal.aborted) {
            bitmap?.close();
            signal.throwIfAborted();
          }
          if (bitmap) {
            for (const bind of apply) bind(bitmap);
            pixels += targetPixels;
          }
        }
        images.delete(name);
        bindings.delete(name);
        progress(++done, total);
      }
    },
  };
}

async function loadModelInWorker(
  artifact: Artifact,
  data: ArrayBuffer,
  loadAsset: (path: string) => Promise<ArrayBuffer>,
  signal: AbortSignal,
): Promise<WorkerResult> {
  const { id: format } = artifact.format;
  const decoder = ['step', 'iges', 'brep'].includes(format)
    ? 'cad'
    : format === '3dm'
      ? 'rhino'
      : ['laz', 'ifc'].includes(format)
        ? format
        : undefined;
  const wasm = decoder ? await cadDecoder(signal, decoder) : undefined;
  signal.throwIfAborted();
  const advanced = ['3dm', 'ifc', 'fbx', '3ds', 'dxf'].includes(format);
  const worker = advanced
    ? await embeddedParserWorker(advancedWorkerUrl, signal)
    : decoder
      ? await embeddedParserWorker(cadWorkerUrl, signal)
      : new ModelWorker();

  let active = true;
  let timer: number | undefined;
  let cancel: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    return await new Promise<WorkerResult>((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      timer = window.setTimeout(
        () => reject(new Error('Model parsing exceeded 90 seconds.')),
        modelLimits.parseTimeoutMs,
      );
      worker.onmessage = async ({ data: message }: MessageEvent<WorkerMessage>) => {
        if (!active || signal.aborted) return;
        if (message.type === undefined) {
          if (message.error) reject(new Error(message.error));
          else resolve(message);
          return;
        }
        const { requestId, path } = message;
        try {
          if (message.type === 'asset') {
            const bytes = await loadAsset(message.path);
            if (active && !signal.aborted) worker.postMessage({ requestId, data: bytes }, [bytes]);
          } else {
            const parsed = await parseMeshAsset(
              message.format,
              message.data,
              (uri) => loadAsset(path ? joinAssetReference(path, uri) : uri),
              signal,
            );
            try {
              const parts = partsFromObject(parsed.object);
              if (active && !signal.aborted) worker.postMessage({ requestId, parts });
            } finally {
              parsed.release();
              disposeModel(parsed.object);
            }
          }
        } catch (error) {
          if (active && !signal.aborted)
            worker.postMessage({
              requestId,
              error: error instanceof Error ? error.message : 'Couldn’t load model asset.',
            });
        }
      };
      worker.onerror = (event) => {
        reject(
          new Error(
            `Model parser failed. ${event.message || 'This host may not permit parsing workers.'}`,
          ),
        );
      };
      worker.postMessage({ data, format, name: artifact.name, wasm }, wasm ? [data, wasm] : [data]);
    });
  } finally {
    active = false;
    clearTimeout(timer);
    if (cancel) signal.removeEventListener('abort', cancel);
    worker.terminate();
  }
}
