import { measurementUnit, measureInWorker } from './measure-faces';
import type {
  FaceMeasurement,
  ModelAxesPlacement,
  ModelViewAction,
  ModelViewPreset,
} from '../../shared/view';
import { createModelAxes } from './model-axes';
import { partBounds } from './model-bounds';
import { scrollModelCamera, surfaceScrollScale } from './model-scroll';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import * as T from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { cadSurfaces, disposeModel } from './model-parts';
import { loadModelPreview } from './model-preview';
import type { ViewerProps } from '../../shared/types';
import {
  maxModelParts,
  modelViewAction,
  modelViewPresets,
  selectionKey,
  type SelectedPart,
} from '../../shared/view';
import { Icon } from '../Icon';
import Select from '../Select';
import {
  readBytes,
  canDownloadArtifact,
  canPrepareHostFileEdit,
  downloadArtifact,
  saveHostFile,
} from '../backend';
import { repaintGlb, repaintGltf, type GlbPaint } from './glb-edits';
import { isRotatableMesh, rotateMeshSource, type RotationAxis } from './mesh-edits';
import { editStepFile } from './step-file';
import { buildPose, type Joint, type JointHandle } from './model-joints';
import { dragJoint } from './model-joint-drag';
import {
  faceNormal,
  faceOverlay,
  findFace,
  sameFace,
  worldFaceVertices,
  type FacePatch,
} from './model-faces';

type PaintablePart = Omit<GlbPaint, 'color'> & {
  mesh: T.Mesh;
  material: T.MeshStandardMaterial | T.MeshBasicMaterial;
};
type Drawable = T.Mesh | T.Points | T.LineSegments;
type Target = { object: Drawable; face?: FacePatch };
type Highlight = { target: Target; group: T.Group; update: () => void; dispose: () => void };
type PartReference = { name: string; stableId?: string };
type ModelViewState = {
  position: T.Vector3;
  orbitTarget: T.Vector3;
  near: number;
  far: number;
  axes: ModelAxesPlacement;
  isolatedPart?: PartReference;
  parts: (PartReference & { target: Target; localPoint: T.Vector3 })[];
  partCount: number;
};
const modelViewDirections: Record<ModelViewPreset, T.Vector3> = {
  perspective: new T.Vector3(1, 1, 1).normalize(),
  front: new T.Vector3(0, 0, 1),
  right: new T.Vector3(1, 0, 0),
  back: new T.Vector3(0, 0, -1),
  left: new T.Vector3(-1, 0, 0),
  top: new T.Vector3(0, 1, 0),
  bottom: new T.Vector3(0, -1, 0),
};
export default function ModelViewer(props: ViewerProps) {
  const [presented, setPresented] = useState<ViewerProps>();
  const currentView = useRef<() => ModelViewState>(undefined);
  const previous = presented?.artifact !== props.artifact ? presented : undefined;
  return (
    <div className="model-preview">
      {(previous ? [previous, props] : [props]).map((scene) => (
        <div
          className="model-preview-layer"
          key={`${scene.artifact.id}-${scene.artifact.revision}`}
          data-preparing={previous && scene === props ? true : undefined}
          inert={scene === previous}
        >
          <ModelScene
            {...scene}
            currentView={currentView}
            onReady={scene === props ? () => setPresented(props) : undefined}
          />
        </div>
      ))}
    </div>
  );
}

