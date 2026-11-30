import { z } from 'zod';

const pixel = z.number().int().min(0).max(16384);
const size = z.number().int().min(1).max(16384);
const turns = z.union([z.literal(1), z.literal(2), z.literal(3)]).default(1);
const coordinate = z.number().min(-1e9).max(1e9);
const span = z.number().positive().max(1e9);
const reencode = 'This edit rewrites the static image pixels and omits source metadata.';
export const mediaFormatActions = [
  z
    .strictObject({ kind: z.literal('crop_image'), x: pixel, y: pixel, width: size, height: size })
    .describe(reencode),
  z.strictObject({ kind: z.literal('resize_image'), width: size, height: size }).describe(reencode),
  z
    .strictObject({ kind: z.literal('flip_image'), axis: z.enum(['horizontal', 'vertical']) })
    .describe(reencode),
  z.strictObject({
    kind: z.literal('set_svg_viewbox'),
    x: coordinate,
    y: coordinate,
    width: span,
    height: span,
  }),
  z.strictObject({
    kind: z.literal('set_gif_speed'),
    rate: z
      .number()
      .min(0.1)
      .max(10)
      .describe('Playback speed multiplier. Use 2 for double speed.'),
  }),
  z.strictObject({ kind: z.literal('rotate_avif'), turns }),
  z.strictObject({ kind: z.literal('rotate_video'), turns }),
  z.strictObject({
    kind: z.literal('set_audio_gain'),
    decibels: z
      .number()
      .min(-60)
      .max(12)
      .describe('Relative gain in decibels for integer PCM samples.'),
  }),
  z.strictObject({
    kind: z.literal('trim_aiff'),
    start: z.number().nonnegative(),
    end: z.number().positive(),
  }),
  z.strictObject({
    kind: z.literal('set_media_title'),
    title: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .regex(/^[^\u0000-\u001f\u007f]+$/),
  }),
  z.strictObject({
    kind: z.literal('set_mpeg_aspect_ratio'),
    ratio: z.enum(['square', '4:3', '16:9', '2.21:1']),
  }),
] as const;

export type MediaFormatAction = z.infer<(typeof mediaFormatActions)[number]>;
const editableImages = ['png', 'jpg', 'jpeg', 'webp'];
export const mediaFormats: Record<MediaFormatAction['kind'], string[]> = {
  crop_image: editableImages,
  resize_image: editableImages,
  flip_image: editableImages,
  set_svg_viewbox: ['svg'],
  set_gif_speed: ['gif'],
  rotate_avif: ['avif'],
  rotate_video: ['mp4', 'm4v', 'mov', '3gp', '3g2'],
  set_audio_gain: ['wav', 'aiff'],
  trim_aiff: ['aiff'],
  set_media_title: [
    'avi',
    'wmv',
    'mp4',
    'm4v',
    'mov',
    'mkv',
    'mka',
    'webm',
    'weba',
    'mp3',
    'ogg',
    'flac',
  ],
  set_mpeg_aspect_ratio: ['mpeg'],
};

export async function applyMediaFormatAction(
  format: string,
  source: ArrayBuffer,
  action: MediaFormatAction,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (!mediaFormats[action.kind].includes(format))
    throw new Error('This edit is unavailable for the open media format.');
  switch (action.kind) {
    case 'crop_image':
    case 'resize_image':
    case 'flip_image':
    case 'set_svg_viewbox': {
      const { editImage } = await import('./viewers/image-frame-edits');
      return editImage(format, source, action, signal);
    }
    case 'set_gif_speed': {
      const { setGifSpeed } = await import('./viewers/image-edits');
      return setGifSpeed(source, action.rate);
    }
    case 'rotate_avif':
    case 'rotate_video': {
      const { rotateAvif, rotateVideo } = await import('./viewers/iso-media-edits');
      return action.kind === 'rotate_avif'
        ? rotateAvif(source, action.turns)
        : rotateVideo(source, action.turns);
    }
    case 'set_audio_gain':
    case 'trim_aiff': {
      const { changePcmGain, trimAiff } = await import('./viewers/pcm-audio-edits');
      return action.kind === 'set_audio_gain'
        ? changePcmGain(source, format, action.decibels)
        : trimAiff(source, action.start, action.end);
    }
    case 'set_media_title':
      if (format === 'avi' || format === 'wmv') {
        const { setLegacyMediaTitle } = await import('./viewers/legacy-media-edits');
        return setLegacyMediaTitle(source, format, action.title);
      } else {
        const { setMediaTitle } = await import('./viewers/media-edits');
        return setMediaTitle(source, format, action.title, signal);
      }
    case 'set_mpeg_aspect_ratio': {
      const { setMpegAspectRatio } = await import('./viewers/legacy-media-edits');
      return setMpegAspectRatio(source, action.ratio);
    }
  }
}
