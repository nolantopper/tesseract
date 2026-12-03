import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { FileAccess } from './files.js';
import { ArtifactStore } from './store.js';
import { createMcpServer } from './mcp.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    root: { type: 'string', multiple: true },
    'write-file': { type: 'string', multiple: true },
  },
});
const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, import.meta.url.endsWith('.ts') ? '../../dist' : '..');
// A Desktop Extension host passes each configured folder as a bare argument and may leave the
// placeholder unexpanded when none is set.
const roots = [
  ...(values.root ?? []),
  ...positionals.filter((root) => root && !root.startsWith('${')),
];
const store = new ArtifactStore(await FileAccess.create(roots, values['write-file']));
const mcp = createMcpServer(store, resolve(dist, 'embedded/index.html'));
await mcp.connect(new StdioServerTransport());