function ModelScene({
  artifact,
  onSelect,
  onDeselect,
  onShareSelection,
  chatPartIds,
  onSaveCopy,
  onContext,
  command,
  onCommandResult,
  captureRef,
  resolvePartRef,
  clearSelectionRef,
  readAsset,
  currentView,
  onReady,
}: ViewerProps & {
  currentView: RefObject<(() => ModelViewState) | undefined>;
  onReady?: () => void;
}) {
  const mount = useRef<HTMLDivElement>(null);
  const announcement = useRef<HTMLDivElement>(null);
  const paint = useRef<
    | ((id: string, color: string, save?: boolean, signal?: AbortSignal) => Promise<string>)
    | undefined
  >(undefined);
  const paintFace = useRef<
    | ((id: string, index: number, color: string, signal?: AbortSignal) => Promise<string>)
    | undefined
  >(undefined);
  const rotateModel = useRef<
    ((axis: RotationAxis, signal?: AbortSignal) => Promise<string>) | undefined
  >(undefined);
  const measureFaces = useRef<
    ((ids: [string, string], signal?: AbortSignal) => Promise<FaceMeasurement>) | undefined
  >(undefined);
  const pointAtPart = useRef<((id?: string) => string) | undefined>(undefined);
  const setAxes = useRef<((placement: ModelAxesPlacement) => string) | undefined>(undefined);
  const changeModelView = useRef<((action: ModelViewAction) => string) | undefined>(undefined);
  const changePose = useRef<((jointId?: string, value?: number) => string) | undefined>(undefined);
  const updateChatHighlight = useRef<((ids?: readonly string[]) => void) | undefined>(undefined);
  const handledCommand = useRef<string | undefined>(undefined);
  const callbacks = useRef({
    onSelect,
    onDeselect,
    onShareSelection,
    onSaveCopy,
    onContext,
    onReady,
  });
  const captureModel = useRef<NonNullable<ViewerProps['captureRef']>['current']>(null);
  const resolveModelPart = useRef<NonNullable<ViewerProps['resolvePartRef']>['current']>(null);
  const clearModelSelection = useRef<(() => void) | undefined>(undefined);
  const publishModel = useRef<(() => void) | undefined>(undefined);
  const [error, setError] = useState('');
  const [emptyScene, setEmptyScene] = useState(false);
  const [loading, setLoading] = useState(true);
  const [viewPreset, setViewPreset] = useState<ModelViewPreset>();
  const [isolated, setIsolated] = useState(false);
  useLayoutEffect(() => {
    callbacks.current = { onSelect, onDeselect, onShareSelection, onSaveCopy, onContext, onReady };
  }, [onContext, onSelect, onDeselect, onShareSelection, onSaveCopy, onReady]);
  useLayoutEffect(() => {
    if (captureRef) captureRef.current = (ids) => captureModel.current?.(ids);
    if (resolvePartRef) resolvePartRef.current = (part) => resolveModelPart.current?.(part) ?? part;
    if (clearSelectionRef) clearSelectionRef.current = () => clearModelSelection.current?.();
    publishModel.current?.();
    return () => {
      if (captureRef) captureRef.current = null;
      if (resolvePartRef) resolvePartRef.current = null;
      if (clearSelectionRef) clearSelectionRef.current = null;
    };
  }, [captureRef, resolvePartRef, clearSelectionRef]);
  useEffect(() => {
    const host = mount.current!;
    const abort = new AbortController();
    let releaseModel: (() => void) | undefined;
    let renderer: T.WebGLRenderer;
    try {
      renderer = new T.WebGLRenderer({
        antialias: true,
        alpha: true,
        logarithmicDepthBuffer: true,
      });
    } catch {
      setError('WebGL is unavailable. Enable hardware acceleration to preview this model.');
      setLoading(false);
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.outputColorSpace = T.SRGBColorSpace;
    renderer.setClearColor(0x000000, 0);
    host.appendChild(renderer.domElement);
    renderer.domElement.setAttribute('aria-label', '3D model viewport');
    renderer.domElement.setAttribute('tabindex', '0');
    const scene = new T.Scene();
    scene.add(new T.HemisphereLight(0xffffff, 0x667080, 2.7));
    const light = new T.DirectionalLight(0xffffff, 3);
    light.position.set(3, 6, 4);
    scene.add(light);
    const camera = new T.PerspectiveCamera(40, 1, 0.01, 100000);
    camera.position.set(1, 0.7, 1);
    const orbit = new OrbitControls(camera, renderer.domElement);
    orbit.enableDamping = false;
    const axes = createModelAxes(renderer.domElement);
    let axesPlacement: ModelAxesPlacement = 'off';
    const render = () => {
      renderer.render(scene, camera);
      axes.draw(axesPlacement, camera, radius);
    };
    const box = new T.Box3(),
      center = new T.Vector3();
    let radius = 1;
    let lookOrigin: T.Vector3 | undefined;
    const lookOffset = new T.Vector3();
    const cameraDirection = new T.Vector3();
    let currentPreset: ModelViewPreset | undefined;
    orbit.addEventListener('change', () => {
      if (lookOrigin) {
        // Keep the rotation from OrbitControls and cancel the camera's translation.
        lookOffset.subVectors(lookOrigin, camera.position);
        orbit.target.add(lookOffset);
        camera.position.copy(lookOrigin);
        camera.updateMatrixWorld();
      }
      cameraDirection.copy(camera.position).sub(orbit.target).normalize();
      const preset = modelViewPresets.find(
        (direction) => modelViewDirections[direction].dot(cameraDirection) > 1 - 1e-8,
      );
      if (currentPreset !== preset) {
        currentPreset = preset;
        setViewPreset(preset);
      }
      render();
    });
    const meshes: Drawable[] = [];
    const surfaces: T.Mesh[] = [];
    const gltfObjects = new Map<T.Object3D, { node: number; primitive?: number }>();
    const authoredLayers = new Map<Drawable, number>();
    let isolatedObject: Drawable | undefined;
    function isAuthoredVisible(object: T.Object3D) {
      for (let current: T.Object3D | null = object; current; current = current.parent)
        if (!current.visible) return false;
      return true;
    }
    function isVisible(object: T.Object3D) {
      return (!isolatedObject || object === isolatedObject) && isAuthoredVisible(object);
    }
    const unitBox = new T.BoxGeometry(1, 1, 1);
    const edges = new T.EdgesGeometry(unitBox);
    const outline = new LineSegmentsGeometry().fromEdgesGeometry(edges);
    unitBox.dispose();
    edges.dispose();
    const selectionOutline = new LineMaterial({
      linewidth: 2,
      toneMapped: false,
      transparent: true,
      depthWrite: false,
      alphaToCoverage: true,
    });
    selectionOutline.onBeforeCompile = (shader) => {
      // Keep the full stroke above coplanar faces while retaining hidden-edge occlusion.
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <logdepthbuf_fragment>',
        `#include <logdepthbuf_fragment>
        #ifdef USE_LOGARITHMIC_DEPTH_BUFFER
          gl_FragDepth = max(0.0, gl_FragDepth - 0.0002);
        #endif`,
      );
    };
    const contextFill = new T.MeshBasicMaterial({
      transparent: true,
      opacity: 0.35,
      depthWrite: false,
      side: T.DoubleSide,
      toneMapped: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    let pointed: { id: string; highlight: Highlight } | undefined;
    const localBoxes = new WeakMap<Drawable, T.Matrix4>();
    const contextHighlights = new Map<string, Highlight>();
    const selected = new Map<
      string,
      { part: SelectedPart; target: Target; highlight: Highlight }
    >();
    let pose: ReturnType<typeof buildPose> | undefined;
    let poseRoot: T.Object3D;
    let followed = new Set<string>();
    function drawHighlights() {
      for (const [id, highlight] of contextHighlights) {
        if (!followed.has(id)) {
          highlight.dispose();
          contextHighlights.delete(id);
        }
      }
      for (const id of followed) {
        if (contextHighlights.has(id)) continue;
        const target = targetById(id);
        if (target) contextHighlights.set(id, highlightTarget(target, true));
      }
      for (const [id, { highlight }] of selected) {
        highlight.group.visible =
          isVisible(highlight.target.object) && !followed.has(id) && pointed?.id !== id;
        highlight.update();
      }
      for (const [id, highlight] of contextHighlights) {
        highlight.group.visible = isVisible(highlight.target.object) && pointed?.id !== id;
        highlight.update();
      }
      if (pointed) {
        pointed.highlight.group.visible = isVisible(pointed.highlight.target.object);
        pointed.highlight.update();
      }
      const shared = [...contextHighlights.keys()];
      if (shared.length) renderer.domElement.dataset.chatParts = shared.join(' ');
      else renderer.domElement.removeAttribute('data-chat-parts');
      render();
    }
    updateChatHighlight.current = (ids) => {
      followed = new Set(ids);
      drawHighlights();
      publishContext();
    };
    const applyAccent = () => {
      const style = getComputedStyle(host);
      selectionOutline.color.setStyle(style.getPropertyValue('--accent').trim() || style.color);
      contextFill.color.copy(selectionOutline.color);
      for (const object of meshes)
        if (object instanceof T.Points)
          for (const material of Array.isArray(object.material)
            ? object.material
            : [object.material])
            if (material instanceof T.PointsMaterial) material.color.copy(selectionOutline.color);
      if (meshes.length) render();
    };
    const themeObserver = new MutationObserver(applyAccent);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'style'],
    });
    const colorScheme = window.matchMedia('(prefers-color-scheme: dark)');
    colorScheme.addEventListener('change', applyAccent);
    applyAccent();
    const paintable = new Map<string, PaintablePart>();
    const colors = new Map<string, string>();
    // Keep direct-edit callbacks available while an indexed file awaits a write grant.
    const canPrepareEdit = canPrepareHostFileEdit(artifact);
    const editStep =
      artifact.format.id === 'step' && artifact.size <= 8 * 1024 * 1024 && canPrepareEdit;
    let source: ArrayBuffer | undefined;
    const resize = () => {
      const width = Math.max(1, host.clientWidth),
        height = Math.max(1, host.clientHeight);
      renderer.setSize(width, height);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      render();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    function placeCamera(target: T.Vector3, distance: number) {
      lookOrigin = undefined;
      const direction = camera.position.clone().sub(orbit.target).normalize();
      if (!direction.lengthSq()) camera.getWorldDirection(direction).negate();
      camera.position.copy(target).addScaledVector(direction, distance);
      orbit.target.copy(target);
      if (!orbit.update()) render();
    }
    function fit(target = center, framingRadius = radius) {
      const distance =
        framingRadius / Math.sin(T.MathUtils.degToRad(camera.fov / 2)) / Math.min(1, camera.aspect);
      camera.near = Math.max(framingRadius / 10000, 0.00001);
      camera.far = Math.max(radius * 1000, distance * 2, 100);
      camera.updateProjectionMatrix();
      placeCamera(target, distance * 1.2);
    }
    function setViewAngle(preset: ModelViewPreset) {
      lookOrigin = undefined;
      const distance = camera.position.distanceTo(orbit.target);
      camera.position.copy(modelViewDirections[preset]).multiplyScalar(distance).add(orbit.target);
      if (!orbit.update()) render();
    }
    function removePart(id: string, highlight: Highlight) {
      highlight.dispose();
      selected.delete(id);
    }
    function clearSelection() {
      for (const [id, { highlight }] of selected) removePart(id, highlight);
    }
    function publishSelection() {
      drawHighlights();
      publishContext();
      const parts = [...selected.values()].map(({ part }) => resolvePart(part));
      const last = parts.at(-1);
      if (!last) {
        renderer.domElement.removeAttribute('data-selected-part');
        callbacks.current.onDeselect?.(artifact);
        return;
      }
      renderer.domElement.dataset.selectedPart = selectionKey(last);
      callbacks.current.onSelect({
        ...last,
        artifactId: artifact.id,
        path: artifact.path,
        revision: artifact.revision,
        kind: 'object',
        parts,
      });
    }
    clearModelSelection.current = () => {
      lastTap = undefined;
      clearSelection();
      publishSelection();
    };
    function partName(object: T.Object3D) {
      const name: unknown = object.userData.name;
      return (
        (typeof name === 'string' ? name : object.name) ||
        object.parent?.name ||
        artifact.name
      ).slice(0, 200);
    }
    function stablePartId(object: Drawable) {
      const { usdPrimPath, rhinoObjectId } = object.userData;
      if (typeof usdPrimPath === 'string') return `usd:${usdPrimPath}`;
      if (typeof rhinoObjectId === 'string') return `rhino:${rhinoObjectId}`;
      const gltf = gltfObjects.get(object);
      if (gltf) return `gltf:${gltf.node}:${gltf.primitive ?? ''}`;
    }
    function matchingPart(part: PartReference, previousCount: number) {
      if (part.stableId && !part.stableId.startsWith('gltf:')) {
        const matches = meshes.filter((object) => stablePartId(object) === part.stableId);
        return matches.length === 1 ? matches[0] : undefined;
      }
      const names = meshes.filter((object) => partName(object) === part.name);
      const named = names.length === 1 ? names[0] : undefined;
      if (!part.stableId) return named;
      const matches = meshes.filter((object) => stablePartId(object) === part.stableId);
      const exact = matches.length === 1 ? matches[0] : undefined;
      // A glTF rewrite can shift node indices. Prefer the unique name if the index now differs.
      if (exact && partName(exact) === part.name) return exact;
      return named ?? (previousCount === meshes.length ? exact : undefined);
    }
    function setIsolatedPart(object?: Drawable) {
      if (isolatedObject === object) return;
      isolatedObject = object;
      setIsolated(Boolean(object));
      for (const [mesh, layers] of authoredLayers) {
        // Layer masks let an isolated child render without its drawable parent.
        mesh.layers.mask = !object || mesh === object ? layers : 0;
      }
    }
    function readModelView(): ModelViewState {
      return {
        position: camera.position.clone(),
        orbitTarget: orbit.target.clone(),
        near: camera.near,
        far: camera.far,
        axes: axesPlacement,
        isolatedPart: isolatedObject && {
          name: partName(isolatedObject),
          stableId: stablePartId(isolatedObject),
        },
        partCount: meshes.length,
        parts: Array.from(selected.values(), ({ target, part }) => ({
          target,
          name: part.objectName,
          stableId: stablePartId(target.object),
          localPoint: target.object.worldToLocal(new T.Vector3(...resolvePart(part).coordinates)),
        })),
      };
    }
    function restoreModelView(previous: ModelViewState) {
      camera.position.copy(previous.position);
      orbit.target.copy(previous.orbitTarget);
      camera.near = previous.near;
      camera.far = Math.max(camera.far, previous.far);
      camera.updateProjectionMatrix();
      axesPlacement = previous.axes;
      orbit.update();

      for (const part of previous.parts) {
        const object = matchingPart(part, previous.partCount);
        if (!object || !isVisible(object)) continue;

        const originalFace = part.target.face;
        let face: FacePatch | undefined;
        if (originalFace && object instanceof T.Mesh && part.target.object instanceof T.Mesh) {
          const candidate = findFace(object, originalFace.index, originalFace.kind);
          if (
            candidate?.kind === originalFace.kind &&
            sameFace(part.target.object, originalFace, object, candidate)
          )
            face = candidate;
        }
        const id = selectionKey({ objectId: object.userData.viewerId, face });
        if (!selected.has(id))
          addSelection(id, { object, face }, object.localToWorld(part.localPoint));
      }
      const isolated =
        previous.isolatedPart && matchingPart(previous.isolatedPart, previous.partCount);
      if (isolated && isAuthoredVisible(isolated)) {
        setIsolatedPart(isolated);
        if (!selected.size) drawHighlights();
      }
    }
    function showModel() {
      currentView.current = readModelView;
      const publish = () => {
        if (selected.size) publishSelection();
        else publishContext();
      };
      publishModel.current = publish;
      publish();
      setLoading(false);
      callbacks.current.onReady?.();
    }
    function targetById(id: string): Target | undefined {
      const local = selected.get(id)?.target;
      if (local) return local;
      const shared = contextHighlights.get(id)?.target;
      if (shared) return shared;
      const [objectId, kind, index] = id.split('/');
      const object = meshes[Number(objectId.slice(7))];
      if (!object || object.userData.viewerId !== objectId) return;
      if (!kind) return { object };
      if (
        !(object instanceof T.Mesh) ||
        (kind !== 'surface' && kind !== 'planar' && kind !== 'triangle')
      )
        return;
      const face = findFace(object, Number(index), kind);
      if (face?.kind === kind && face.index === Number(index)) return { object, face };
    }
    function resolvePart(part: SelectedPart): SelectedPart {
      if (!part.localCoordinates) return part;
      const object = meshes[Number(part.objectId.slice(7))];
      if (!object || object.userData.viewerId !== part.objectId) return part;
      const coordinates = object.localToWorld(new T.Vector3(...part.localCoordinates)).toArray();
      if (!part.face?.localNormal) return { ...part, coordinates };
      const normal = new T.Vector3(...part.face.localNormal)
        .applyNormalMatrix(new T.Matrix3().getNormalMatrix(object.matrixWorld))
        .toArray();
      return { ...part, coordinates, face: { ...part.face, normal } };
    }
    resolveModelPart.current = resolvePart;
    measureFaces.current = async (ids, signal) => {
      const resolve = (id: string) => {
        const target = targetById(id);
        if (!target?.face || !(target.object instanceof T.Mesh) || !isVisible(target.object))
          throw new Error('A selected face is unavailable. Select both faces again.');
        return {
          label: { id, objectName: partName(target.object) },
          vertices: worldFaceVertices(target.object, target.face),
        };
      };
      const first = resolve(ids[0]);
      const second = resolve(ids[1]);
      const gap = await measureInWorker(
        first.vertices,
        second.vertices,
        signal ? AbortSignal.any([signal, abort.signal]) : abort.signal,
      );
      return {
        ...gap,
        method: 'minimum_surface_distance',
        faces: [first.label, second.label],
        unit: measurementUnit(artifact.format.id),
      };
    };
    pointAtPart.current = (id) => {
      const target = id ? targetById(id) : undefined;
      if (id && (!target || !isVisible(target.object)))
        throw new Error('That part or face is unavailable.');
      pointed?.highlight.dispose();
      pointed = id && target ? { id, highlight: highlightTarget(target, true) } : undefined;
      drawHighlights();
      publishContext();
      const message = target
        ? `Highlighted ${partName(target.object)}${target.face ? ' face' : ''}.`
        : 'Highlight cleared.';
      if (announcement.current) announcement.current.textContent = message;
      return message;
    };
    function highlightTarget({ object, face }: Target, shared: boolean): Highlight {
      const group = new T.Group();
      const patch = face && object instanceof T.Mesh ? faceOverlay(object, face) : undefined;
      const line =
        !patch || patch.lines.length
          ? new LineSegments2(
              patch ? new LineSegmentsGeometry().setPositions(patch.lines) : outline,
              selectionOutline,
            )
          : undefined;
      if (line) {
        line.renderOrder = 2;
        group.add(line);
      }
      const fill =
        patch && (shared || !patch.lines.length)
          ? new T.Mesh(
              new T.BufferGeometry().setAttribute(
                'position',
                new T.Float32BufferAttribute(patch.positions, 3),
              ),
              contextFill,
            )
          : shared && object instanceof T.Mesh
            ? object.clone(false)
            : undefined;
      if (fill) {
        fill.material = contextFill;
        fill.renderOrder = 1;
        fill.matrixAutoUpdate = false;
        group.add(fill);
      }
      group.matrixAutoUpdate = !patch;
      let bounds: T.Matrix4 | undefined;
      if (!patch && line) {
        bounds = localBoxes.get(object) ?? partBounds(object);
        localBoxes.set(object, bounds);
      }
      if (line && bounds) line.matrixAutoUpdate = false;
      const update = () => {
        object.updateWorldMatrix(true, false);
        if (patch) {
          group.matrix.copy(object.matrixWorld);
          group.matrixWorldNeedsUpdate = true;
        } else {
          if (line && bounds) {
            line.matrix.multiplyMatrices(object.matrixWorld, bounds);
            line.matrixWorldNeedsUpdate = true;
          }
          if (fill) {
            fill.matrix.copy(object.matrixWorld);
            fill.matrixWorldNeedsUpdate = true;
          }
        }
      };
      update();
      scene.add(group);
      return {
        target: { object, face },
        group,
        update,
        dispose() {
          scene.remove(group);
          if (patch) {
            line?.geometry.dispose();
            fill?.geometry.dispose();
          }
        },
      };
    }
    function choose(id: string, target: Target, point: T.Vector3, additive: boolean) {
      const { object, face } = target;
      const existing = selected.get(id);
      if (!additive && existing) {
        if (face && ['stl', 'obj'].includes(artifact.format.id)) {
          existing.part = {
            ...existing.part,
            coordinates: point.toArray(),
            localCoordinates: object.worldToLocal(point.clone()).toArray(),
          };
          publishSelection();
        }
        return;
      }
      if (!additive) clearSelection();
      if (existing) removePart(id, existing.highlight);
      else if (selected.size < maxModelParts) addSelection(id, target, point);
      publishSelection();
    }
    function addSelection(id: string, target: Target, point: T.Vector3) {
      const { object, face } = target;
      const localNormal =
        face && object instanceof T.Mesh ? faceNormal(object, face).toArray() : undefined;
      selected.set(id, {
        target,
        highlight: highlightTarget(target, false),
        part: {
          objectId: object.userData.viewerId,
          objectName: partName(object),
          coordinates: point.toArray(),
          localCoordinates: face || pose ? object.worldToLocal(point.clone()).toArray() : undefined,
          face: face &&
            localNormal && {
              kind: face.kind,
              index: face.index,
              triangleCount: face.triangles.length,
              normal: localNormal,
              localNormal,
            },
        },
      });
    }
    const down = new T.Vector2();
    const canvas = renderer.domElement;
    const clearPointerFocus = () => canvas.removeAttribute('data-pointer-focus');
    let activePointer: number | undefined;
    let dragged = false;
    let gesture: { joint: JointHandle; move: (position: T.Vector2) => number } | undefined;
    let activeJointId: string | undefined;
    let hoverFrame = 0;
    let lastTap: { id: string; type: string; time: number; position: T.Vector2 } | undefined;
    let lastFace: { object: T.Mesh; face: FacePatch } | undefined;
    const dragThreshold = (e: PointerEvent) => (e.pointerType === 'touch' ? 10 : 4);
    function pointerNdc(x: number, y: number, rect: DOMRect) {
      return new T.Vector2(
        ((x - rect.left) / rect.width) * 2 - 1,
        (-(y - rect.top) / rect.height) * 2 + 1,
      );
    }
    function pick(position: T.Vector2, rect: DOMRect, faces = false) {
      const ray = new T.Raycaster();
      ray.params.Points.threshold = radius * 0.02;
      ray.params.Line.threshold = Math.max(
        radius * 0.001,
        (6 *
          camera.position.distanceTo(orbit.target) *
          Math.tan(T.MathUtils.degToRad(camera.fov / 2))) /
          rect.height,
      );
      ray.setFromCamera(pointerNdc(position.x, position.y, rect), camera);
      return ray
        .intersectObjects<Drawable>(faces ? surfaces : meshes, false)
        .find(({ object }) => isVisible(object));
    }
    const wheelRay = new T.Raycaster();
    function scrollCamera(event: WheelEvent) {
      if (!orbit.enabled || !orbit.enableZoom || activePointer !== undefined) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const rect = canvas.getBoundingClientRect();
      const pixelsPerUnit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      let travel = -event.deltaY * pixelsPerUnit * radius * 0.00104;
      if (!travel || !rect.width || !rect.height) return;
      wheelRay.setFromCamera(pointerNdc(event.clientX, event.clientY, rect), camera);
      // Probe only the short distance ahead in the actual direction of travel.
      wheelRay.far = radius * 0.12;
      if (travel < 0) wheelRay.ray.direction.negate();
      const hit = wheelRay
        .intersectObjects(surfaces, false)
        .find(({ object }) => isVisible(object));
      if (travel < 0) wheelRay.ray.direction.negate();
      if (hit) travel *= surfaceScrollScale(hit.distance, wheelRay.far);
      const wasInside = surfaces.length > 0 && box.containsPoint(camera.position);
      scrollModelCamera(camera, orbit.target, wheelRay.ray.direction, travel);
      if (wasInside && !box.containsPoint(camera.position)) {
        // Restore an exterior orbit distance without changing the viewing direction.
        camera.getWorldDirection(orbit.target);
        orbit.target.multiplyScalar(camera.position.distanceTo(center)).add(camera.position);
      }
      if (!orbit.update()) render();
    }
    const pointerDown = (e: PointerEvent) => {
      canvas.setAttribute('data-pointer-focus', '');
      if (!e.isPrimary && e.pointerType === 'touch') {
        lookOrigin = undefined;
        dragged = true;
      }
      if (!e.isPrimary || e.button !== 0 || activePointer !== undefined) return;
      cancelAnimationFrame(hoverFrame);
      activePointer = e.pointerId;
      dragged = false;
      down.set(e.clientX, e.clientY);
      if (
        !e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        surfaces.length &&
        box.containsPoint(camera.position)
      ) {
        lookOrigin = camera.position.clone();
      }
      if (!pose || e.altKey || e.shiftKey || e.ctrlKey || e.metaKey) return;
      const rect = canvas.getBoundingClientRect();
      const hit = pick(down, rect);
      const joint = hit && pose.jointAt(hit.object);
      if (!joint) return;
      lookOrigin = undefined;
      orbit.enabled = false;
      canvas.setPointerCapture(e.pointerId);
      activeJointId = joint.id;
      gesture = {
        joint,
        move: dragJoint(joint, hit.point, down, rect, camera, radius),
      };
    };
    const pointerMove = (e: PointerEvent) => {
      if (e.pointerId === activePointer) {
        const position = new T.Vector2(e.clientX, e.clientY);
        if (!dragged && down.distanceTo(position) <= dragThreshold(e)) return;
        dragged = true;
        if (!gesture) return;
        lastTap = undefined;
        canvas.style.cursor = 'grabbing';
        applyPose(gesture.joint.id, gesture.move(position));
      } else if (pose && !e.buttons && e.pointerType !== 'touch') {
        cancelAnimationFrame(hoverFrame);
        hoverFrame = requestAnimationFrame(() => {
          const hit =
            !e.altKey && pick(new T.Vector2(e.clientX, e.clientY), canvas.getBoundingClientRect());
          canvas.style.cursor = hit && pose?.jointAt(hit.object) ? 'grab' : '';
        });
      }
    };
    const pointerLeave = () => {
      cancelAnimationFrame(hoverFrame);
      if (!gesture) canvas.style.cursor = '';
    };
    function finishPointer() {
      const id = activePointer;
      activePointer = undefined;
      lookOrigin = undefined;
      if (!gesture) return;
      gesture = undefined;
      orbit.enabled = true;
      canvas.style.cursor = '';
      if (id !== undefined && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    }
    const pointerCancel = (e: PointerEvent) => {
      if (e.pointerId !== activePointer) return;
      finishPointer();
      lastTap = undefined;
    };
    const pointerUp = (e: PointerEvent) => {
      if (e.pointerId !== activePointer || e.button !== 0) return;
      finishPointer();
      const previous = lastTap;
      lastTap = undefined;
      const position = new T.Vector2(e.clientX, e.clientY);
      const touch = e.pointerType === 'touch';
      if (dragged || down.distanceTo(position) > dragThreshold(e)) return;
      const pickFace = e.altKey && surfaces.length > 0;
      const hit = pick(position, canvas.getBoundingClientRect(), pickFace);
      if (!hit) {
        if (e.shiftKey) return;
        if (pointed) pointAtPart.current?.();
        if (selected.size) {
          clearSelection();
          publishSelection();
        }
        return;
      }
      const object = hit.object;
      let face: FacePatch | undefined;
      if (pickFace) {
        if (!(object instanceof T.Mesh) || hit.faceIndex == null) return;
        face =
          lastFace?.object === object && lastFace.face.triangles.includes(hit.faceIndex)
            ? lastFace.face
            : findFace(object, hit.faceIndex);
        if (!face) return;
        lastFace = { object, face };
      }
      const id = selectionKey({ objectId: object.userData.viewerId, face });
      if (pointed && pointed.id !== id) pointAtPart.current?.();
      choose(id, { object, face }, hit.point, e.shiftKey);
      if (!e.shiftKey && callbacks.current.onShareSelection) {
        if (
          previous?.id === id &&
          previous.type === e.pointerType &&
          e.timeStamp - previous.time <= 400 &&
          previous.position.distanceTo(position) <= (touch ? 24 : 8)
        ) {
          callbacks.current.onShareSelection(id);
        } else {
          lastTap = { id, type: e.pointerType, time: e.timeStamp, position };
        }
      }
    };
    canvas.addEventListener('wheel', scrollCamera, { capture: true, passive: false });
    canvas.addEventListener('pointerdown', pointerDown, true);
    canvas.addEventListener('blur', clearPointerFocus);
    canvas.addEventListener('pointermove', pointerMove);
    canvas.addEventListener('pointerleave', pointerLeave);
    canvas.addEventListener('pointercancel', pointerCancel);
    canvas.addEventListener('lostpointercapture', pointerCancel);
    canvas.addEventListener('pointerup', pointerUp);
    function publishContext() {
      const format = artifact.format.id;
      const mesh = meshes.length === 1 && ['stl', 'obj'].includes(format) && meshes[0];
      let meshBounds;
      if (mesh instanceof T.Mesh) {
        const geometry = mesh.geometry;
        if (!geometry.boundingBox) geometry.computeBoundingBox();
        const bounds = geometry.boundingBox;
        if (bounds && !bounds.isEmpty()) {
          const min = bounds.min.toArray();
          const max = bounds.max.toArray();
          if (min.every(Number.isFinite) && max.every(Number.isFinite)) meshBounds = { min, max };
        }
      }
      const visible = new Set(
        [...followed].flatMap((id) => {
          const target = targetById(id);
          return target ? [target.object] : [];
        }),
      );
      if (isolatedObject) visible.add(isolatedObject);
      for (const {
        target: { object },
      } of selected.values()) {
        if (visible.size === maxModelParts) break;
        visible.add(object);
      }
      for (const object of meshes) {
        if (visible.size === maxModelParts) break;
        visible.add(object);
      }
      callbacks.current.onContext?.({
        kind: 'model',
        axes: axesPlacement,
        ...(pointed &&
          isVisible(pointed.highlight.target.object) && { highlightedPart: pointed.id }),
        ...(isolatedObject && { isolatedPart: isolatedObject.userData.viewerId }),
        joints: pose?.read(),
        ...(rotateModel.current && { canRotate: true }),
        ...(meshBounds &&
          (format === 'stl' ? { stlBounds: meshBounds } : { objBounds: meshBounds })),
        objects: [...visible].map((object) => {
          const id: string = object.userData.viewerId;
          const part = paintable.get(id);
          const gltfObject = gltfObjects.get(object);
          const authoredVisible = isAuthoredVisible(object);
          const editableSurfaces = editStep ? Reflect.get(object.userData, cadSurfaces)?.length : 0;
          return {
            id,
            name: partName(object),
            ...gltfObject,
            ...((gltfObject || !authoredVisible) && { visible: authoredVisible }),
            ...(editableSurfaces && { editableSurfaces }),
            ...(object.userData.usdPrimPath && { usdPrimPath: object.userData.usdPrimPath }),
            ...(object.userData.rhinoObjectId && { rhinoObjectId: object.userData.rhinoObjectId }),
            ...(part && {
              color: colors.get(id) ?? '#' + part.material.color.getHexString(),
              textured: !!part.material.map && !colors.has(id),
            }),
          };
        }),
      });
    }
    function recordPart(object: Drawable, parser: GLTFParser) {
      const mapping = parser.associations.get(object) as
        { meshes?: number; primitives?: number } | undefined;
      let node: number | undefined;
      for (let parent: T.Object3D | null = object; parent; parent = parent.parent) {
        const candidate = parser.associations.get(parent)?.nodes;
        if (candidate === undefined) continue;
        if (mapping?.meshes === undefined || parser.json.nodes[candidate]?.mesh === mapping.meshes)
          node = candidate;
        break;
      }
      if (node === undefined) return;
      const primitive = mapping?.primitives;
      gltfObjects.set(object, { node, primitive });
      if (!(object instanceof T.Mesh) || primitive === undefined || !source) return;
      const material = object.material;
      if (!(material instanceof T.MeshStandardMaterial || material instanceof T.MeshBasicMaterial))
        return;
      // Textured transparency and vertex alpha require preserving the original color source.
      if (
        (material.map && (material.transparent || material.alphaTest > 0)) ||
        (material.vertexColors && object.geometry.getAttribute('color')?.itemSize === 4)
      )
        return;
      paintable.set(object.userData.viewerId, { node, primitive, mesh: object, material });
    }
    const addRoot = (object: T.Object3D, parser?: GLTFParser, authoredJoints?: Joint[]) => {
      if (abort.signal.aborted) {
        dispose(object);
        return;
      }
      let vertices = 0;
      object.traverse((child) => {
        const node = parser?.associations.get(child)?.nodes;
        if (
          node !== undefined &&
          parser?.json.nodes[node]?.extensions?.KHR_node_visibility?.visible === false
        )
          child.visible = false;
        if (
          child instanceof T.Mesh ||
          child instanceof T.Points ||
          child instanceof T.LineSegments
        ) {
          vertices += child.geometry.getAttribute('position')?.count ?? 0;
          child.userData.viewerId = `object-${meshes.length}`;
          meshes.push(child);
          authoredLayers.set(child, child.layers.mask);
          if (child instanceof T.Mesh) {
            surfaces.push(child);
            for (const m of Array.isArray(child.material) ? child.material : [child.material])
              m.side = T.DoubleSide;
          }
          if (parser) recordPart(child, parser);
        }
      });
      if (!meshes.length || meshes.length > 2000 || vertices > 6_000_000) {
        dispose(object);
        throw new Error('Model is empty or exceeds the 2,000 part or 6 million vertex limit.');
      }
      if (authoredJoints?.length) {
        poseRoot = object;
        pose = buildPose(object, authoredJoints);
        changePose.current = (id, value) => {
          if (gesture) finishPointer();
          applyPose(id, value);
          return `Moved ${pose!.read().find((joint) => joint.id === id)!.name} · preview`;
        };
      }
      box.setFromObject(object);
      if (box.isEmpty() || !Number.isFinite(box.min.length() + box.max.length())) {
        dispose(object);
        throw new Error('Model contains invalid coordinates.');
      }
      box.getCenter(center);
      const size = box.getSize(new T.Vector3());
      radius = Math.max(size.length() / 2, 0.001);
      for (const object of meshes)
        if (object instanceof T.Points)
          for (const material of Array.isArray(object.material)
            ? object.material
            : [object.material])
            if (material instanceof T.PointsMaterial) {
              material.size = 3;
              material.sizeAttenuation = false;
              material.toneMapped = false;
              material.vertexColors = false;
              material.color.copy(selectionOutline.color);
              material.needsUpdate = true;
            }
      scene.add(object);
      const editSignal = (signal?: AbortSignal) =>
        signal ? AbortSignal.any([abort.signal, signal]) : abort.signal;
      if (editStep)
        paintFace.current = async (id, faceIndex, color, requestedSignal) => {
          const signal = editSignal(requestedSignal);
          const target = targetById(`${id}/surface/${faceIndex}`);
          if (!target?.face) throw new Error('The selected STEP face is unavailable.');
          const bytes = await editStepFile(
            artifact,
            {
              mesh: Number(id.slice(7)),
              face: faceIndex,
              color,
            },
            signal,
          );
          await saveHostFile(artifact, bytes, signal);
          return `Saved face ${faceIndex + 1} color.`;
        };
      const format = artifact.format.id;
      if (isRotatableMesh(format) && artifact.size <= 8 * 1024 * 1024 && canPrepareEdit)
        rotateModel.current = async (axis, requestedSignal) => {
          const signal = editSignal(requestedSignal);
          const bytes = await readBytes(artifact, undefined, false, signal);
          await saveHostFile(artifact, rotateMeshSource(bytes, format, axis), signal);
          return `Saved 90° rotation around ${axis.toUpperCase()}.`;
        };
      const description = ['Press 0 for perspective, 1 through 6 for axis views, or Home to fit.'];
      let shortcuts = '0 1 2 3 4 5 6 Home';
      if (surfaces.length) description.push('Hold Option or Alt to pick a face.');
      if (pose?.read().some(({ min, max }) => min < max)) {
        description.push(
          'Drag a movable link. Page Up and Page Down choose a joint, arrows move it, and R resets the pose.',
        );
        shortcuts += ' PageUp PageDown ArrowUp ArrowDown ArrowLeft ArrowRight R';
      }
      canvas.setAttribute('aria-keyshortcuts', shortcuts);
      canvas.setAttribute('aria-description', description.join(' '));
      setAxes.current = (placement) => {
        axesPlacement = placement;
        render();
        publishContext();
        if (placement === 'off') return 'Hidden model axes.';
        return placement === 'corner'
          ? 'Showing model axes in the top-right corner.'
          : 'Showing model axes at the origin.';
      };
      changeModelView.current = (action) => {
        if (activePointer !== undefined)
          throw new Error('Finish the drag before changing the view.');
        switch (action.kind) {
          case 'fit_model':
            fit();
            return 'Fit the whole model.';
          case 'zoom_model': {
            const factor = action.factor ?? 1.25;
            const distance = camera.position.distanceTo(orbit.target);
            const next = action.direction === 'in' ? distance / factor : distance * factor;
            const limit = action.direction === 'in' ? camera.near * 2 : camera.far * 0.5;
            const clamped =
              action.direction === 'in' ? Math.max(next, limit) : Math.min(next, limit);
            if (action.direction === 'in' ? clamped >= distance : clamped <= distance)
              return `Reached the zoom-${action.direction} limit.`;
            placeCamera(orbit.target, clamped);
            return `Zoomed ${action.direction}.`;
          }
          case 'focus_model_part': {
            const object = targetById(action.objectId)?.object;
            if (!object || !isVisible(object))
              throw new Error('That part is unavailable in this preview.');
            object.updateWorldMatrix(true, false);
            const bounded =
              object instanceof T.SkinnedMesh || object instanceof T.InstancedMesh
                ? object
                : object.geometry;
            if (!bounded.boundingBox || object instanceof T.SkinnedMesh)
              bounded.computeBoundingBox();
            const bounds = new T.Box3().copy(bounded.boundingBox!).applyMatrix4(object.matrixWorld);
            if (bounds.isEmpty() || !Number.isFinite(bounds.min.length() + bounds.max.length()))
              throw new Error('That part has no usable bounds.');
            const sphere = bounds.getBoundingSphere(new T.Sphere());
            fit(sphere.center, Math.max(sphere.radius, 0.001));
            return `Focused on ${partName(object)}.`;
          }
          case 'set_model_view':
            setViewAngle(action.view);
            return `Showing ${action.view} view.`;
          case 'orbit_model': {
            const offset = camera.position.clone().sub(orbit.target);
            const spherical = new T.Spherical().setFromVector3(offset);
            spherical.theta += T.MathUtils.degToRad(action.azimuth ?? 0);
            spherical.phi -= T.MathUtils.degToRad(action.elevation ?? 0);
            camera.position.setFromSpherical(spherical.makeSafe()).add(orbit.target);
            if (!orbit.update()) render();
            return 'Orbited the model.';
          }
          case 'pan_model': {
            const viewHeight =
              2 *
              camera.position.distanceTo(orbit.target) *
              Math.tan(T.MathUtils.degToRad(camera.fov / 2));
            const offset = new T.Vector3(
              action.x * viewHeight * camera.aspect,
              action.y * viewHeight,
              0,
            ).applyQuaternion(camera.quaternion);
            camera.position.add(offset);
            orbit.target.add(offset);
            if (!orbit.update()) render();
            return 'Panned the view.';
          }
          case 'isolate_model_part': {
            const object = targetById(action.objectId)?.object;
            if (!object || !isAuthoredVisible(object))
              throw new Error('That part is unavailable in this preview.');
            setIsolatedPart(object);
            drawHighlights();
            publishContext();
            return `Isolated ${partName(object)}.`;
          }
          case 'show_model_parts':
            setIsolatedPart();
            drawHighlights();
            publishContext();
            return 'Showing all parts.';
        }
      };
      fit();
      const previous = currentView.current?.();
      if (previous) restoreModelView(previous);
      captureModel.current = (objectIds = [...selected.keys()]) => {
        const original = renderer.domElement;
        if (renderer.getContext().isContextLost()) return;
        const highlights = objectIds
          .filter((id) => id !== pointed?.id)
          .flatMap((id) => {
            const target = targetById(id);
            return target && isVisible(target.object) ? [highlightTarget(target, true)] : [];
          });
        for (const { highlight } of selected.values()) highlight.group.visible = false;
        for (const highlight of contextHighlights.values()) highlight.group.visible = false;
        try {
          render();
          const canvas = document.createElement('canvas');
          const scale = Math.min(1, 480 / Math.max(original.width, original.height));
          canvas.width = Math.max(1, Math.round(original.width * scale));
          canvas.height = Math.max(1, Math.round(original.height * scale));
          const context = canvas.getContext('2d');
          if (!context) return;
          context.fillStyle = getComputedStyle(document.documentElement).backgroundColor;
          context.fillRect(0, 0, canvas.width, canvas.height);
          context.drawImage(original, 0, 0, canvas.width, canvas.height);
          const overlay = axes.canvas();
          if (overlay) context.drawImage(overlay, 0, 0, canvas.width, canvas.height);
          const image = canvas.toDataURL('image/jpeg', 0.78);
          if (image.length < 200 * 1024) return image;
        } finally {
          for (const highlight of highlights) highlight.dispose();
          for (const highlight of contextHighlights.values()) highlight.group.visible = true;
          drawHighlights();
        }
      };
      if (source) {
        const model = source;
        const encodeEdits = (changes: Map<string, string>) => {
          const edits: GlbPaint[] = [];
          for (const [id, color] of changes) {
            const { node, primitive } = paintable.get(id)!;
            edits.push({ node, primitive, color });
          }
          return (artifact.format.id === 'gltf' ? repaintGltf : repaintGlb)(model, edits);
        };
        const save = async () => {
          await downloadArtifact(
            artifact.name.replace(/\.glb$/i, '') + '-edited.glb',
            'model/gltf-binary',
            encodeEdits(colors),
          );
        };
        paint.current = async (id, color, persist, requestedSignal) => {
          const part = paintable.get(id);
          if (!part) throw new Error('This part does not support recoloring.');
          const next = color.toLowerCase();
          if (persist) {
            await saveHostFile(
              artifact,
              encodeEdits(new Map([[id, next]])),
              editSignal(requestedSignal),
            );
            return `Saved ${partName(part.mesh)} color.`;
          }
          if (colors.get(id) === next) return 'Part already has that color.';
          const { mesh, material } = part;
          if (mesh.material !== material) (mesh.material as T.Material).dispose();
          const replacement = material.clone();
          replacement.color.set(next);
          replacement.map = null;
          replacement.vertexColors = false;
          mesh.material = replacement;
          const firstEdit = colors.size === 0;
          colors.set(id, next);
          if (firstEdit && artifact.format.id === 'glb' && canDownloadArtifact())
            callbacks.current.onSaveCopy?.(save);
          publishContext();
          render();
          return `Changed ${partName(mesh)} to ${next} · preview`;
        };
      }
      showModel();
    };
    function applyPose(id?: string, value?: number) {
      if (!pose) return;
      pose.change(id, value);
      box.setFromObject(poseRoot);
      box.getCenter(center);
      radius = Math.max(box.getSize(new T.Vector3()).length() / 2, 0.001);
      drawHighlights();
      publishContext();
    }
    const fail = (e: unknown) => {
      if (!abort.signal.aborted) {
        setError(e instanceof Error ? e.message : 'Cannot parse model.');
        setLoading(false);
      }
    };
    loadModelPreview(artifact, readAsset, abort.signal)
      .then((model) => {
        if ('empty' in model) {
          if (!abort.signal.aborted) {
            setEmptyScene(true);
            const previous = currentView.current?.();
            if (previous) restoreModelView(previous);
            showModel();
          }
          return;
        }
        if (abort.signal.aborted) {
          model.release?.();
          disposeModel(model.object);
          return;
        }
        releaseModel = model.release;
        if (artifact.format.id === 'glb' || canPrepareEdit) source = model.source;
        addRoot(model.object, model.parser, model.joints);
      })
      .catch(fail);
    const key = (e: KeyboardEvent) => {
      if (!e.altKey && !e.metaKey && !e.ctrlKey && e.key !== 'Shift') clearPointerFocus();
      const preset = /^[0-6]$/.test(e.key) ? modelViewPresets[Number(e.key)] : undefined;
      if (!gesture && meshes.length && !e.altKey && !e.metaKey && !e.ctrlKey && preset) {
        e.preventDefault();
        setViewAngle(preset);
        return;
      }
      if (e.key === 'Home') {
        if (gesture) return;
        e.preventDefault();
        fit();
        return;
      }
      if (e.key === 'Escape') {
        if (gesture) {
          applyPose(gesture.joint.id, gesture.joint.value);
          finishPointer();
        } else if (selected.size) {
          lastTap = undefined;
          clearSelection();
          publishSelection();
        }
        return;
      }
      if (!pose || gesture || e.metaKey || e.ctrlKey || e.altKey) return;
      const joints = pose.read().filter(({ min, max }) => min < max);
      if (!joints.length) return;
      const index = joints.findIndex(({ id }) => id === activeJointId);
      let message: string;
      if (e.key === 'PageDown' || e.key === 'PageUp') {
        const offset = e.key === 'PageDown' ? 1 : -1;
        const joint =
          joints[
            (Math.max(index, e.key === 'PageUp' ? 0 : -1) + offset + joints.length) % joints.length
          ];
        activeJointId = joint.id;
        message = joint.name;
      } else if (e.key.toLowerCase() === 'r') {
        applyPose();
        message = 'Pose reset';
      } else if (e.key.startsWith('Arrow')) {
        const joint = joints[Math.max(0, index)];
        activeJointId = joint.id;
        const direction = e.key === 'ArrowUp' || e.key === 'ArrowRight' ? 1 : -1;
        const step = joint.unit === 'rad' ? T.MathUtils.degToRad(5) : (joint.max - joint.min) / 100;
        const value = T.MathUtils.clamp(joint.value + direction * step, joint.min, joint.max);
        applyPose(joint.id, value);
        const display =
          joint.unit === 'rad'
            ? `${Number(T.MathUtils.radToDeg(value).toFixed(1))}°`
            : `${Number(value.toFixed(3))} m`;
        message = `${joint.name}, ${display}`;
      } else return;
      e.preventDefault();
      if (announcement.current) announcement.current.textContent = message;
    };
    host.addEventListener('keydown', key);
    resize();
    return () => {
      cancelAnimationFrame(hoverFrame);
      finishPointer();
      abort.abort();
      releaseModel?.();
      observer.disconnect();
      themeObserver.disconnect();
      colorScheme.removeEventListener('change', applyAccent);
      orbit.dispose();
      paint.current = undefined;
      paintFace.current = undefined;
      rotateModel.current = undefined;
      changePose.current = undefined;
      updateChatHighlight.current = undefined;
      if (colors.size) callbacks.current.onSaveCopy?.();
      if (currentView.current === readModelView) currentView.current = undefined;
      captureModel.current = null;
      resolveModelPart.current = null;
      clearModelSelection.current = undefined;
      publishModel.current = undefined;
      callbacks.current.onContext?.(null);
      for (const id of colors.keys()) {
        const { mesh, material } = paintable.get(id)!;
        (mesh.material as T.Material).dispose();
        mesh.material = material;
      }
      clearSelection();
      for (const highlight of contextHighlights.values()) highlight.dispose();
      pointed?.highlight.dispose();
      pointAtPart.current = undefined;
      setAxes.current = undefined;
      changeModelView.current = undefined;
      axes.clear();
      measureFaces.current = undefined;
      contextFill.dispose();
      outline.dispose();
      selectionOutline.dispose();
      canvas.removeEventListener('wheel', scrollCamera, true);
      canvas.removeEventListener('pointerdown', pointerDown, true);
      canvas.removeEventListener('blur', clearPointerFocus);
      canvas.removeEventListener('pointermove', pointerMove);
      canvas.removeEventListener('pointerleave', pointerLeave);
      canvas.removeEventListener('pointercancel', pointerCancel);
      canvas.removeEventListener('lostpointercapture', pointerCancel);
      canvas.removeEventListener('pointerup', pointerUp);
      host.removeEventListener('keydown', key);
      dispose(scene);
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
  }, [artifact, currentView, readAsset]);
  useEffect(() => {
    updateChatHighlight.current?.(chatPartIds);
  }, [artifact, chatPartIds]);
  useEffect(() => {
    if (!command || loading || handledCommand.current === command.id) return;
    const { id, action } = command;
    handledCommand.current = id;
    void (async () => {
      try {
        let message;
        if (action.kind === 'measure_faces' && measureFaces.current && command.measurementFaces) {
          const result = await measureFaces.current(command.measurementFaces, command.signal);
          onCommandResult?.(
            id,
            `Shortest distance between the two selected faces: ${Number(result.distance.toPrecision(6))} ${result.unit}.`,
            false,
            undefined,
            result,
          );
          return;
        }
        if (action.kind === 'highlight_part' && pointAtPart.current)
          message = pointAtPart.current(selectionKey(action));
        else if (action.kind === 'clear_highlight' && pointAtPart.current)
          message = pointAtPart.current();
        else if (action.kind === 'set_model_axes' && setAxes.current)
          message = setAxes.current(action.placement);
        else if (action.kind === 'set_joint' && changePose.current)
          message = changePose.current(action.jointId, action.value);
        else if (action.kind === 'set_color' && paint.current)
          message = await paint.current(
            action.objectId,
            action.color,
            command.save,
            command.signal,
          );
        else if (command.save && action.kind === 'set_face_color' && paintFace.current)
          message = await paintFace.current(
            action.objectId,
            action.faceIndex,
            action.color,
            command.signal,
          );
        else if (command.save && action.kind === 'rotate_model' && rotateModel.current)
          message = await rotateModel.current(action.axis, command.signal);
        else {
          const view = modelViewAction.safeParse(action);
          if (!view.success || !changeModelView.current)
            throw new Error('This model does not support that action.');
          command.signal?.throwIfAborted();
          message = changeModelView.current(view.data);
        }
        onCommandResult?.(id, message);
      } catch (e) {
        onCommandResult?.(id, e instanceof Error ? e.message : 'Could not change the model.', true);
      }
    })();
  }, [command, loading, onCommandResult]);
  function updateView(action: ModelViewAction) {
    if (!announcement.current || !changeModelView.current) return;
    try {
      announcement.current.textContent = changeModelView.current(action);
    } catch (error) {
      announcement.current.textContent = (error as Error).message;
    }
  }
  const viewUnavailable = loading || Boolean(error) || emptyScene;
  return (
    <div className="model-view" aria-busy={loading}>
      <div className="model-view-controls" role="group" aria-label="3D view controls">
        <Select
          aria-label="View"
          value={viewPreset ?? ''}
          disabled={viewUnavailable}
          onChange={(event) =>
            updateView({
              kind: 'set_model_view',
              view: event.currentTarget.value as ModelViewPreset,
            })
          }
        >
          <option value="" disabled>
            View
          </option>
          {modelViewPresets.map((preset) => (
            <option key={preset} value={preset}>
              {preset[0].toUpperCase() + preset.slice(1)}
            </option>
          ))}
        </Select>
        <button
          type="button"
          className="icon-button"
          aria-label="Zoom out"
          title="Zoom out"
          disabled={viewUnavailable}
          onClick={() => updateView({ kind: 'zoom_model', direction: 'out' })}
        >
          <Icon name="minus" />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Zoom in"
          title="Zoom in"
          disabled={viewUnavailable}
          onClick={() => updateView({ kind: 'zoom_model', direction: 'in' })}
        >
          <Icon name="plus" />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Fit model"
          title="Fit model"
          disabled={viewUnavailable}
          onClick={() => updateView({ kind: 'fit_model' })}
        >
          <Icon name="fit" />
        </button>
        {isolated && (
          <button
            type="button"
            aria-label="Show all parts"
            onClick={() => updateView({ kind: 'show_model_parts' })}
          >
            Show all
          </button>
        )}
      </div>
      <div className="model-canvas" ref={mount} hidden={!!error || emptyScene} />
      <div className="model-announcement" ref={announcement} role="status" />
      {loading && (
        <div className="overlay" role="status">
          Loading model…
        </div>
      )}
      {emptyScene && <div className="overlay">No visible parts</div>}
      {error && (
        <div className="overlay" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

function dispose(root: T.Object3D) {
  root.traverse((object) => {
    const drawable = object as T.Mesh;
    drawable.geometry?.dispose();
    if (drawable.material)
      for (const material of Array.isArray(drawable.material)
        ? drawable.material
        : [drawable.material]) {
        for (const value of Object.values(material))
          if (value instanceof T.Texture) {
            if (value.image instanceof ImageBitmap) value.image.close();
            value.dispose();
          }
        material.dispose();
      }
  });
}
