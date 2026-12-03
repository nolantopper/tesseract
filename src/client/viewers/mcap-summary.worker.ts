import { inspectMcapSummary } from '../../shared/mcap.js';
self.onmessage = async (event: MessageEvent<File>) => {
  try {
    const file = event.data;
    const info = await inspectMcapSummary(
      file.size,
      async (offset, length) =>
        new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
    );
    self.postMessage({ info });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'Cannot inspect MCAP.' });
  }
};
