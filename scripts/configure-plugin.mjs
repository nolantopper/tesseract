import { randomUUID } from 'node:crypto';
import { realpath, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';

const requestedRoots = process.argv.slice(2);
if (!requestedRoots.length)
  throw new Error('Usage: node scripts/configure-plugin.mjs /absolute/workspace [additional-root]');
const resolvedRoots = await Promise.all(
  requestedRoots.map(async (root) => {
    const resolved = await realpath(root);
    if (!(await stat(resolved)).isDirectory())
      throw new Error(`Workspace root must be a folder: ${root}`);
    return resolved;
  }),
);
const roots = [...new Set(resolvedRoots)];
const file = new URL('../mcp.json', import.meta.url);
const config = JSON.parse(await readFile(file, 'utf8'));
config.mcpServers.tesseract.args = [
  '${PLUGIN_ROOT}/dist/server/index.js',
  ...roots.flatMap((root) => ['--root', root]),
  '--root',
  '${PLUGIN_ROOT}/samples',
];
const temporary = new URL(`../.mcp-${randomUUID()}.json`, import.meta.url);
try {
  const { mode } = await stat(file);
  await writeFile(temporary, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode });
  await rename(temporary, file);
} finally {
  await rm(temporary, { force: true });
}
console.log('Plugin workspace folders configured:', roots.join(', '));
