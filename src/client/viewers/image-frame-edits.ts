import type { MediaFormatAction } from '../media-format-actions';
import { parseSvg } from './image-edits';
import { checkedPixels } from './raster';

type ImageAction = Extract<
  MediaFormatAction,
  { kind: 'crop_image' | 'resize_image' | 'flip_image' | 'set_svg_viewbox' }
>;

function requireStaticImage(data: ArrayBuffer, format: string) {
  const view = new DataView(data);
  if (format === 'png') {
    for (let offset = 8; offset + 12 <= data.byteLength;) {
      const type = view.getUint32(offset + 4);
      if (type === 0x6163544c) throw new Error('This edit requires a static PNG.');
      const next = offset + 12 + view.getUint32(offset);
      if (next > data.byteLength) throw new Error('Invalid PNG chunk size.');
      offset = next;
    }
  } else if (format === 'webp') {
    for (let offset = 12; offset + 8 <= data.byteLength;) {
      const type = view.getUint32(offset);
      if (type === 0x414e494d || type === 0x414e4d46)
        throw new Error('This edit requires a static WebP.');
      const size = view.getUint32(offset + 4, true);
      const next = offset + 8 + size + (size % 2);
      if (next > data.byteLength) throw new Error('Invalid WebP chunk size.');
      offset = next;
    }
  }
}

export async function editImage(
  format: string,
  source: ArrayBuffer,
  action: ImageAction,
  signal: AbortSignal,
) {
  if (action.kind === 'set_svg_viewbox') {
    const document = parseSvg(source);
    document.documentElement.setAttribute(
      'viewBox',
      [action.x, action.y, action.width, action.height].join(' '),
    );
    return new TextEncoder().encode(new XMLSerializer().serializeToString(document));
  }

  requireStaticImage(source, format);
  const type = `image/${format === 'jpg' ? 'jpeg' : format}`;
  const bitmap = await createImageBitmap(new Blob([source], { type }));
  try {
    signal.throwIfAborted();
    checkedPixels(bitmap.width, bitmap.height);
    const width = action.kind === 'flip_image' ? bitmap.width : action.width;
    const height = action.kind === 'flip_image' ? bitmap.height : action.height;
    checkedPixels(width, height);
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image editing requires a canvas.');
    if (action.kind === 'crop_image') {
      const { x, y } = action;
      if (x + width > bitmap.width || y + height > bitmap.height)
        throw new Error('The crop extends beyond the image.');
      context.drawImage(bitmap, x, y, width, height, 0, 0, width, height);
    } else if (action.kind === 'flip_image') {
      const horizontal = action.axis === 'horizontal';
      context.translate(horizontal ? width : 0, horizontal ? 0 : height);
      context.scale(horizontal ? -1 : 1, horizontal ? 1 : -1);
      context.drawImage(bitmap, 0, 0);
    } else {
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, 0, 0, width, height);
    }
    const encoded = await canvas.convertToBlob({ type, quality: 0.95 });
    if (encoded.type !== type) throw new Error('This host cannot encode this image format.');
    signal.throwIfAborted();
    return encoded.arrayBuffer();
  } finally {
    bitmap.close();
  }
}
