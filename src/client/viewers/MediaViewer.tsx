import { useEffect, useRef, useState, type MouseEvent } from 'react';
import type { ViewerProps } from '../../shared/types';
import { convertedMediaUrl, mediaUrl } from '../backend';
import { Icon } from '../Icon';

export default function MediaViewer({ artifact, onShareItem, sharedItemId }: ViewerProps) {
  const [url, setUrl] = useState('');
  const [readyUrl, setReadyUrl] = useState('');
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState(1);
  const [converting, setConverting] = useState(false);
  const [converted, setConverted] = useState(false);
  const fallback = useRef<AbortController | null>(null);
  const playback = useRef<HTMLMediaElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    let release = () => {};
    mediaUrl(artifact, controller.signal)
      .then((media) => {
        release = media.release;
        if (controller.signal.aborted) release();
        else setUrl(media.url);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => {
      controller.abort();
      fallback.current?.abort();
      release();
    };
  }, [artifact]);
  useEffect(
    () => () => {
      if (converted) URL.revokeObjectURL(url);
    },
    [converted, url],
  );
  if (error)
    return (
      <div className="empty" role="alert">
        {error}
      </div>
    );
  if (!url || converting)
    return (
      <div className="empty" role="status">
        {converting ? 'Converting preview…' : 'Loading media…'}
      </div>
    );
  const failed = () => {
    const kind = artifact.format.kind;
    if (converted || (kind !== 'video' && kind !== 'audio')) {
      setError('Unable to play or display this file. Check the format or codec.');
      return;
    }
    if (fallback.current) return;
    const controller = new AbortController();
    fallback.current = controller;
    setConverting(true);
    void convertedMediaUrl(artifact, kind, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) URL.revokeObjectURL(next);
        else {
          setConverted(true);
          setUrl(next);
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) setError(error.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setConverting(false);
      });
  };
  const shareMoment = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const media = playback.current;
    if (!media || !media.readyState) return;
    const time = media.currentTime.toFixed(3);
    let capture: string | undefined;
    if (media instanceof HTMLVideoElement && media.videoWidth && media.readyState >= 2) {
      const thumbnail = document.createElement('canvas');
      const scale = Math.min(1, 480 / Math.max(media.videoWidth, media.videoHeight));
      thumbnail.width = Math.max(1, Math.round(media.videoWidth * scale));
      thumbnail.height = Math.max(1, Math.round(media.videoHeight * scale));
      thumbnail.getContext('2d')?.drawImage(media, 0, 0, thumbnail.width, thumbnail.height);
      capture = thumbnail.toDataURL('image/jpeg', 0.75);
    }
    onShareItem?.({ id: `time:${time}`, label: `${time} s` }, capture);
  };
  return (
    <div className="media-view" aria-busy={readyUrl !== url}>
      {artifact.format.kind === 'video' ? (
        <div
          className="preview-stage media-stage video-stage"
          data-shared={sharedItemId ? 'true' : undefined}
          onDoubleClick={shareMoment}
        >
          <video
            ref={(element) => {
              playback.current = element;
            }}
            aria-label={artifact.name}
            src={url}
            controls
            playsInline
            onLoadedMetadata={() => setReadyUrl(url)}
            onError={failed}
          />
        </div>
      ) : artifact.format.kind === 'audio' ? (
        <div
          className="audio-stage"
          data-shared={sharedItemId ? 'true' : undefined}
          onDoubleClick={shareMoment}
        >
          <audio
            ref={(element) => {
              playback.current = element;
            }}
            aria-label={artifact.name}
            src={url}
            controls
            onLoadedMetadata={() => setReadyUrl(url)}
            onError={failed}
          />
        </div>
      ) : (
        <>
          <div className="preview-stage media-stage image-scroll">
            <img
              alt={artifact.name}
              src={url}
              style={{ transform: `scale(${zoom})` }}
              onLoad={() => setReadyUrl(url)}
              onError={failed}
            />
          </div>
          <div className="image-controls" role="group" aria-label="Image controls">
            <button
              className="icon-button"
              aria-label="Zoom out"
              title="Zoom out"
              disabled={zoom <= 0.1}
              onClick={() => setZoom((z) => Math.max(0.1, z / 1.25))}
            >
              <Icon name="minus" />
            </button>
            <button
              className="icon-button"
              aria-label="Fit image"
              title="Fit image"
              onClick={() => setZoom(1)}
            >
              <Icon name="fit" />
            </button>
            <button
              className="icon-button"
              aria-label="Zoom in"
              title="Zoom in"
              disabled={zoom >= 8}
              onClick={() => setZoom((z) => Math.min(8, z * 1.25))}
            >
              <Icon name="plus" />
            </button>
          </div>
        </>
      )}
      {converted && <p className="preview-note">Converted preview</p>}
    </div>
  );
}
