import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ViewerProps } from '../../shared/types';
import { embeddedParserWorker, readAsset as readWorkspaceAsset, readBytes } from '../backend';
import Select from '../Select';
import { ImageViewControls, useImageView } from './ImageViewControls';
import { usePreviewCommand } from './preview-command';
import { orientImage } from './image-orientation';
import {
  labelFor,
  nrrdDataFile,
  rasterInputLimit,
  type RasterChoice,
  type RasterFrame,
  type RasterGroup,
  type RasterRequest,
  type RasterResponse,
} from './raster';
import rasterWorkerUrl from './raster.worker?worker&url';
import './raster.css';

export default function RasterViewer({
  artifact,
  readAsset,
  onShareItem,
  sharedItemId,
  onContext,
  command,
  onCommandResult,
}: ViewerProps) {
  const [groups, setGroups] = useState<RasterGroup[]>([]);
  const [choice, setChoice] = useState<RasterChoice>({ group: 0, index: 0 });
  const [rendered, setRendered] = useState<{ frame: RasterFrame; choice: RasterChoice }>();
  const [error, setError] = useState('');
  const [failed, setFailed] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const pendingFrame = useRef<{ resolve: () => void; reject: (error: Error) => void }>(undefined);
  const renderFrame = useRef<
    ((choice: RasterChoice, pending?: typeof pendingFrame.current) => void) | null
  >(null);
  const group = groups[choice.group];
  const frame =
    rendered?.choice.group === choice.group && rendered.choice.index === choice.index
      ? rendered.frame
      : undefined;
  const label = group ? labelFor(group, choice.index) : 'Image preview';
  const id = `${artifact.format.id}:${choice.group}:${choice.index}`;
  const isVolume = artifact.format.id === 'nrrd' || artifact.format.id === 'nifti';
  const isMedical = artifact.format.id === 'dicom';
  const lastFrame = rendered?.frame;
  const frameWidth =
    lastFrame?.aspect && Number.isFinite(lastFrame.aspect)
      ? Math.min(8192, Math.max(1, Math.round(lastFrame.height * lastFrame.aspect)))
      : (lastFrame?.width ?? 0);
  const frameHeight = lastFrame?.height ?? 0;
  const swapped = (lastFrame?.orientation ?? 1) >= 5;
  const imageView = useImageView(
    swapped ? frameHeight : frameWidth,
    swapped ? frameWidth : frameHeight,
    true,
  );
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let worker: Worker | undefined;
    let sequence = 0;
    let timer: number;
    const stop = () => {
      controller.abort();
      clearTimeout(timer);
      worker?.terminate();
      renderFrame.current = null;
      pendingFrame.current?.reject(new Error('Image preview stopped.'));
      pendingFrame.current = undefined;
    };
    const fail = (message: string) => {
      stop();
      setError(message);
      setFailed(true);
    };
    const waitForFrame = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => fail('Image preview exceeded 20 seconds.'), 20_000);
    };
    setGroups([]);
    setRendered(undefined);
    setError('');
    setFailed(false);
    waitForFrame();

    void (async () => {
      const data = await readBytes(artifact, rasterInputLimit, false, signal);
      const path = artifact.format.id === 'nrrd' ? nrrdDataFile(new Uint8Array(data)) : undefined;
      const detached =
        path &&
        (await (readAsset ? readAsset(path, signal) : readWorkspaceAsset(artifact, path, signal)));
      if (detached && detached.byteLength + data.byteLength > rasterInputLimit)
        throw new Error('Image and its data exceed 64 MiB.');
      const parser = await embeddedParserWorker(rasterWorkerUrl, signal);
      if (signal.aborted) {
        parser.terminate();
        return;
      }
      worker = parser;
      const post = (message: RasterRequest, buffers?: ArrayBuffer[]) =>
        parser.postMessage(message, buffers ?? []);
      const request = (next: RasterChoice, pending?: typeof pendingFrame.current) => {
        pendingFrame.current?.reject(new Error('Another image frame was selected.'));
        pendingFrame.current = pending;
        setChoice(next);
        setError('');
        waitForFrame();
        post({ choice: next, sequence: ++sequence });
      };
      renderFrame.current = request;
      parser.onmessage = ({ data }: MessageEvent<RasterResponse>) => {
        if ('sequence' in data && data.sequence !== undefined && data.sequence !== sequence) return;
        clearTimeout(timer);
        if ('groups' in data) {
          setGroups(data.groups);
          request({ group: 0, index: data.groups[0]?.defaultIndex ?? 0 });
        } else if ('frame' in data) setRendered(data);
        else if (data.sequence === undefined) fail(data.error);
        else {
          setError(data.error);
          pendingFrame.current?.reject(new Error(data.error));
          pendingFrame.current = undefined;
        }
      };
      parser.onerror = () => fail('Image decoder unavailable.');
      post(
        { format: artifact.format.id, data, detached: detached || undefined },
        detached ? [data, detached] : [data],
      );
    })().catch((error) => {
      if (!signal.aborted) fail(error instanceof Error ? error.message : 'Couldn’t open image.');
    });
    return stop;
  }, [artifact, readAsset]);

  useLayoutEffect(() => {
    const node = canvas.current;
    if (!node || !frame) return;
    const { width, height, aspect } = frame;
    const orientation = frame.orientation ?? 1;
    const scaledWidth =
      aspect && Number.isFinite(aspect)
        ? Math.min(8192, Math.max(1, Math.round(height * aspect)))
        : width;
    const scale = Math.min(1, 2048 / Math.max(scaledWidth, height));
    const displayWidth = Math.max(1, Math.round(scaledWidth * scale));
    const displayHeight = Math.max(1, Math.round(height * scale));
    const swapped = orientation >= 5;
    node.width = swapped ? displayHeight : displayWidth;
    node.height = swapped ? displayWidth : displayHeight;
    const context = node.getContext('2d');
    if (!context) return;
    const image = new ImageData(frame.data, width, height);
    if (orientation === 1 && node.width === width && node.height === height)
      context.putImageData(image, 0, 0);
    else {
      const source = new OffscreenCanvas(width, height);
      source.getContext('2d')?.putImageData(image, 0, 0);
      const scaleX = displayWidth / width;
      const scaleY = displayHeight / height;
      context.scale(swapped ? scaleY : scaleX, swapped ? scaleX : scaleY);
      orientImage(context, width, height, orientation);
      context.drawImage(source, 0, 0);
    }
    pendingFrame.current?.resolve();
    pendingFrame.current = undefined;
  }, [frame]);

  useLayoutEffect(() => {
    if (frame && group)
      onContext?.({
        kind: 'image',
        zoom: imageView.zoom,
        sizing: imageView.sizing,
        page: choice.group,
        pageCount: groups.length,
        frame: choice.index,
        frameCount: group.count,
      });
  }, [choice, frame, group, groups.length, imageView.zoom, imageView.sizing, onContext]);
  usePreviewCommand(command, onCommandResult, 'image_view', async (action, signal) => {
    const page = action.page ?? choice.group;
    const nextGroup = groups[page];
    if (!nextGroup) throw new Error('That image page is unavailable.');
    const index =
      action.frame ?? (page === choice.group ? choice.index : (nextGroup.defaultIndex ?? 0));
    if (index >= nextGroup.count) throw new Error('That image frame is unavailable.');
    if (page !== choice.group || index !== choice.index || !frame) {
      const request = renderFrame.current;
      if (!request) throw new Error('Wait for the image to load.');
      await new Promise<void>((resolve, reject) =>
        request({ group: page, index }, { resolve, reject }),
      );
    }
    signal?.throwIfAborted();
    imageView.change(action);
    return 'Updated image view.';
  });

  const share = () => {
    if (!frame || !onShareItem) return;
    let capture: string | undefined;
    const source = canvas.current;
    // DICOM pixels can contain burned-in identifiers even when no patient tags are shared.
    if (source && !isMedical) {
      const thumb = document.createElement('canvas');
      const scale = Math.min(1, 512 / Math.max(source.width, source.height));
      thumb.width = Math.max(1, Math.round(source.width * scale));
      thumb.height = Math.max(1, Math.round(source.height * scale));
      const context = thumb.getContext('2d');
      if (context) {
        context.fillStyle = '#292929';
        context.fillRect(0, 0, thumb.width, thumb.height);
        context.drawImage(source, 0, 0, thumb.width, thumb.height);
        capture = thumb.toDataURL('image/jpeg', 0.78).split(',')[1];
      }
    }
    const selection = groups.length > 1 ? `${group!.label} · ${label}` : label;
    const details = frame.canRotate
      ? JSON.stringify({ page: choice.group, preview: frame.details })
      : frame.details;
    onShareItem({ id, label: selection, details }, capture);
  };

  const useSelector = !!group?.labels && group.count > 1;
  return (
    <div className="raster-view" onDoubleClick={(event) => event.stopPropagation()}>
      {!failed && (groups.length > 1 || useSelector) && (
        <div className="raster-selectors">
          {groups.length > 1 && (
            <Select
              aria-label={isVolume ? 'Plane' : 'Page'}
              value={choice.group}
              onChange={(event) => {
                const group = Number(event.target.value);
                renderFrame.current?.({ group, index: groups[group]?.defaultIndex ?? 0 });
              }}
            >
              {groups.map((item, index) => (
                <option key={index} value={index}>
                  {item.label}
                </option>
              ))}
            </Select>
          )}
          {useSelector && (
            <Select
              aria-label={group.unit}
              value={choice.index}
              onChange={(event) =>
                renderFrame.current?.({ group: choice.group, index: Number(event.target.value) })
              }
            >
              {group.labels!.slice(0, group.count).map((label, index) => (
                <option key={index} value={index}>
                  {label}
                </option>
              ))}
            </Select>
          )}
        </div>
      )}
      <div
        className="preview-stage media-stage raster-stage image-scroll"
        ref={imageView.stage}
        data-shared={frame && sharedItemId === id ? 'true' : undefined}
      >
        {frame ? (
          <div className="image-content">
            <canvas
              ref={canvas}
              style={imageView.style}
              aria-label={`${label} preview`}
              aria-pressed={sharedItemId === id}
              role="button"
              tabIndex={0}
              title="Share with chat"
              onDoubleClick={share}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                if (!event.repeat) share();
              }}
            />
          </div>
        ) : (
          <div className="empty" role={error ? 'alert' : 'status'}>
            {error || 'Loading image…'}
          </div>
        )}
      </div>
      {!failed && group && !useSelector && group.count > 1 && (
        <div className="raster-controls">
          <input
            aria-label={group.unit}
            type="range"
            min={1}
            max={group.count}
            value={choice.index + 1}
            onChange={(event) =>
              renderFrame.current?.({ group: choice.group, index: Number(event.target.value) - 1 })
            }
          />
          <span className="preview-note">
            {choice.index + 1} / {group.count}
          </span>
        </div>
      )}
      {!failed && <ImageViewControls {...imageView} />}
    </div>
  );
}
