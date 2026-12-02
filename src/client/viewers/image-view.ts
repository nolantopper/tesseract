import { useLayoutEffect, useRef, useState } from 'react';
import type { ImageViewAction } from '../../shared/view';

type View = { sizing: 'fit' | 'actual' | 'custom'; factor: number };
const fitted: View = { sizing: 'fit', factor: 1 };
const zoomStep = 1.25;

export function useImageView(width: number, height: number, upscale = false) {
  const stage = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [view, setView] = useState<View>(fitted);
  const scroll = useRef<ImageViewAction['pan']>(undefined);
  const ready = width > 0 && height > 0;
  const fit =
    ready && viewport.width > 0 && viewport.height > 0
      ? Math.min(viewport.width / width, viewport.height / height, upscale ? Infinity : 1)
      : 1;
  const zoom = view.sizing === 'actual' ? 1 : fit * view.factor;

  useLayoutEffect(() => {
    const element = stage.current;
    if (!element || !ready) return;
    const resize = () => {
      const { clientWidth: width, clientHeight: height } = element;
      setViewport((current) =>
        width === current.width && height === current.height ? current : { width, height },
      );
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    return () => observer.disconnect();
  }, [ready]);

  useLayoutEffect(() => {
    const element = stage.current;
    if (!element || !ready) return;
    const pan = scroll.current;
    scroll.current = undefined;
    if (pan) element.scrollBy(pan.x * element.clientWidth, pan.y * element.clientHeight);
  });

  function change({ zoom: mode, pan }: Pick<ImageViewAction, 'zoom' | 'pan'>) {
    if (!ready || !stage.current) throw new Error('Wait for the image to load.');
    if (mode) {
      scroll.current = pan;
      if (mode === 'fit') setView({ ...fitted });
      else if (mode === 'actual') setView({ sizing: 'actual', factor: 1 });
      else {
        const next = Math.max(
          0.1,
          Math.min(8, (zoom / fit) * (mode === 'in' ? zoomStep : 1 / zoomStep)),
        );
        setView({ sizing: 'custom', factor: next });
      }
    } else if (pan) {
      stage.current.scrollBy(pan.x * stage.current.clientWidth, pan.y * stage.current.clientHeight);
    }
  }
  const style = ready ? { width: width * zoom, height: height * zoom } : undefined;
  return { stage, ready, zoom, sizing: view.sizing, style, change };
}
