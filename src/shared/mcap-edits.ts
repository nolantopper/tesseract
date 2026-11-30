import { McapStreamReader, McapWriter, type IReadable } from '@mcap/core';
import { decompressVideoChunk, videoLimits } from './mcap-video.js';

export async function renameMcapTopic(source: IReadable, channelId: number, topic: string) {
  if (!topic.trim() || topic.length > 1024 || /[\u0000-\u001f]/.test(topic))
    throw new Error('Enter a topic name of up to 1,024 characters.');
  return rewriteMcap(source, { channelId, topic });
}

type RecordingTrim = { startNs: string; endNs: string; channelIds?: number[] };

export async function trimMcap(source: IReadable, edit: RecordingTrim) {
  if (![edit.startNs, edit.endNs].every((value) => /^\d{1,20}$/.test(value)))
    throw new Error('Enter recording times as integer nanoseconds.');
  const start = BigInt(edit.startNs);
  const end = BigInt(edit.endNs);
  if (start > end || end > 0xffffffffffffffffn)
    throw new Error('Enter a valid recording time range.');
  const channelIds = edit.channelIds && new Set(edit.channelIds);
  return rewriteMcap(source, { start, end, channelIds });
}

type RecordingEdit =
  { channelId: number; topic: string } | { start: bigint; end: bigint; channelIds?: Set<number> };

async function rewriteMcap(source: IReadable, edit: RecordingEdit) {
  const sourceSize = await source.size();
  if (sourceSize > BigInt(videoLimits.input)) throw new Error('Save limit is 64 MiB.');
  let expanded = 0;
  const reader = new McapStreamReader({
    decompressHandlers: {
      zstd(data, size) {
        expanded += Number(size);
        if (expanded > videoLimits.expanded)
          throw new Error('Expanded recording exceeds the limit.');
        return decompressVideoChunk(data, size);
      },
    },
  });
  reader.append(await source.read(0n, sourceSize));

  const chunks: Uint8Array[] = [];
  let size = 0;
  const writer = new McapWriter({
    writable: {
      position: () => BigInt(size),
      async write(bytes) {
        size += bytes.length;
        if (size > videoLimits.input) throw new Error('Saved recording would exceed 64 MiB.');
        chunks.push(bytes.slice());
      },
    },
  });
  const schemas = new Map([[0, 0]]);
  const channels = new Map<number, number>();
  const sourceChannels = new Set<number>();
  const trim = 'start' in edit ? edit : undefined;
  const rename = 'topic' in edit ? edit : undefined;
  let found = false;
  let inSummary = false;
  for (let record; (record = reader.nextRecord());) {
    if (record.type === 'Unknown') throw new Error('This recording contains unsupported records.');
    if (inSummary) continue;
    switch (record.type) {
      case 'Header':
        await writer.start(record);
        break;
      case 'Schema':
        if (!schemas.has(record.id)) schemas.set(record.id, await writer.registerSchema(record));
        break;
      case 'Channel': {
        sourceChannels.add(record.id);
        if (trim?.channelIds && !trim.channelIds.has(record.id)) break;
        if (channels.has(record.id)) break;
        const schemaId = schemas.get(record.schemaId);
        if (schemaId === undefined) throw new Error('Recording channel is missing a schema.');
        if (record.id === rename?.channelId) found = true;
        channels.set(
          record.id,
          await writer.registerChannel({
            ...record,
            schemaId,
            topic: record.id === rename?.channelId ? rename.topic : record.topic,
          }),
        );
        break;
      }
      case 'Message': {
        if (!sourceChannels.has(record.channelId))
          throw new Error('Recording message is missing a channel.');
        if (
          trim &&
          (record.logTime < trim.start ||
            record.logTime > trim.end ||
            (trim.channelIds && !trim.channelIds.has(record.channelId)))
        )
          break;
        const id = channels.get(record.channelId);
        if (id === undefined) throw new Error('Recording message is missing a channel.');
        await writer.addMessage({ ...record, channelId: id });
        if (trim) found = true;
        break;
      }
      case 'Attachment':
        await writer.addAttachment(record);
        break;
      case 'Metadata':
        await writer.addMetadata(record);
        break;
      case 'DataEnd':
        inSummary = true;
        break;
    }
  }
  if (!reader.done()) throw new Error('The recording is incomplete.');
  if (trim?.channelIds && [...trim.channelIds].some((id) => !sourceChannels.has(id)))
    throw new Error('A selected recording channel is unavailable.');
  if (!found)
    throw new Error(
      trim ? 'No recording messages match that selection.' : 'Recording topic is unavailable.',
    );
  await writer.end();
  const output = new Uint8Array(size);
  let offset = 0;
  for (const bytes of chunks) {
    output.set(bytes, offset);
    offset += bytes.length;
  }
  return output;
}
