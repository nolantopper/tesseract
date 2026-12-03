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
    host: { type: 'string' },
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
// Only the Claude package passes --host claude. Without it the server behaves as it does in Codex.
if (values.host !== undefined && values.host !== 'claude')
  throw new Error('Unknown --host. The only supported value is claude.');
const claude = values.host === 'claude';
const files = await FileAccess.create(roots, values['write-file']);
const store = new ArtifactStore(files);
const mcp = createMcpServer(store, resolve(dist, 'embedded/index.html'), undefined, claude);
// A host that reports its workspace folders saves the user from configuring them.
// shortcut: roots/list only exists on 2025-era sessions, use an input-required roots request when
// a host needs the 2026-07-28 protocol.
const loadHostRoots = () => {
  if (!claude || !mcp.server.getClientCapabilities()?.roots) return;
  files.loadHostRoots(async () => {
    const { roots } = await mcp.server.listRoots(undefined, { timeout: 3000 });
    return roots.flatMap(({ uri }) => {
      try {
        return uri.startsWith('file://') ? [fileURLToPath(uri)] : [];
      } catch {
        return [];
      }
    });
  });
};
mcp.server.oninitialized = loadHostRoots;
mcp.server.setNotificationHandler('notifications/roots/list_changed', loadHostRoots);
await mcp.connect(new StdioServerTransport());
