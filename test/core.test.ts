import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { FileAccess } from '../src/server/files.js';
import { ArtifactStore } from '../src/server/store.js';
import { inspectMcap } from '../src/server/mcap.js';
import { detectFormat } from '../src/shared/formats.js';
import { RESOURCE_URI } from '../src/server/mcp.js';

const fixtures = resolve('test/fixtures/artifacts');
test('reading many model dependencies preserves the open artifact and its revision', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'tesseract-dependencies-'));
  try {
    const store = new ArtifactStore(await FileAccess.create([dir]));
    await writeFile(resolve(dir, 'scene.usda'), '#usda 1.0');
    const active = await store.inspect(resolve(dir, 'scene.usda'));
    for (let i = 0; i < 130; i++) {
      const path = resolve(dir, `asset-${i}.bin`);
      await writeFile(path, Buffer.from([i]));
      const asset = await store.inspectDependency(path);
      assert.equal((await store.read(asset.id, 0, 1, asset.revision))[0], i);
    }
    assert.equal((await store.get(active.id)).revision, active.revision);
    assert.equal(store.artifacts.size, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('router prefers file signatures and returns an explicit fallback', () => {
  assert.equal(detectFormat('model.bin', new Uint8Array([0x67, 0x6c, 0x54, 0x46])).id, 'glb');
  assert.equal(detectFormat('image.stl', new Uint8Array([0x89, 0x50, 0x4e, 0x47])).id, 'png');
  assert.equal(detectFormat('file.OBJ', new Uint8Array()).id, 'obj');
  assert.equal(detectFormat('file.step', new Uint8Array()).id, 'step');
  assert.equal(detectFormat('file.bin', Buffer.from('#usda 1.0\ndef Cube "body" {}')).id, 'usda');
  assert.equal(detectFormat('file.bin', Buffer.from('PXR-USDC')).id, 'usdc');
  assert.equal(
    detectFormat('robot.xml', Buffer.from('<?xml version="1.0"?><robot name="arm">')).id,
    'urdf',
  );
  assert.equal(detectFormat('scene.xml', Buffer.from('<mujoco model="scene">')).id, 'mjcf');
  assert.equal(detectFormat('scene.xml', Buffer.from('<sdf version="1.7">')).id, 'sdf');
  assert.equal(detectFormat('document.xml', Buffer.from('<document/>')).id, 'text');
  assert.equal(detectFormat('scene.usdz', Buffer.from([0x50, 0x4b, 0x03, 0x04])).id, 'usdz');
  assert.equal(
    detectFormat('file.bin', new Uint8Array(), 'application/octet-stream').id,
    'unknown',
  );
  assert.equal(detectFormat('.gitignore', Buffer.from('dist/\n# Français\n')).kind, 'text');
  assert.equal(detectFormat('file.custom', Buffer.from([0, 65, 66])).kind, 'unknown');
  assert.equal(detectFormat('archive', Buffer.from([0x50, 0x4b, 0x05, 0x06])).id, 'zip');
});
test('workspace guard blocks traversal, sibling prefixes, symlinks, and directories', async () => {
  const temp = await mkdtemp(resolve(tmpdir(), 'tesseract-security-'));
  try {
    const root = resolve(temp, 'root');
    const sibling = resolve(temp, 'root-other');
    await mkdir(root);
    await mkdir(sibling);
    await writeFile(resolve(sibling, 'secret'), 'private');
    await symlink(resolve(sibling, 'secret'), resolve(root, 'escape'));
    const access = await FileAccess.create([root]);
    await assert.rejects(access.open('../root-other/secret'), /outside/);
    await assert.rejects(access.open(resolve(sibling, 'secret')), /outside/);
    await assert.rejects(access.open('escape'), /outside/);
    await assert.rejects(access.open('.'), /regular files/);
    await assert.rejects(access.open('missing'));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
test('relative workspace paths use the first match in configured order', async () => {
  const temp = await mkdtemp(resolve(tmpdir(), 'tesseract-multiple-roots-'));
  try {
    const first = resolve(temp, 'first');
    const second = resolve(temp, 'second');
    const outside = resolve(temp, 'outside.txt');
    await mkdir(first);
    await mkdir(resolve(second, 'nested'), { recursive: true });
    await writeFile(resolve(first, 'shared.txt'), 'first');
    await writeFile(resolve(second, 'shared.txt'), 'second');
    await writeFile(resolve(second, 'nested', 'second.txt'), 'second only');
    await writeFile(outside, 'outside');
    await symlink(outside, resolve(first, 'blocked.txt'));
    await writeFile(resolve(second, 'blocked.txt'), 'second');
    await symlink(outside, resolve(second, 'escape.txt'));
    const store = new ArtifactStore(await FileAccess.create([first, second]));
    assert.equal(
      (await store.inspect('shared.txt')).path,
      await realpath(resolve(first, 'shared.txt')),
    );
    assert.equal((await store.inspect('nested')).path, await realpath(resolve(second, 'nested')));
    assert.equal(
      (await store.inspect('nested/second.txt')).path,
      await realpath(resolve(second, 'nested', 'second.txt')),
    );
    assert.equal(
      (await store.inspect(resolve(second, 'shared.txt'))).path,
      await realpath(resolve(second, 'shared.txt')),
    );
    await assert.rejects(store.inspect('blocked.txt'), /outside/);
    await assert.rejects(store.inspect('escape.txt'), /outside/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
test('workspace setup saves only explicit paths and rejects a folder argument that is a file', async () => {
  const temp = await mkdtemp(resolve(tmpdir(), 'tesseract-configure-plugin-'));
  try {
    const first = resolve(temp, 'first project');
    const second = resolve(temp, 'second project');
    const scripts = resolve(temp, 'scripts');
    const script = resolve(scripts, 'configure-plugin.mjs');
    const config = resolve(temp, 'mcp.json');
    await mkdir(first);
    await mkdir(second);
    await mkdir(scripts);
    await copyFile(resolve('scripts/configure-plugin.mjs'), script);
    await copyFile(resolve('mcp.json'), config);
    const configure = (...args: string[]) =>
      spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 3000 });
    const before = await readFile(config, 'utf8');
    const invalid = configure(first, config);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Workspace root must be a folder/);
    assert.equal(await readFile(config, 'utf8'), before);
    const success = configure(first, second);
    assert.equal(success.status, 0, success.stderr);
    assert.deepEqual(JSON.parse(await readFile(config, 'utf8')).mcpServers.tesseract.args, [
      '${PLUGIN_ROOT}/dist/server/index.js',
      '--root',
      await realpath(first),
      '--root',
      await realpath(second),
    ]);
    const file = resolve(first, 'example.html');
    await writeFile(file, '<h1>Example</h1>');
    const withFile = configure('--write-file', file);
    assert.equal(withFile.status, 0, withFile.stderr);
    assert.deepEqual(JSON.parse(await readFile(config, 'utf8')).mcpServers.tesseract.args, [
      '${PLUGIN_ROOT}/dist/server/index.js',
      '--write-file',
      await realpath(file),
    ]);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
test('an explicitly writable file works with no configured folders', async () => {
  const temp = await mkdtemp(resolve(tmpdir(), 'tesseract-write-file-'));
  try {
    const allowed = resolve(temp, 'edit.html');
    const sibling = resolve(temp, 'sibling.html');
    await writeFile(allowed, '<h1>Example</h1>');
    await writeFile(sibling, '<h1>Sibling</h1>');
    const target = await realpath(allowed);
    const store = new ArtifactStore(await FileAccess.create([], [target]));
    const artifact = await store.inspect(target);
    await store.openEditableFile(artifact, true);
    await assert.rejects(store.inspect(sibling), /outside/);
    await assert.rejects(store.inspect('edit.html'), /No workspace folder/);
    await assert.rejects(store.inspect(temp), /outside/);
    const payloads = ['<h1>First</h1>', '<h1>Second</h1>'];
    const saves = await Promise.all(
      payloads.map((value) =>
        store.saveEditableFile(artifact.id, artifact.revision, Buffer.from(value), true),
      ),
    );
    assert.equal(saves.filter((save) => save.conflict).length, 1);
    assert.equal(
      await readFile(allowed, 'utf8'),
      payloads[saves.findIndex((save) => save.artifact)],
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
test('a workspace edit grant is scoped to the file and revision', async () => {
  const temp = await realpath(await mkdtemp(resolve(tmpdir(), 'tesseract-scoped-write-')));
  try {
    const protectedRoot = resolve(temp, 'read-only');
    await mkdir(protectedRoot);
    await writeFile(resolve(protectedRoot, 'sample.dat'), Buffer.from([0, 1]));
    await writeFile(resolve(temp, 'original.dat'), Buffer.from([0, 2]));
    await writeFile(resolve(temp, 'sibling.dat'), Buffer.from([0, 3]));
    const store = new ArtifactStore(await FileAccess.create([temp], [], [protectedRoot]));
    const sample = await store.inspect('read-only/sample.dat');
    const original = await store.inspect('original.dat');
    const sibling = await store.inspect('sibling.dat');
    const replacement = Buffer.from([0, 9]);
    await assert.rejects(store.grantWrite(sample.id, sample.revision), /read-only/);
    await assert.rejects(
      store.saveEditableFile(original.id, original.revision, replacement),
      /no write grant/,
    );
    const token = await store.grantWrite(original.id, original.revision);
    await assert.rejects(
      store.saveEditableFile(sibling.id, sibling.revision, replacement, false, token),
      /no write grant/,
    );
    const saved = await store.saveEditableFile(
      original.id,
      original.revision,
      replacement,
      false,
      token,
    );
    assert.equal(saved.artifact?.id, original.id);
    assert.deepEqual(await readFile(original.path), replacement);
    assert.deepEqual(await readFile(sibling.path), Buffer.from([0, 3]));
    assert.deepEqual(
      await store.saveEditableFile(original.id, original.revision, replacement, false, token),
      { conflict: true },
    );
    await assert.rejects(
      store.saveEditableFile(original.id, saved.artifact!.revision, replacement, false, token),
      /no write grant/,
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('a picker selection cannot be redirected to another file after granting a write', async () => {
  const temp = await realpath(await mkdtemp(resolve(tmpdir(), 'tesseract-picked-file-')));
  try {
    const original = resolve(temp, 'picked.txt');
    const sibling = resolve(temp, 'sibling.txt');
    await writeFile(original, 'Selected');
    await writeFile(sibling, 'Sibling');
    const store = new ArtifactStore(await FileAccess.create([]));
    const artifact = await store.inspectPickedFile(original);
    const token = await store.grantWrite(artifact.id, artifact.revision);
    await rm(original);
    await symlink(sibling, original);
    await assert.rejects(store.read(artifact.id, 0, 20, artifact.revision));
    await assert.rejects(
      store.saveEditableFile(artifact.id, artifact.revision, Buffer.from('Edited'), false, token),
    );
    assert.equal(await readFile(sibling, 'utf8'), 'Sibling');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('stable references, bounded reads, and revision-scoped selections survive refresh correctly', async () => {
  const temp = await mkdtemp(resolve(tmpdir(), 'tesseract-state-'));
  try {
    await writeFile(resolve(temp, 'part.obj'), 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3');
    const store = new ArtifactStore(await FileAccess.create([temp]));
    const a = await store.inspect('part.obj');
    await store.select({
      artifactId: a.id,
      path: 'untrusted-path',
      revision: a.revision,
      kind: 'object',
      objectId: 'object-0',
      coordinates: [0, 0, 0],
    });
    assert.equal(store.selections.get(a.id)?.path, a.path);
    assert.equal((await store.read(a.id, 0, 3, a.revision)).toString(), 'v 0');
    await assert.rejects(store.read(a.id, 0, 1024 * 1024 + 1, a.revision), /Invalid byte range/);
    await writeFile(a.path, 'v 0 0 0\nv 2 0 0\nv 0 2 0\nf 1 2 3\n# revised');
    const next = await store.inspect('part.obj');
    assert.equal(next.id, a.id);
    assert.notEqual(next.revision, a.revision);
    assert.equal(store.selections.has(a.id), false);
    await assert.rejects(
      store.select({ artifactId: a.id, path: a.path, revision: a.revision, kind: 'object' }),
      /older/,
    );
    await assert.rejects(store.read(a.id, 0, 3, a.revision), /changed/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
test('MCAP indexed metadata, channels, counts, and nanosecond timestamps are preserved', async () => {
  const store = new ArtifactStore(await FileAccess.create([fixtures]));
  const a = await store.inspect('robot.mcap');
  assert.equal(a.warning, undefined);
  assert.equal(a.mcap?.indexed, true);
  assert.equal(a.mcap?.messageCount, '60');
  assert.equal(a.mcap?.topics.length, 3);
  assert.equal(a.mcap?.startTime, '1730000000000000000');
  assert.equal(a.mcap?.endTime, '1730000005900000000');
  assert.equal(a.mcap?.metadata[0].values.robot, 'demo-arm');
  await store.select({
    artifactId: a.id,
    path: a.path,
    revision: a.revision,
    kind: 'time',
    timestampNs: '1730000000000000001',
    channelId: a.mcap!.topics[0].id,
  });
  assert.equal(store.selections.get(a.id)?.timestampNs, '1730000000000000001');
  await assert.rejects(
    store.select({
      artifactId: a.id,
      path: a.path,
      revision: a.revision,
      kind: 'time',
      timestampNs: '999',
    }),
    /outside/,
  );
  const invalid = await store.inspect('invalid.mcap');
  assert.ok(invalid.warning);
  assert.equal(invalid.mcap, undefined);
  const file = await open(resolve(fixtures, 'robot.mcap'));
  try {
    let bytes = 0;
    const original = file.read.bind(file);
    const metered = new Proxy(file, {
      get(target, key) {
        if (key === 'read')
          return async (...args: any[]) => {
            bytes += args[2];
            return (original as any)(...args);
          };
        return Reflect.get(target, key);
      },
    });
    await inspectMcap(metered, (await file.stat()).size);
    assert.ok(bytes < (await file.stat()).size, 'indexed reader should skip message data');
  } finally {
    await file.close();
  }
});
test('the former standalone viewer flag fails without printing a URL', () => {
  const launched = spawnSync(process.execPath, [resolve('dist/server/index.js'), '--web'], {
    encoding: 'utf8',
    timeout: 3000,
  });
  assert.equal(launched.status, 1);
  assert.equal(launched.stdout, '');
  assert.match(launched.stderr, /Unknown option '--web'/);
});
test('real stdio MCP exposes tools, UI resource, byte reads, and shared selections', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist/server/index.js'), '--root', fixtures],
    stderr: 'pipe',
  });
  const client = new Client({ name: 'tesseract-integration-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    assert.equal(client.getServerVersion()?.name, 'tesseract');
    assert.equal(client.getServerVersion()?.title, 'Tesseract');
    const list = await client.listTools();
    assert.deepEqual(list.tools.find((t) => t.name === 'artifact_open')?._meta?.ui, {
      resourceUri: RESOURCE_URI,
    });
    const opened = await client.callTool({
      name: 'artifact_open',
      arguments: { path: 'bracket.glb' },
    });
    assert.ok(!opened.isError);
    const { artifact } = opened.structuredContent as any;
    assert.deepEqual(Object.keys(opened.structuredContent ?? {}), ['artifact']);
    assert.equal(artifact.format.id, 'glb');
    assert.equal(RESOURCE_URI, 'ui://tesseract/viewer.html');
    const { resources } = await client.listResources();
    assert.deepEqual(
      resources.map((resource) => resource.uri),
      [RESOURCE_URI],
    );
    const resource = await client.readResource({ uri: RESOURCE_URI });
    assert.match((resource.contents[0] as any).text, /<title>Tesseract<\/title>/);
    assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.deepEqual(resource.contents[0]._meta?.['openai/ui'], {
      availableDisplayModes: ['inline', 'fullscreen'],
    });
    await assert.rejects(
      client.readResource({ uri: 'ui://tesseract/viewer-unknown.html' }),
      /Resource not found/,
    );
    const read = await client.callTool({
      name: 'artifact_read',
      arguments: { artifactId: artifact.id, revision: artifact.revision, offset: 0, length: 4 },
    });
    assert.equal(Buffer.from((read.structuredContent as any).data, 'base64').toString(), 'glTF');
    const selection = {
      artifactId: artifact.id,
      revision: artifact.revision,
      path: artifact.path,
      kind: 'object',
      objectId: 'object-0',
      coordinates: [1, 2, 3],
    };
    const selected = await client.callTool({ name: 'artifact_select', arguments: selection });
    assert.ok(!selected.isError);
    const response = await client.callTool({
      name: 'artifact_get_selection',
      arguments: { artifactId: artifact.id },
    });
    assert.deepEqual((response.structuredContent as any).selection.coordinates, [1, 2, 3]);
    const blocked = await client.callTool({
      name: 'artifact_open',
      arguments: { path: '/etc/passwd' },
    });
    assert.equal(blocked.isError, true);
  } finally {
    await client.close();
  }
});

test('workspace replacement preserves file attributes, updates file statistics and protects hard links', async () => {
  const dir = await realpath(await mkdtemp(resolve(tmpdir(), 'tesseract-attributes-')));
  try {
    const path = resolve(dir, 'document.txt');
    await writeFile(path, 'original', { mode: 0o640 });
    const mac = process.platform === 'darwin';
    if (mac)
      assert.equal(
        spawnSync('/usr/bin/xattr', ['-w', 'user.tesseract.test', 'tag', path]).status,
        0,
      );
    const { stat, utimes, link } = await import('node:fs/promises');
    await utimes(path, new Date(), new Date(Date.now() - 60000));
    const before = await stat(path);
    const store = new ArtifactStore(await FileAccess.create([dir], [path]));
    const original = await store.inspect(path);
    const noop = await store.saveEditableFile(
      original.id,
      original.revision,
      Buffer.from('original'),
      true,
    );
    assert.equal(noop.artifact?.revision, original.revision);
    const bytes = Buffer.from('edited document');
    const saved = await store.saveEditableFile(original.id, original.revision, bytes, true);
    assert.ok(saved.artifact);
    const after = await stat(path);
    assert.equal(after.mode, before.mode);
    assert.equal(after.uid, before.uid);
    assert.equal(after.gid, before.gid);
    assert.equal(after.size, bytes.length);
    assert.ok(after.mtimeMs > before.mtimeMs);
    if (mac) {
      assert.equal(after.birthtimeMs, before.birthtimeMs);
      assert.equal(
        spawnSync('/usr/bin/xattr', ['-p', 'user.tesseract.test', path], {
          encoding: 'utf8',
        }).stdout.trim(),
        'tag',
      );
    }
    const alias = resolve(dir, 'alias.txt');
    await link(path, alias);
    const linked = await store.inspect(path);
    await assert.rejects(
      store.saveEditableFile(linked.id, linked.revision, Buffer.from('other'), true),
      /multiple hard links/,
    );
    assert.equal((await stat(alias)).ino, (await stat(path)).ino);
    assert.deepEqual(await readFile(path), bytes);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a complete 64 MiB replacement commits through packaged stdio only after the last verified chunk', async () => {
  const dir = await realpath(await mkdtemp(resolve(tmpdir(), 'tesseract-large-save-')));
  const path = resolve(dir, 'data.bin');
  const client = new Client({ name: 'save-test', version: '1.0.0' });
  try {
    await writeFile(path, Buffer.from([0, 1]));
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve('dist/server/index.js'), '--root', dir],
      }),
    );
    const open = await client.callTool({ name: 'artifact_open', arguments: { path } });
    const artifact = (open.structuredContent as { artifact: { id: string; revision: string } })
      .artifact;
    const identity = { artifactId: artifact.id, revision: artifact.revision };
    const grant = await client.callTool({
      name: 'artifact_grant_workspace_write',
      arguments: identity,
    });
    const { createHash, randomUUID } = await import('node:crypto');
    const { workspaceChunkSize, fileReplacementLimit } =
      await import('../src/shared/workspace-edit.js');
    const part = Buffer.alloc(workspaceChunkSize, 0x1);
    const hash = createHash('sha256');
    for (let i = 0; i < fileReplacementLimit; i += part.length) hash.update(part);
    const chunk = { id: randomUUID(), size: fileReplacementLimit, sha256: hash.digest('hex') };
    const save = (offset: number) =>
      client.callTool({
        name: 'artifact_save_workspace_file',
        arguments: {
          ...identity,
          token: grant.structuredContent?.token,
          data: part.toString('base64'),
          chunk: { ...chunk, offset },
        },
      });
    assert.equal((await save(part.length)).isError, true);
    for (let offset = 0; offset < fileReplacementLimit; offset += part.length) {
      const result = await save(offset);
      assert.ok(!result.isError);
      if (offset + part.length < fileReplacementLimit) {
        assert.equal(result.structuredContent?.received, offset + part.length);
        if (offset === 0) assert.equal((await save(0)).structuredContent?.received, part.length);
      } else
        assert.equal(
          (result.structuredContent?.artifact as { size: number }).size,
          fileReplacementLimit,
        );
      if (offset === fileReplacementLimit - 2 * part.length)
        assert.deepEqual(await readFile(path), Buffer.from([0, 1]));
    }
    assert.equal(
      createHash('sha256')
        .update(await readFile(path))
        .digest('hex'),
      chunk.sha256,
    );
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});
