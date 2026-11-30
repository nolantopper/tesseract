import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { zipSync } from 'fflate';
import { bundleNode } from './bundle-node.mjs';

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
  ['${PLUGIN_ROOT}/dist/server/index.js', '--root', '${PLUGIN_ROOT}/samples'],
  'Restore the portable sample root in mcp.json before packaging.',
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
  'samples/bracket.glb',
  'samples/bench-vise.glb',
  'samples/bracket.stl',
  'samples/robot.mcap',
  'samples/video.mp4',
  'samples/simulation',
];

async function smokeTest(root, nodeVersion) {
  const expand = (value) => value.replaceAll('${PLUGIN_ROOT}', root);
  const command = join(root, mcp.command);
  const isolatedPath = join(root, 'runtime');
  const bundled = spawnSync(command, ['--version'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: isolatedPath },
  });
  if (bundled.error) throw bundled.error;
  assert.equal(bundled.status, 0);
  assert.equal(bundled.stdout.trim(), nodeVersion);
  const client = new Client({ name: 'tesseract-release-check', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command,
    args: mcp.args.map(expand),
    cwd: expand(mcp.cwd),
    env: { PATH: isolatedPath },
  });
  try {
    await client.connect(transport);
    const { icons, ...serverInfo } = client.getServerVersion();
    const whiteIcon = await readFile(join(root, 'assets/panel-icon.png'), 'base64');
    const darkIcon = await readFile(join(root, 'assets/panel-icon-light.png'), 'base64');
    assert.deepEqual(icons, [
      { src: `data:image/png;base64,${darkIcon}`, mimeType: 'image/png', sizes: ['64x64'], theme: 'dark' },
      { src: `data:image/png;base64,${whiteIcon}`, mimeType: 'image/png', sizes: ['64x64'], theme: 'light' },
    ]);
    assert.deepEqual(serverInfo, {
      name,
      title: manifest.extensions['com.openai'].interface.displayName,
      version,
    });
    const { tools } = await client.listTools();
    assert.ok(tools.some((tool) => tool.name === 'artifact_viewer'));
    const picker = await client.callTool({ name: 'artifact_viewer', arguments: {} });
    assert.equal(picker.structuredContent?.picker, true);
    const sample = await client.callTool({
      name: 'artifact_open',
      arguments: { path: 'bench-vise.glb' },
    });
    assert.equal(sample.structuredContent?.artifact?.format?.id, 'glb');
    const blocked = await client.callTool({
      name: 'artifact_open',
      arguments: { path: join(root, 'mcp.json') },
    });
    assert.equal(blocked.isError, true);
    const resource = await client.readResource({ uri: 'ui://tesseract/viewer.html' });
    assert.match(resource.contents[0].text, /<title>Tesseract<\/title>/);
    for (const kind of [
      'data',
      'advanced',
      'structured',
      'raster',
      'extended-archive',
      'geometry',
    ]) {
      const parser = await client.callTool({
        name: 'artifact_parser_script',
        arguments: { kind, offset: 0 },
      });
      assert.ok(parser.structuredContent?.data, `Missing ${kind} worker`);
    }
  } finally {
    await client.close();
  }
}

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
  const install = spawnSync(
    process.execPath,
    [
      process.env.npm_execpath,
      'ci',
      '--omit=dev',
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
  await smokeTest(stage, runtime.version);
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
