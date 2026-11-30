import { z } from 'zod';

const timestamp = z.string().regex(/^\d{1,20}$/);

export const dataFormatActions = [
  z.strictObject({
    kind: z.literal('replace_compressed_text'),
    find: z.string().min(1).max(262144),
    replacement: z.string().max(262144),
    all: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('set_iso_label'),
    label: z.string().regex(/^[A-Z0-9_]{1,32}$/),
  }),
  z.strictObject({
    kind: z.literal('rename_extended_archive_entry'),
    path: z.string().min(1).max(4096),
    name: z.string().min(1).max(4096).describe('New ASCII base name with the same byte length.'),
  }),
  z.strictObject({
    kind: z.literal('rename_compressed_tar_entry'),
    path: z.string().min(1).max(4096).describe('TAR member path inside the compressed file.'),
    name: z.string().min(1).max(4096).describe('New base name for the TAR member.'),
  }),
  z.strictObject({
    kind: z.literal('rename_rosbag_topic'),
    topic: z.string().min(1).max(1024),
    name: z
      .string()
      .min(1)
      .max(1024)
      .describe('New ROS1 topic, with the original UTF-8 byte length.'),
  }),
  z.strictObject({
    kind: z.literal('rename_e57_scan'),
    scanIndex: z
      .number()
      .int()
      .nonnegative()
      .describe('Zero-based scan index within the E57 file.'),
    name: z.string().min(1).max(1024),
  }),
  z.strictObject({
    kind: z.literal('set_npz_value'),
    array: z.string().min(1).max(4096).describe('Archive entry path ending in .npy.'),
    index: z.number().int().nonnegative().describe('Zero-based scalar element index.'),
    value: z.string().max(65536),
  }),
  z.strictObject({
    kind: z.literal('set_parquet_metadata'),
    key: z.string().min(1).max(1024),
    value: z.string().max(65536),
  }),
  z.strictObject({
    kind: z.literal('translate_shapefile'),
    x: z.number().describe('X offset in the Shapefile’s native coordinate units.'),
    y: z.number().describe('Y offset in the Shapefile’s native coordinate units.'),
    featureId: z
      .string()
      .regex(/^feature-\d+$/)
      .describe('Omit to move every feature.')
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('trim_recording'),
    startNs: timestamp.describe(
      'Inclusive start at an absolute MCAP log timestamp in nanoseconds.',
    ),
    endNs: timestamp.describe('Inclusive end at an absolute MCAP log timestamp in nanoseconds.'),
    channelIds: z.array(z.number().int().min(0).max(65535)).min(1).max(256).optional(),
  }),
] as const;

export type DataFormatAction = z.infer<(typeof dataFormatActions)[number]>;

export const dataFormats: Record<DataFormatAction['kind'], string[]> = {
  replace_compressed_text: ['xz', 'bz2', 'zst'],
  set_iso_label: ['iso'],
  rename_extended_archive_entry: ['7z', 'cab', 'rar'],
  rename_compressed_tar_entry: ['xz', 'bz2', 'zst'],
  rename_rosbag_topic: ['bag'],
  rename_e57_scan: ['e57'],
  set_npz_value: ['npz'],
  set_parquet_metadata: ['parquet'],
  translate_shapefile: ['shp'],
  trim_recording: ['mcap'],
};

export async function applyDataFormatAction(
  format: string,
  source: ArrayBuffer,
  action: DataFormatAction,
  signal: AbortSignal = AbortSignal.timeout(20_000),
) {
  if (!dataFormats[action.kind].includes(format))
    throw new Error('This file cannot use that edit.');
  switch (action.kind) {
    case 'replace_compressed_text':
    case 'rename_compressed_tar_entry': {
      const [{ embeddedParserWorker }, { default: workerUrl }] = await Promise.all([
        import('./backend'),
        import('./viewers/extended-archive.worker?worker&url'),
      ]);
      const worker = await embeddedParserWorker(workerUrl, signal);
      let abort: (() => void) | undefined;
      try {
        signal.throwIfAborted();
        return await new Promise<Uint8Array>((resolve, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
          worker.onmessage = ({ data }) => {
            if (data.bytes instanceof Uint8Array) resolve(data.bytes);
            else reject(new Error(data.error ?? 'Couldn’t edit the compressed archive.'));
          };
          worker.onerror = () => reject(new Error('The compressed archive worker stopped.'));
          const input = source.slice(0);
          worker.postMessage({ data: input, kind: format, edit: action }, [input]);
        });
      } finally {
        if (abort) signal.removeEventListener('abort', abort);
        worker.terminate();
      }
    }
    case 'set_iso_label': {
      const { setIsoLabel } = await import('./viewers/archive-directory-edits');
      return setIsoLabel(source, action.label);
    }
    case 'rename_extended_archive_entry': {
      const { renameExtendedArchiveEntry } = await import('./viewers/archive-directory-edits');
      return renameExtendedArchiveEntry(source, format, action.path, action.name);
    }
    case 'rename_rosbag_topic': {
      const { renameRosbagTopic } = await import('./viewers/rosbag-edits');
      return renameRosbagTopic(source, action.topic, action.name);
    }
    case 'rename_e57_scan': {
      const { renameE57Scan } = await import('./viewers/e57-edits');
      return renameE57Scan(source, action.scanIndex, action.name);
    }
    case 'set_npz_value': {
      const { editNpzValue } = await import('./viewers/npz-edits');
      return editNpzValue(source, action.array, action.index, action.value);
    }
    case 'set_parquet_metadata': {
      const { setParquetMetadata } = await import('./viewers/parquet-edits');
      return setParquetMetadata(source, action.key, action.value);
    }
    case 'translate_shapefile': {
      const { translateShapefile } = await import('./viewers/shapefile-edits');
      return translateShapefile(source, action.x, action.y, action.featureId);
    }
    case 'trim_recording': {
      const { trimMcap } = await import('../shared/mcap-edits');
      return trimMcap(
        {
          size: async () => BigInt(source.byteLength),
          read: async (offset, size) => new Uint8Array(source, Number(offset), Number(size)),
        },
        action,
      );
    }
  }
}
