import {
  BufferSource,
  BufferTarget,
  Conversion,
  FLAC,
  FlacOutputFormat,
  Input,
  MATROSKA,
  MkvOutputFormat,
  MP3,
  MP4,
  MovOutputFormat,
  Mp3OutputFormat,
  Mp4OutputFormat,
  OGG,
  OggOutputFormat,
  Output,
  QTFF,
  WAVE,
  WEBM,
  WavOutputFormat,
  WebMOutputFormat,
} from 'mediabunny';

const formats = {
  mp4: [MP4, Mp4OutputFormat],
  m4v: [MP4, Mp4OutputFormat],
  mov: [QTFF, MovOutputFormat],
  mkv: [MATROSKA, MkvOutputFormat],
  mka: [MATROSKA, MkvOutputFormat],
  webm: [WEBM, WebMOutputFormat],
  weba: [WEBM, WebMOutputFormat],
  mp3: [MP3, Mp3OutputFormat],
  wav: [WAVE, WavOutputFormat],
  ogg: [OGG, OggOutputFormat],
  flac: [FLAC, FlacOutputFormat],
} as const;

export function canTrimMedia(format: string): format is keyof typeof formats {
  return Object.hasOwn(formats, format);
}

export async function trimMedia(
  bytes: ArrayBuffer,
  format: keyof typeof formats,
  start: number,
  end: number,
  signal: AbortSignal,
) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start)
    throw new Error('Choose a start time before the end time.');
  return rewriteMedia(bytes, format, signal, { start, end });
}

export async function setMediaTitle(
  bytes: ArrayBuffer,
  format: string,
  title: string,
  signal: AbortSignal,
) {
  if (!canTrimMedia(format)) throw new Error('Title editing is unavailable for this media format.');
  return rewriteMedia(bytes, format, signal, undefined, title);
}

async function rewriteMedia(
  bytes: ArrayBuffer,
  format: keyof typeof formats,
  signal: AbortSignal,
  range?: { start: number; end: number },
  title?: string,
) {
  signal.throwIfAborted();
  const [inputFormat, OutputFormat] = formats[format];
  const input = new Input({ source: new BufferSource(bytes), formats: [inputFormat] });
  try {
    let trim = range;
    if (range) {
      const { start, end } = range;
      const duration = await input.computeDuration();
      if (end > duration + 0.005) throw new Error('The trim range exceeds the recording.');
      if (start === 0 && end >= duration)
        throw new Error('Trim the start or end to save a change.');
      trim = { start, end: Math.min(end, duration) };
    }
    const target = new BufferTarget();
    const output = new Output({ format: new OutputFormat(), target });
    // Conversion removes creationTime from the tags supplied to its callback.
    // null also preserves a source with no embedded creation timestamp.
    const tags = await input.getMetadataTags();
    const conversion = await Conversion.init({
      input,
      output,
      trim,
      copy: { mode: 'forced', boundaryPolicy: 'shrink', shiftTolerance: 0.1 },
      tags: {
        ...tags,
        creationTime: tags.creationTime ?? null,
        ...(title !== undefined && { title }),
      },
      showWarnings: false,
    });
    if (!conversion.isValid || conversion.discardedTracks.length)
      throw new Error(
        range
          ? 'This range cannot be trimmed while preserving all tracks and codecs.'
          : 'This title cannot be changed while preserving all tracks and codecs.',
      );
    const abort = () => void conversion.cancel().catch(() => {});
    signal.throwIfAborted();
    signal.addEventListener('abort', abort, { once: true });
    try {
      await conversion.execute();
    } finally {
      signal.removeEventListener('abort', abort);
    }
    signal.throwIfAborted();
    if (!target.buffer?.byteLength) throw new Error('This edit produced no media.');
    if (title !== undefined) {
      const updated = new Input({
        source: new BufferSource(target.buffer),
        formats: [inputFormat],
      });
      try {
        if ((await updated.getMetadataTags()).title !== title)
          throw new Error('This media container could not store the title.');
      } finally {
        updated.dispose();
      }
    }
    return target.buffer;
  } finally {
    input.dispose();
  }
}
