import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { bundleNode } from './bundle-node.mjs';
import { checkRelease } from './check-release.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const manifest = await readJson(join(source, 'plugin.json'));
const { name, version } = manifest;
const npmPackage = await readJson(join(source, 'package.json'));
assert.equal(name, npmPackage.name);
assert.equal(version, npmPackage.version);
const mcpConfig = await readJson(join(source, 'mcp.json'));
const mcp = mcpConfig.mcpServers[name];
assert.deepEqual(
  mcp.args,
  ['${PLUGIN_ROOT}/dist/server/index.js'],
  'Remove local workspace and write paths from mcp.json before packaging.',
);

const packageFiles = [
  '.agents/plugins/marketplace.json',
  'assets',
  'dist',
  'plugin.json',
  'mcp.json',
  'package.json',
  'package-lock.json',
  'README.md',
  'CONTRIBUTING.md',
  'STYLE_GUIDE.md',
  'THIRD_PARTY.md',
  'LICENSE',
  'licenses',
  'skills',
  'scripts/configure-plugin.mjs',
];

async function collect(directory, prefix, entries) {
  for (const file of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const local = join(directory, file.name);
    const entry = `${prefix}/${file.name}`;
    if (file.isDirectory()) await collect(local, entry, entries);
    else if (file.isFile()) {
      const data = await readFile(local);
      entries[entry] =
        entry === `${name}/runtime/node` ? [data, { os: 3, attrs: 0o100755 << 16 }] : data;
    } else throw new Error(`Unexpected entry in release package: ${entry}`);
  }
}

const temporary = await mkdtemp(join(tmpdir(), `${name}-release-`));
try {
  const stage = join(temporary, name);
  for (const file of packageFiles) {
    const output = join(stage, file);
    await mkdir(dirname(output), { recursive: true });
    await cp(join(source, file), output, { recursive: true });
  }
  const viewerLicenses = [
    ['h5wasm/LICENSE.txt', 'h5wasm.txt'],
    ['mediabunny/LICENSE', 'mediabunny.txt'],
    ['react-dom/LICENSE', 'react-dom.txt'],
  ];
  for (const [upstream, output] of viewerLicenses) {
    await cp(join(source, 'node_modules', upstream), join(stage, 'licenses', output));
  }
  await cp(join(source, 'node_modules/mediabunny/src'), join(stage, 'licenses/mediabunny-source'), {
    recursive: true,
  });
  const install = spawnSync(
    process.execPath,
    [
      process.env.npm_execpath,
      'ci',
      '--omit=dev',
      '--omit=optional',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--no-bin-links',
    ],
    { cwd: stage, stdio: 'inherit' },
  );
  if (install.error) throw install.error;
  if (install.status !== 0) throw new Error('Could not install release dependencies.');

  const runtime = await bundleNode(stage, temporary);
  mcp.command = './runtime/' + runtime.executable;
  await writeFile(join(stage, 'mcp.json'), JSON.stringify(mcpConfig, null, 2) + '\n');
  await checkRelease(stage);
  const entries = Object.create(null);
  await collect(stage, name, entries);
  const zip = zipSync(entries, { level: 6 });
  const release = join(source, 'release');
  const archive = `${name}-${version}-${runtime.target}.zip`;
  await mkdir(release, { recursive: true });
  await writeFile(join(release, archive), zip);
  await writeFile(
    join(release, `${archive}.sha256`),
    `${createHash('sha256').update(zip).digest('hex')}  ${archive}\n`,
  );
  console.log(`Packaged and smoke-tested release/${archive}`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
