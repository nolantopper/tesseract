import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { bundledNodeVersion } from './bundle-node.mjs';

export async function checkRelease(directory) {
  const root = resolve(directory);
  const manifest = JSON.parse(await readFile(join(root, 'plugin.json'), 'utf8'));
  const { name, version } = manifest;
  const config = JSON.parse(await readFile(join(root, 'mcp.json'), 'utf8'));
  const mcp = config.mcpServers[name];
  const windows = process.platform === 'win32';
  assert.equal(mcp.command, windows ? './runtime/node.exe' : './runtime/node');
  const expand = (value) => value.replaceAll('${PLUGIN_ROOT}', root);
  const cwd = expand(mcp.cwd);
  const command = windows ? resolve(cwd, mcp.command) : mcp.command;
  const isolatedPath = join(root, 'runtime');
  const bundled = spawnSync(command, ['--version'], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, PATH: isolatedPath },
    timeout: 10_000,
  });
  if (bundled.error) throw bundled.error;
  assert.equal(bundled.status, 0);
  assert.equal(bundled.stdout.trim(), `v${bundledNodeVersion}`);
  const client = new Client({ name: 'tesseract-release-check', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command,
    args: mcp.args.map(expand),
    cwd,
    env: { PATH: isolatedPath },
  });
  try {
    await client.connect(transport);
    const { icons, ...serverInfo } = client.getServerVersion();
    const whiteIcon = await readFile(join(root, 'assets/panel-icon.png'), 'base64');
    const darkIcon = await readFile(join(root, 'assets/panel-icon-light.png'), 'base64');
    assert.deepEqual(icons, [
      {
        src: `data:image/png;base64,${darkIcon}`,
        mimeType: 'image/png',
        sizes: ['64x64'],
        theme: 'dark',
      },
      {
        src: `data:image/png;base64,${whiteIcon}`,
        mimeType: 'image/png',
        sizes: ['64x64'],
        theme: 'light',
      },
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
    for (const [path, format] of [
      ['bench-vise.glb', 'glb'],
      ['robot.mcap', 'mcap'],
      ['simulation', 'folder'],
    ]) {
      const sample = await client.callTool({ name: 'artifact_open', arguments: { path } });
      const artifact = sample.structuredContent?.artifact;
      assert.equal(artifact?.format?.id, format, `Failed to open bundled sample ${path}`);
      if (format === 'mcap') assert.ok(artifact.mcap?.topics.length, 'Missing MCAP topic summary');
    }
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

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const directory = process.argv[2];
  assert.ok(directory, 'Usage: node scripts/check-release.mjs /path/to/extracted/tesseract');
  await checkRelease(directory);
  console.log('Verified the unpacked Tesseract release.');
}
