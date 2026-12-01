import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import type { ViewerProps } from '../../shared/types';
import { convertedMediaUrl, mediaUrl } from '../backend';
import { ImageViewControls, useImageView } from './ImageViewControls';
import { usePreviewCommand } from './preview-command';
import { lastIndexAtOrBefore } from './playback-view';

export default function MediaViewer({
  artifact,
  onShareItem,
  sharedItemId,
  onContext,
  command,
  onCommandResult,
}: ViewerProps) {
  const [url, setUrl] = useState('');
  const [readyUrl, setReadyUrl] = useState('');
  const [error, setError] = useState('');
  const [{ width, height }, setImageSize] = useState({ width: 0, height: 0 });
  const imageView = useImageView(width, height);
  const [converting, setConverting] = useState(false);
  const [converted, setConverted] = useState(false);
  const fallback = useRef<AbortController | null>(null);
  const playback = useRef<HTMLMediaElement>(null);
  const range = useRef<{ start: number; end: number }>(undefined);
  const loop = useRef(false);
  const frameTimes = useRef<{ url: string; times: number[] }>(undefined);
  const kind = artifact.format.kind;
  const isReady = !!url && readyUrl === url && !error && !converting;

  const publishPlayback = () => {
    const media = playback.current;
    if (!media || (kind !== 'audio' && kind !== 'video') || !media.readyState) return;
    onContext?.({
      kind: 'media',
      media: kind,
      time: media.currentTime,
      duration: Number.isFinite(media.duration) ? media.duration : undefined,
      playing: !media.paused && !media.ended,
      loop: loop.current || media.loop,
      volume: media.muted ? 0 : media.volume,
      range: range.current,
    });
  };
  useLayoutEffect(() => {
    if (kind === 'image' && isReady && imageView.ready)
      onContext?.({ kind: 'image', sizing: imageView.sizing, zoom: imageView.zoom });
  }, [kind, isReady, imageView.ready, imageView.sizing, imageView.zoom, onContext]);
  useEffect(() => {
    const media = playback.current;
    if (!media || !isReady) return;
    const update = (event: Event) => {
      const bounds = range.current;
      if (bounds && media.currentTime < bounds.start) media.currentTime = bounds.start;
      else if (bounds && media.currentTime >= bounds.end) {
        if (loop.current && (event.type === 'ended' || (!media.paused && !media.seeking))) {
          const ended = media.ended;
          media.currentTime = bounds.start;
          if (ended) void media.play().catch(() => {});
        } else {
          if (!media.seeking) media.pause();
          if (media.currentTime > bounds.end) media.currentTime = bounds.end;
        }
      }
      publishPlayback();
    };
    const events = [
      'timeupdate',
      'seeking',
      'play',
      'pause',
      'ended',
      'volumechange',
      'durationchange',
    ];
    for (const name of events) media.addEventListener(name, update);
    publishPlayback();
    return () => {
      for (const name of events) media.removeEventListener(name, update);
    };
  }, [isReady, url, kind, onContext]);
  usePreviewCommand(command, onCommandResult, 'image_view', (action) => {
    imageView.change(action);
    return 'Updated image view.';
  });
  usePreviewCommand(command, onCommandResult, 'playback', async (action, signal) => {
    const media = playback.current;
    if (!media || !isReady || !media.readyState) throw new Error('Wait for media to load.');
    const duration = Number.isFinite(media.duration) ? media.duration : Infinity;
    const nextRange = action.range === undefined ? range.current : action.range;
    if (
      nextRange &&
      (typeof nextRange.start !== 'number' ||
        typeof nextRange.end !== 'number' ||
        nextRange.start >= nextRange.end ||
        nextRange.end > duration)
    )
      throw new Error('Choose a playback range inside the media.');
    const start = nextRange ? Number(nextRange.start) : 0;
    const end = nextRange ? Number(nextRange.end) : duration;
    let time = action.seek;
    if (action.step) {
      if (kind !== 'video') throw new Error('Open a video to step frames.');
      const stopped = AbortSignal.any([AbortSignal.timeout(12000), ...(signal ? [signal] : [])]);
      if (frameTimes.current?.url !== url) {
        const { readVideoFrameTimes } = await import('./video-frame-times');
        frameTimes.current = { url, times: await readVideoFrameTimes(url, stopped) };
      }
      stopped.throwIfAborted();
      const times = frameTimes.current.times;
      const current = lastIndexAtOrBefore(times, media.currentTime + 0.000001);
      time = times[current + (action.step === 'next' ? 1 : -1)];
      if (time === undefined || time < start || time >= end)
        throw new Error('No adjacent video frame in this range.');
    }
    if (time !== undefined && (typeof time !== 'number' || time < start || time > end))
      throw new Error('Seek time is outside the playback range.');
    range.current = nextRange ? { start, end } : undefined;
    if (action.loop !== undefined) loop.current = action.loop;
    else if (!nextRange || action.range !== undefined) loop.current ||= media.loop;
    media.loop = !nextRange && loop.current;
    if (action.volume !== undefined) {
      media.volume = action.volume;
      media.muted = false;
    }
    if (action.playing === false || action.step) media.pause();
    if (time !== undefined) media.currentTime = time;
    else if (
      media.currentTime < start ||
      media.currentTime > end ||
      (action.playing && media.currentTime >= end)
    )
      media.currentTime = start;
    if (action.playing) await media.play();
    publishPlayback();
    return 'Updated playback.';
  });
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
          <div className="preview-stage media-stage image-scroll" ref={imageView.stage}>
            <div className="image-content">
              <img
                alt={artifact.name}
                src={url}
                style={imageView.style}
                onLoad={({ currentTarget }) => {
                  setImageSize({
                    width: currentTarget.naturalWidth,
                    height: currentTarget.naturalHeight,
                  });
                  setReadyUrl(url);
                }}
                onError={failed}
              />
            </div>
          </div>
          <ImageViewControls {...imageView} />
        </>
      )}
      {converted && <p className="preview-note">Converted preview</p>}
    </div>
  );
}
