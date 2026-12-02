import { randomUUID } from 'node:crypto';
import { lstat, realpath, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const { positionals: requestedRoots, values } = parseArgs({
  allowPositionals: true,
  options: { 'write-file': { type: 'string', multiple: true } },
});
const requestedFiles = values['write-file'] ?? [];
if (!requestedRoots.length && !requestedFiles.length)
  throw new Error(
    'Usage: node scripts/configure-plugin.mjs [workspace ...] [--write-file /absolute/file ...]',
  );
const resolvedRoots = await Promise.all(
  requestedRoots.map(async (root) => {
    const resolved = await realpath(root);
    if (!(await stat(resolved)).isDirectory())
      throw new Error(`Workspace root must be a folder: ${root}`);
    return resolved;
  }),
);
const roots = [...new Set(resolvedRoots)];
const writableFiles = [
  ...new Set(
    await Promise.all(
      requestedFiles.map(async (file) => {
        if (!(await lstat(file)).isFile())
          throw new Error(`Writable path must be a regular file: ${file}`);
        return realpath(file);
      }),
    ),
  ),
];
const file = new URL('../mcp.json', import.meta.url);
const config = JSON.parse(await readFile(file, 'utf8'));
config.mcpServers.tesseract.args = [
  '${PLUGIN_ROOT}/dist/server/index.js',
  ...roots.flatMap((root) => ['--root', root]),
  '--root',
  '${PLUGIN_ROOT}/samples',
  ...writableFiles.flatMap((path) => ['--write-file', path]),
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
if (writableFiles.length)
  console.log('Plugin writable files configured:', writableFiles.join(', '));
