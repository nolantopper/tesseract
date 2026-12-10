import { McapWriter } from '@mcap/core';
import { zipSync, strToU8, unzipSync } from 'fflate';
import { test, expect, type Page, type FrameLocator, type Locator } from '@playwright/test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { basename, resolve } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import {
  mkdtemp,
  copyFile,
  readFile,
  writeFile,
  mkdir,
  rm,
  open as openFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { build } from 'vite';
import { createMcpServer, RESOURCE_URI } from '../../src/server/mcp.js';
import { FileAccess } from '../../src/server/files.js';
import { ArtifactStore } from '../../src/server/store.js';
import {
  viewIdentity,
  type ModelAxesPlacement,
  type ViewAction,
  type ViewIdentity,
} from '../../src/shared/view.js';
import { editGltfScene } from '../../src/client/viewers/gltf-scene-edits.js';
import { editModelDescription } from '../../src/client/viewers/machine-model.js';
import { withTfliteDescriptionField } from '../tflite-fixture.js';

let client: Client, transport: StdioClientTransport, temp: string;
// The suite runs as Codex does. This second server is started the way the Claude package starts it.
let claudeClient: Client;
test.beforeAll(async () => {
  temp = await mkdtemp(resolve(realpathSync(tmpdir()), 'tesseract-browser-'));
  await copyFile(resolve('test/fixtures/artifacts/bracket.stl'), resolve(temp, 'refresh.stl'));
  await copyFile(resolve('test/fixtures/cameras.mcap'), resolve(temp, 'cameras.mcap'));
  await writeFile(
    resolve(temp, 'bundle.zip'),
    zipSync({ 'nested/readme.txt': strToU8('archive contents') }),
  );
  const models = {
    'bracket.stl': await readFile(resolve('test/fixtures/artifacts/bracket.stl')),
    'bench-vise.glb': await readFile(resolve('test/fixtures/artifacts/bench-vise.glb')),
  };
  await writeFile(
    resolve(temp, 'models.zip'),
    zipSync({ ...models, 'nested.zip': zipSync(models) }),
  );
  await copyFile(resolve('test/fixtures/simulation/usd-crate.usdc'), resolve(temp, 'scene.usdc'));
  await writeFile(
    resolve(temp, 'workcell.usdz'),
    zipSync(
      {
        'scene.usda': await readFile(resolve('test/fixtures/artifacts/simulation/workcell.usda')),
      },
      { level: 0 },
    ),
  );
  const simulationAssets = {
    'models/robot.urdf': Buffer.from(
      (await readFile(resolve('test/fixtures/artifacts/simulation/robot.urdf'), 'utf8')).replace(
        'meshes/tool.obj',
        '../meshes/tool.obj',
      ),
    ),
    'meshes/tool.obj': await readFile(
      resolve('test/fixtures/artifacts/simulation/meshes/tool.obj'),
    ),
    'scenes/workcell.usda': await readFile(
      resolve('test/fixtures/artifacts/simulation/workcell.usda'),
    ),
    'scenes/reference.usda': Buffer.from(
      '#usda 1.0\ndef Xform "Referenced_workcell" (\n prepend references = @../scenes/workcell.usda@\n)\n{\n}\n',
    ),
  };
  await writeFile(
    resolve(temp, 'simulation.zip'),
    zipSync({
      ...simulationAssets,
      'nested.zip': zipSync(simulationAssets),
    }),
  );
  await writeFile(
    resolve(temp, 'missing-assets.zip'),
    zipSync({ 'models/robot.urdf': simulationAssets['models/robot.urdf'] }),
  );
  const glbSource = await readFile(resolve('test/fixtures/artifacts/bracket.glb'));
  const jsonLength = glbSource.readUInt32LE(12);
  const gltf = JSON.parse(glbSource.subarray(20, 20 + jsonLength).toString());
  gltf.buffers[0].uri = 'geometry.bin';
  await mkdir(resolve(temp, 'linked-gltf'));
  await writeFile(resolve(temp, 'linked-gltf/scene.gltf'), JSON.stringify(gltf));
  await writeFile(resolve(temp, 'linked-gltf/geometry.bin'), glbSource.subarray(28 + jsonLength));
  await copyFile(
    resolve('node_modules/occt-import-js/test/testfiles/cax-if/io1-tu-203.stp'),
    resolve(temp, 'part.step'),
  );
  await copyFile(
    resolve('node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.igs'),
    resolve(temp, 'part.iges'),
  );
  const huge = await openFile(resolve(temp, 'large.glb'), 'w');
  await huge.write(Buffer.from('glTF'));
  await huge.truncate(129 * 1024 * 1024);
  await huge.close();
  const example = resolve(temp, 'example.html');
  const editableStl = resolve(temp, 'editable.stl');
  await writeFile(example, '\uFEFF<h1>Example</h1>\r\n');
  await copyFile(resolve('test/fixtures/artifacts/bracket.stl'), editableStl);
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      resolve('dist/server/index.js'),
      '--root',
      resolve('test/fixtures/artifacts'),
      '--root',
      temp,
      '--write-file',
      example,
      '--write-file',
      editableStl,
    ],
    stderr: 'pipe',
    env: process.env.TESSERACT_FFMPEG
      ? { TESSERACT_FFMPEG: process.env.TESSERACT_FFMPEG }
      : undefined,
  });
  client = new Client({ name: 'tesseract-browser-test', version: '1.0.0' });
  await client.connect(transport);
  claudeClient = new Client({ name: 'tesseract-browser-test-claude', version: '1.0.0' });
  await claudeClient.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        resolve('dist/server/index.js'),
        '--host',
        'claude',
        '--root',
        resolve('test/fixtures/artifacts'),
      ],
      stderr: 'pipe',
    }),
  );
});
test.afterAll(async () => {
  await client?.close();
  await claudeClient?.close();
  await rm(temp, { recursive: true, force: true });
});
async function open(page: Page, path: string, chatContext = false) {
  const result = await client.callTool({ name: 'artifact_open', arguments: { path } });
  expect(result.isError).toBeFalsy();
  const data = result.structuredContent as any;
  const frame = await openEmbedded(page, { input: { path }, result, chatContext });
  await expect(frame.locator('main')).toHaveAccessibleName(data.artifact.name);
  return data.artifact;
}
const readyModel = '.model-view[aria-busy="false"] canvas';
async function frontView(frame: FrameLocator) {
  const canvas = frame.locator(readyModel);
  await expect(canvas).toBeVisible();
  await canvas.press('1');
  return canvas;
}
async function selectModel(view: FrameLocator, heightFraction = 0.73) {
  const canvas = await frontView(view);
  const bounds = (await canvas.boundingBox())!;
  const position = { x: bounds.width / 2, y: bounds.height * heightFraction };
  await canvas.click({ position });
  await expect(canvas).toHaveAttribute('data-selected-part', /^object-/);
  return { canvas, position };
}

async function getSelection(artifactId: string) {
  const result = await client.callTool({
    name: 'artifact_get_selection',
    arguments: { artifactId },
  });
  expect(result.isError).toBeFalsy();
  return result.structuredContent?.selection;
}

async function pickVisiblePart(frame: FrameLocator, face = false) {
  const canvas = await frontView(frame);
  const bounds = (await canvas.boundingBox())!;
  for (const [x, y] of [
    [0.5, 0.5],
    [0.4, 0.5],
    [0.5, 0.65],
    [0.5, 0.6],
    [0.5, 0.35],
    [0.5, 0.7],
    [0.3, 0.5],
    [0.7, 0.5],
    [0.35, 0.7],
    [0.5, 0.8],
  ]) {
    const position = { x: bounds.width * x, y: bounds.height * y };
    await canvas.click({ position, modifiers: face ? ['Alt'] : [] });
    if (await canvas.getAttribute('data-selected-part')) return { canvas, position };
  }
  throw new Error('No model part was selectable.');
}

for (const [file, name] of [
  ['test/fixtures/artifacts/simulation/workcell.usda', 'workcell.usda'],
  ['test/fixtures/simulation/usd-crate.usdc', 'scene.usdc'],
  ['USDZ', 'workcell.usdz'],
  ['test/fixtures/simulation/sim-arm.urdf', 'arm.urdf'],
  ['test/fixtures/artifacts/simulation/world.sdf', 'world.sdf'],
  ['test/fixtures/artifacts/simulation/scene.xml', 'scene.mjcf'],
  ['test/fixtures/artifacts/simulation/meshes/triangle.dae', 'triangle.dae'],
]) {
  test(`simulation asset ${name} renders, navigates, and shares selected visual context`, async ({
    page,
  }) => {
    const source = file === 'USDZ' ? resolve(temp, name) : resolve(file);
    const input = { file: { name, resourceUri: `host-resource://${name}` } };
    const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
    expect(result.isError).toBeFalsy();
    const frame = await openEmbedded(page, {
      input,
      result,
      fileResource: {
        uri: input.file.resourceUri,
        mimeType: 'application/octet-stream',
        blob: await readFile(source, 'base64'),
      },
      chatContext: true,
      imageContext: true,
      contextLifecycle: true,
    });
    await expect(frame.locator(readyModel)).toBeVisible();
    await expect(frame.getByRole('alert')).toHaveCount(0);
    await expect(frame.getByText('Preview details', { exact: true })).toHaveCount(0);
    const { canvas, position } = await pickVisiblePart(frame);
    const id = await canvas.getAttribute('data-selected-part');
    await expect(page.locator('html')).not.toHaveAttribute('data-chat-context', /"viewId"/);
    await canvas.dblclick({ position });
    const identity = await readPanelReference(page, frame);
    const context = await getVisualContext(identity);
    expect(context).toMatchObject({
      imageMatchesSnapshot: true,
      snapshot: { context: { kind: 'model' }, selected: { objectId: id } },
    });
    expect(context.image).toBeTruthy();
    await expect(canvas).toHaveAttribute('data-chat-parts', id!);
    await canvas.press('0');
    await canvas.screenshot({ path: `test-results/simulation-${name}.png` });
    await page.getByRole('button', { name: 'Remove context', exact: true }).click();
    await expect(canvas).not.toHaveAttribute('data-chat-parts', /.+/);
    await expect(canvas).not.toHaveAttribute('data-selected-part', /.+/);
  });
}

test('Codex measures the thickness between two live face selections without changing the view', async ({
  page,
}) => {
  await mockSiteTools(page);
  const source = Buffer.from(
    '<sdf version="1.7"><world name="test"><model name="solid"><link name="link"><visual name="block"><geometry><box><size>0.12 0.08 0.04</size></box></geometry></visual></link></model></world></sdf>',
  );
  const frame = await openWritableFixture(page, 'block.sdf', source);
  const canvas = await frontView(frame);
  const measure = () => runSiteTool(frame, 'tesseract_measure_faces');
  expect(await measure()).toHaveProperty('error');
  const bounds = (await canvas.boundingBox())!;
  await canvas.click({
    position: { x: bounds.width * 0.48, y: bounds.height * 0.5 },
    modifiers: ['Alt'],
  });
  const first = await canvas.getAttribute('data-selected-part');
  expect(await measure()).toHaveProperty('error');
  await canvas.press('3');
  await canvas.click({
    position: { x: bounds.width * 0.47, y: bounds.height * 0.5 },
    modifiers: ['Alt', 'Shift'],
  });
  const second = await canvas.getAttribute('data-selected-part');
  expect(second).not.toBe(first);
  const before = await canvas.screenshot();
  const result = (await measure()) as { measurement: { distance: number; worldDelta: number[] } };
  expect(result).toMatchObject({
    measurement: {
      method: 'minimum_surface_distance',
      unit: 'm',
      faces: [{ id: first }, { id: second }],
    },
  });
  expect(result.measurement.distance).toBeCloseTo(0.08, 7);
  expect(result.measurement.worldDelta[2]).toBeCloseTo(-0.08, 7);
  expect((await canvas.screenshot()).equals(before)).toBe(true);
});

test('IFC faces share distinct context on the same part and clear independently', async ({
  page,
}) => {
  const name = 'block.ifc';
  const input = { file: { name, resourceUri: `host-resource://${name}` } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    fileResource: {
      uri: input.file.resourceUri,
      mimeType: 'application/octet-stream',
      blob: await readFile(resolve('test/fixtures/geometry/block.ifc'), 'base64'),
    },
    chatContext: true,
    imageContext: true,
    contextLifecycle: true,
    theme: 'dark',
    styles: {
      variables: {
        '--color-background-primary': '#181819',
        '--color-background-secondary': '#343434',
      },
    },
  });
  await expect(frame.getByRole('button', { name: 'Faces', exact: true })).toHaveCount(0);
  const { canvas, position } = await pickVisiblePart(frame, true);
  const front = (await canvas.getAttribute('data-selected-part'))!;
  expect(front).toMatch(/^object-\d+\/planar\/\d+$/);
  await expect(frame.getByRole('group', { name: 'View cube' })).toHaveCount(0);
  const viewport = (await frame.getByRole('region', { name: 'Artifact preview' }).boundingBox())!;
  await expect(frame.getByRole('group', { name: '3D view controls' })).toHaveCount(0);
  const scene = (await canvas.boundingBox())!;
  expect(scene.x).toBe(viewport.x);
  expect(scene.width).toBe(viewport.width);
  expect(scene.y).toBe(viewport.y);
  expect(scene.y + scene.height).toBeCloseTo(viewport.y + viewport.height, 0);
  const background = await page.evaluate(
    async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const sample = document.createElement('canvas').getContext('2d')!;
      sample.drawImage(image, 0, 0);
      return [...sample.getImageData(8, 8, 1, 1).data];
    },
    (await canvas.screenshot()).toString('base64'),
  );
  expect(background).toEqual([24, 24, 25, 255]);
  await expect(canvas).toHaveCSS('outline-style', 'none');
  await canvas.press('ArrowRight');
  await expect(canvas).toHaveCSS('outline-style', 'solid');
  await expect(page.locator('html')).not.toHaveAttribute('data-chat-context', /"viewId"/);
  await canvas.dblclick({ position, modifiers: ['Alt'] });
  await expect(canvas).toHaveCSS('outline-style', 'none');
  const identity = await readPanelReference(page, frame);
  await expect(canvas).toHaveAttribute('data-chat-parts', front);
  expect(await getVisualContext(identity)).toMatchObject({
    imageMatchesSnapshot: true,
    snapshot: {
      selected: { face: { kind: 'planar', triangleCount: 2, normal: expect.any(Array) } },
    },
  });
  await canvas.press('5');
  const size = (await canvas.boundingBox())!;
  const topPosition = { x: size.width / 2, y: size.height / 2 };
  await canvas.click({ position: topPosition, modifiers: ['Alt'] });
  const top = (await canvas.getAttribute('data-selected-part'))!;
  expect(top.split('/')[0]).toEqual(front.split('/')[0]);
  expect(top).not.toEqual(front);
  await canvas.dblclick({ position: topPosition, modifiers: ['Alt'] });
  await expect(canvas).toHaveAttribute('data-chat-parts', `${front} ${top}`);
  await expect
    .poll(async () => (await getView(identity))?.snapshot)
    .toMatchObject({
      selected: {
        parts: [
          { objectId: front.split('/')[0], face: { index: Number(front.split('/')[2]) } },
          { objectId: top.split('/')[0], face: { index: Number(top.split('/')[2]) } },
        ],
      },
    });
  await changeView(identity, { kind: 'measure_faces' });
  expect(await getView(identity)).toMatchObject({
    lastResult: { measurement: { distance: 0, faces: [{ id: front }, { id: top }] } },
  });
  await canvas.screenshot({ path: 'test-results/ifc-faces.png' });
  await canvas.dblclick({ position: topPosition, modifiers: ['Alt'] });
  await expect(canvas).toHaveAttribute('data-chat-parts', front);
  await page.getByRole('button', { name: 'Remove context', exact: true }).click();
  await expect(canvas).not.toHaveAttribute('data-chat-parts', /.+/);
});

test('dragging a URDF link poses its joint and keeps chat synchronized', async ({ page }) => {
  await page.setViewportSize({ width: 460, height: 640 });
  const name = 'arm.urdf';
  const input = { file: { name, resourceUri: `host-resource://${name}` } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    fileResource: {
      uri: input.file.resourceUri,
      mimeType: 'application/octet-stream',
      blob: await readFile(resolve('test/fixtures/simulation/sim-arm.urdf'), 'base64'),
    },
    chatContext: true,
    imageContext: true,
    contextLifecycle: true,
  });
  const { canvas } = await pickVisiblePart(frame);
  await expect(frame.getByRole('slider')).toHaveCount(0);
  await expect(canvas).toHaveAttribute('aria-keyshortcuts', /PageDown/);
  const bounds = (await canvas.boundingBox())!;
  let position = { x: bounds.width * 0.56, y: 0 };
  for (const y of [0.41, 0.43, 0.39, 0.45, 0.37]) {
    position = { x: bounds.width * 0.56, y: bounds.height * y };
    await canvas.click({ position });
    if ((await canvas.getAttribute('data-selected-part')) === 'object-2') break;
  }
  await expect(canvas).toHaveAttribute('data-selected-part', 'object-2');
  await canvas.dblclick({ position });
  const identity = await readPanelReference(page, frame);
  const readPose = async () => {
    const snapshot = (await getView(identity))?.snapshot as {
      context?: { joints?: { value: number }[] };
    };
    return snapshot.context?.joints?.[1]?.value ?? 0;
  };
  expect((await getView(identity))?.snapshot).toMatchObject({
    context: {
      joints: [
        { id: 'joint-0', name: 'Base joint', value: 0, unit: 'rad' },
        { id: 'joint-1', name: 'Elbow joint', value: 0, unit: 'rad' },
      ],
    },
  });
  const screenshot = () => canvas.screenshot({ style: 'canvas { outline: none !important; }' });
  const home = await screenshot();
  const x = bounds.x + position.x;
  const y = bounds.y + position.y;
  await page.mouse.move(x, y);
  await expect(canvas).toHaveCSS('cursor', 'grab');
  await page.mouse.down();
  await page.mouse.move(x, y + 44, { steps: 10 });
  await expect(canvas).toHaveCSS('cursor', 'grabbing');
  await page.mouse.up();
  await expect.poll(readPose).toBeGreaterThan(0.1);
  expect(await screenshot()).not.toEqual(home);
  await expect(canvas).toHaveAttribute('data-chat-parts', 'object-2');

  await canvas.press('r');
  await expect.poll(readPose).toBe(0);
  expect(await screenshot()).toEqual(home);
  await canvas.press('ArrowRight');
  await expect.poll(readPose).toBeCloseTo(Math.PI / 36);
  const beforeOrbit = await screenshot();
  await page.mouse.move(bounds.x + 20, bounds.y + 20);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 75, bounds.y + 53, { steps: 6 });
  await page.mouse.up();
  expect(await screenshot()).not.toEqual(beforeOrbit);
  expect(await readPose()).toBeCloseTo(Math.PI / 36);

  await changeView(identity, { kind: 'set_joint', jointId: 'joint-1', value: Math.PI / 4 });
  await expect
    .poll(async () => (await getView(identity))?.snapshot)
    .toMatchObject({
      context: { joints: [expect.any(Object), { id: 'joint-1', value: Math.PI / 4 }] },
    });
  await frame.locator('.model-view').screenshot({ path: 'test-results/posed-urdf.png' });
});

test('simulation folder and ZIP imports resolve meshes, layer references and external glTF buffers', async ({
  page,
}) => {
  test.slow();
  const paths = [
    { path: resolve('test/fixtures/artifacts/simulation'), entry: 'robot.urdf' },
    { path: resolve(temp, 'simulation.zip'), entry: 'models/robot.urdf' },
    { path: resolve(temp, 'simulation.zip'), entry: 'scenes/reference.usda' },
    { path: resolve(temp, 'linked-gltf'), entry: 'scene.gltf' },
  ];
  for (const { path, entry } of paths) {
    const result = await client.callTool({ name: 'artifact_open', arguments: { path } });
    const frame = await openEmbedded(page, {
      input: { path },
      result,
      chatContext: true,
      imageContext: true,
    });
    await frame.getByRole('searchbox', { name: 'Filter entries' }).fill(entry);
    await frame.getByRole('button', { name: entry, exact: true }).click();
    await expect(frame.locator(readyModel)).toBeVisible();
    await expect(frame.getByRole('alert')).toHaveCount(0);
    const { canvas, position } = await pickVisiblePart(frame);
    await canvas.dblclick({ position });
    const identity = await readPanelReference(page, frame);
    expect((await getVisualContext(identity)).image).toBeTruthy();
  }
});

test('breadcrumbs return from models, filtered paths, and nested archives', async ({ page }) => {
  const frame = page.frameLocator('#app');
  await open(page, resolve(temp, 'simulation.zip'));
  const filter = frame.getByRole('searchbox', { name: 'Filter entries' });
  await filter.fill('models/robot.urdf');
  await frame.getByRole('button', { name: 'models/robot.urdf', exact: true }).click();
  await expect(frame.locator(readyModel)).toBeVisible();
  const nav = frame.getByRole('navigation', { name: 'Folder location' });
  await expect(nav).toContainText('robot.urdf');
  await nav.getByRole('button', { name: 'models', exact: true }).click();
  await expect(frame.getByLabel('3D model viewport')).toHaveCount(0);
  await expect(frame.getByRole('button', { name: 'robot.urdf', exact: true })).toBeFocused();
  await nav.getByRole('button', { name: 'simulation.zip', exact: true }).click();
  await frame.getByRole('button', { name: 'nested.zip', exact: true }).click();
  await expect(frame.getByRole('navigation', { name: 'Folder location' })).toContainText(
    'nested.zip',
  );
  const innerFiles = frame.getByRole('complementary', { name: 'Files' }).last();
  await innerFiles.getByRole('searchbox', { name: 'Filter entries' }).fill('scenes/workcell.usda');
  await innerFiles.getByRole('button', { name: 'scenes/workcell.usda', exact: true }).click();
  await expect(frame.locator(readyModel)).toBeVisible();
  const nestedNav = frame.getByRole('navigation', { name: 'Folder location' });
  await expect(nestedNav).toContainText('nested.zip');
  await nestedNav.getByRole('button', { name: 'simulation.zip', exact: true }).click();
  await expect(frame.getByLabel('3D model viewport')).toHaveCount(0);
  await expect(frame.getByRole('button', { name: 'nested.zip', exact: true })).toBeFocused();
  await expect(frame.getByRole('navigation', { name: 'Folder location' })).toContainText(
    'simulation.zip',
  );
});

test('a replacement for an archive member previews with its original companion files', async ({
  page,
}) => {
  await mockSiteTools(page);
  const path = resolve(temp, 'simulation.zip');
  const original = await readFile(path);
  const source = unzipSync(original)['models/robot.urdf'];
  const replacement = Buffer.from(
    Buffer.from(source).toString().replace('tool_mesh', 'updated_mesh'),
  );
  const result = await client.callTool({ name: 'artifact_open', arguments: { path } });
  const frame = await openEmbedded(page, { input: { path }, result, download: true });
  const change = (action: ViewAction) => runSiteTool(frame, 'tesseract_change_view', { action });
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  await expect.poll(read).toMatchObject({ snapshot: { container: { kind: 'archive' } } });
  expect(await change({ kind: 'container_view', open: 'models/robot.urdf' })).toHaveProperty(
    'message',
  );
  await expect(frame.locator(readyModel)).toBeVisible();
  const identity = (await read()) as Pick<ViewIdentity, 'artifactId' | 'revision'>;
  expect(
    await runPreviewTool(frame, 'tesseract_stage_file_replacement', {
      artifactId: identity.artifactId,
      revision: identity.revision,
      replacement: { base64: replacement.toString('base64') },
    }),
  ).toMatchObject({ status: 'staged' });
  await expect.poll(read).toMatchObject({
    editing: { draft: 'ready' },
    snapshot: {
      context: {
        kind: 'model',
        objects: expect.arrayContaining([
          expect.objectContaining({ name: expect.stringContaining('updated_mesh') }),
        ]),
      },
    },
  });
  await finishPreviewEdit(frame, 'copy');
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-download', /robot\.urdf/);
  const contents = JSON.parse((await host.getAttribute('data-download'))!);
  expect(contents[0].resource.blob).toBe(replacement.toString('base64'));
  expect(await readFile(path)).toEqual(original);
});

test('missing simulation dependencies fail clearly and another asset still opens', async ({
  page,
}) => {
  const frame = page.frameLocator('#app');
  await open(page, resolve(temp, 'missing-assets.zip'));
  await frame.getByRole('searchbox', { name: 'Filter entries' }).fill('robot.urdf');
  await frame.getByRole('button', { name: 'models/robot.urdf', exact: true }).click();
  await expect(frame.getByRole('alert')).toContainText(/Missing|missing/);
  await open(page, 'simulation/workcell.usda');
  await expect(frame.locator(readyModel)).toBeVisible();
  await expect(frame.getByRole('alert')).toHaveCount(0);
});

test('native workspace robot handoff resolves linked meshes without expanding file access', async ({
  page,
}) => {
  const source = resolve('test/fixtures/artifacts/simulation/robot.urdf');
  const input = { file: { name: 'robot.urdf', resourceUri: 'host-resource://robot.urdf' } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    boundFilePath: source,
    chatContext: true,
    imageContext: true,
  });
  await expect(frame.locator(readyModel)).toBeVisible();
  await expect(frame.getByRole('alert')).toHaveCount(0);
  const { canvas, position } = await pickVisiblePart(frame);
  await canvas.dblclick({ position });
  const identity = await readPanelReference(page, frame);
  const view = await getVisualContext(identity);
  expect(view.snapshot.context.objects.length).toBe(3);
  expect(view.image).toBeTruthy();
});
test('STL, GLB, OBJ, and PLY render, orbit, and return object selection to MCP', async ({
  page,
}) => {
  const frame = page.frameLocator('#app');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  for (const path of ['bracket.stl', 'bracket.glb', 'bracket.obj', 'pyramid.ply']) {
    const artifact = await open(page, path);
    await selectModel(frame, path.endsWith('.ply') ? 0.5 : 0.73);
    await expect
      .poll(() => getSelection(artifact.id))
      .toMatchObject({
        kind: 'object',
        revision: artifact.revision,
        coordinates: [expect.any(Number), expect.any(Number), expect.any(Number)],
      });
    await page.mouse.move(600, 350);
    await page.mouse.down();
    await page.mouse.move(650, 390);
    await page.mouse.up();
    await page.mouse.wheel(0, 120);
    const canvas = frame.getByLabel('3D model viewport');
    await expect(canvas).toHaveAttribute('data-selected-part', /^object-/);
    await canvas.click({ position: { x: 8, y: 8 } });
    await expect(canvas).not.toHaveAttribute('data-selected-part', /.+/);
    await expect.poll(() => getSelection(artifact.id)).toBeNull();
  }
  expect(errors).toEqual([]);
  await page.screenshot({ path: 'test-results/model.png' });
});
test('keyboard camera views and orbit work without opening a toolbar', async ({ page }) => {
  const frame = page.frameLocator('#app');
  const artifact = await open(page, 'bracket.stl');
  const args = { artifactId: artifact.id };
  const before = await client.callTool({ name: 'artifact_get_selection', arguments: args });
  for (const name of [
    'Open artifact',
    'Refresh artifact',
    'Fit to view',
    'Perspective',
    'Wireframe',
    'Objects',
  ]) {
    await expect(frame.getByRole('button', { name, exact: true })).toHaveCount(0);
  }
  const canvas = await frontView(frame);
  const screenshot = () => canvas.screenshot({ style: 'canvas { outline: none !important; }' });
  const front = await screenshot();
  await canvas.press('5');
  expect(await screenshot()).not.toEqual(front);
  await canvas.press('1');
  expect(await screenshot()).toEqual(front);
  const beforeOrbit = await screenshot();
  await page.mouse.move(600, 350);
  await page.mouse.down();
  await page.mouse.move(720, 405, { steps: 5 });
  await page.mouse.up();
  expect(await screenshot()).not.toEqual(beforeOrbit);
  const after = await client.callTool({ name: 'artifact_get_selection', arguments: args });
  expect(after.structuredContent).toEqual(before.structuredContent);
});
test('MCAP topics and timeline selection round-trip at nanosecond precision', async ({ page }) => {
  const frame = page.frameLocator('#app');
  const artifact = await open(page, 'robot.mcap', true);
  await expect(frame.locator('.recording-summary')).toHaveCount(0);
  const slider = frame.getByRole('slider', { name: 'Recording timeline' });
  await slider.fill('5000');
  await slider.dispatchEvent('change');
  await expect
    .poll(() => getSelection(artifact.id))
    .toMatchObject({
      timestampNs: '1730000002950000000',
    });
  await frame.getByText('+2.950 s', { exact: true }).dblclick();
  const identity = await readPanelReference(page, frame);
  expect((await getView(identity))?.snapshot).toMatchObject({
    selected: { timestampNs: '1730000002950000000' },
  });
  const temperature = frame.getByRole('button', { name: '/telemetry/temperature', exact: true });
  await temperature.press('Space');
  await expect(temperature).toHaveAttribute('aria-pressed', 'true');
  const joints = frame.getByRole('row').filter({ hasText: '/joint_states' });
  await joints
    .getByRole('cell')
    .last()
    .click({ position: { x: 3, y: 3 } });
  await expect(joints.getByRole('button')).toHaveAttribute('aria-pressed', 'true');
  await expect(temperature).toHaveAttribute('aria-pressed', 'false');
  await joints.getByRole('button').click();
  await expect(
    frame
      .getByRole('region', { name: '/joint_states graph' })
      .locator(':scope > .preview-pane-title'),
  ).toHaveText('/joint_states');
  await expect(joints.getByRole('button')).toHaveAttribute('aria-pressed', 'true');
  await expect(frame.getByText('Recording metadata', { exact: true })).toHaveCount(0);
  await expect(frame.getByRole('button', { name: 'Decoded message preview' })).toHaveCount(0);
  await page.screenshot({ path: 'test-results/mcap.png' });
});
test('images, videos, text, and fallback open in the shared interface', async ({ page }) => {
  await mockSiteTools(page);
  const frame = page.frameLocator('#app');
  await page.setViewportSize({ width: 390, height: 820 });
  await open(page, 'diagram.svg');
  const image = frame.getByRole('img', { name: 'diagram.svg' });
  await expect(image).toBeVisible();
  expect(await image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(800);
  await expect(frame.getByRole('group', { name: 'Image controls' })).toHaveCount(0);
  await page.screenshot({ path: 'test-results/image-narrow.png' });
  expect(
    await runSiteTool(frame, 'tesseract_change_view', {
      action: { kind: 'image_view', zoom: 'in' },
    }),
  ).toHaveProperty('message');
  await expect
    .poll(() => runSiteTool(frame, 'tesseract_read_view'))
    .toMatchObject({
      snapshot: { context: { kind: 'image', sizing: 'custom' } },
    });
  expect(
    await runSiteTool(frame, 'tesseract_change_view', {
      action: { kind: 'image_view', zoom: 'actual', pan: { x: 0.5, y: 0 } },
    }),
  ).toHaveProperty('message');
  await expect.poll(() => image.evaluate((node) => node.getBoundingClientRect().width)).toBe(800);
  await expect
    .poll(() => frame.locator('.image-scroll').evaluate((node) => node.scrollLeft))
    .toBeGreaterThan(0);
  expect(
    await runSiteTool(frame, 'tesseract_change_view', {
      action: { kind: 'image_view', zoom: 'fit' },
    }),
  ).toHaveProperty('message');
  await expect
    .poll(() => runSiteTool(frame, 'tesseract_read_view'))
    .toMatchObject({
      snapshot: { context: { sizing: 'fit' } },
    });
  await open(page, 'video.mp4');
  const video = frame.locator('video');
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThan(0);
  await video.evaluate((v: HTMLVideoElement) => {
    v.muted = true;
    return v.play();
  });
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(0);
  await open(page, 'telemetry.json');
  await expect(frame.locator('pre')).toContainText('base_link');
  await page.screenshot({ path: 'test-results/text-narrow.png' });
  await open(page, 'unsupported.step');
  await expect(frame.getByRole('alert')).toBeVisible();
});
test('malformed and oversized files fail gracefully and another file still opens', async ({
  page,
}) => {
  const frame = page.frameLocator('#app');
  await open(page, 'invalid.stl');
  await expect(frame.getByRole('alert')).toBeVisible();
  await open(page, 'invalid.mcap');
  await expect(frame.getByRole('alert')).toBeVisible();
  await open(page, resolve(temp, 'large.glb'));
  await expect(frame.getByRole('alert')).toContainText('128 MiB');
  await open(page, 'telemetry.json');
  await expect(frame.locator('pre')).toContainText('base_link');
});
test('a replayed artifact opens with a fresh MCP server', async ({ page }) => {
  const previous = new Client({ name: 'tesseract-previous-session', version: '1.0.0' });
  await previous.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve('dist/server/index.js'), '--root', resolve('test/fixtures/artifacts')],
      stderr: 'pipe',
    }),
  );
  const input = { path: 'bracket.glb' };
  let result: Awaited<ReturnType<Client['callTool']>>;
  try {
    result = await previous.callTool({ name: 'artifact_open', arguments: input });
    expect(result.isError).toBeFalsy();
  } finally {
    await previous.close();
  }

  const frame = await openEmbedded(page, { input, result });
  await expect(frame.locator(readyModel)).toBeVisible();
  await expect(frame.getByRole('alert')).toHaveCount(0);
  await selectModel(frame);
  const current = await client.callTool({ name: 'artifact_get_selection' });
  expect(current.structuredContent?.selection).toMatchObject({ kind: 'object' });
});

test('file edits refresh without remounting unchanged models or preserving stale selections', async ({
  page,
}) => {
  const frame = page.frameLocator('#app');
  const artifact = await open(page, resolve(temp, 'refresh.stl'));
  await selectModel(frame);
  await expect
    .poll(
      async () =>
        (
          await client.callTool({
            name: 'artifact_get_selection',
            arguments: { artifactId: artifact.id },
          })
        ).structuredContent,
    )
    .not.toEqual({ selection: null });
  await writeFile(resolve(temp, 'refresh.stl'), 'broken after edit');
  await expect(frame.getByRole('alert')).toBeVisible({ timeout: 10000 });
  const selection = await client.callTool({
    name: 'artifact_get_selection',
    arguments: { artifactId: artifact.id },
  });
  expect((selection.structuredContent as any).selection).toBeNull();
});
const boundPaths = new WeakMap<Page, string | undefined>();

async function openEmbedded(
  page: Page,
  fixture: {
    input: Record<string, unknown>;
    result: Awaited<ReturnType<Client['callTool']>>;
    fileResource?: { uri: string; mimeType: string; blob: string };
    boundFilePath?: string;
    theme?: 'light' | 'dark';
    styles?: { variables: Record<string, string> };
    chatContext?: boolean;
    imageContext?: boolean;
    contextLifecycle?: boolean;
    contextUpdateDelayMs?: number;
    download?: boolean;
    fullscreen?: boolean;
    browserFullscreen?: boolean;
    writeFile?: boolean;
    resourceUpdates?: boolean;
    rejectFullscreen?: boolean;
    displayMode?: 'inline' | 'fullscreen';
    hostDisplayModes?: Array<'inline' | 'fullscreen'>;
  },
  mcp = client,
) {
  const resource = await mcp.readResource({ uri: RESOURCE_URI });
  const output = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      lib: { entry: resolve('test/browser/host.ts'), name: 'TestHost', formats: ['iife'] },
    },
  });
  const bundle = (Array.isArray(output) ? output[0] : output) as any;
  const code = bundle.output[0].code;
  if (!boundPaths.has(page)) {
    await page.exposeFunction('callMcp', (params: Parameters<Client['callTool']>[0]) => {
      const path = boundPaths.get(page);
      return mcp.callTool(path ? { ...params, _meta: { 'openai/resource': { path } } } : params);
    });
  }
  boundPaths.set(page, fixture.boundFilePath);
  await page.unroute('https://tesseract.test/**');
  await page.route('https://tesseract.test/**', async (route) => {
    if (new URL(route.request().url()).pathname === '/fixture')
      await route.fulfill({
        json: {
          ...fixture,
          displayModes: (
            resource.contents[0]._meta?.['openai/ui'] as { availableDisplayModes?: string[] }
          )?.availableDisplayModes,
          html: (resource.contents[0] as any).text,
        },
      });
    else
      await route.fulfill({
        contentType: 'text/html',
        body: `<html><body><script>${code}</script></body></html>`,
      });
  });
  await page.goto('https://tesseract.test/');
  return page.frameLocator('#app');
}

test('opens an explicitly writable HTML file directly and autosaves to the original path', async ({
  page,
}) => {
  await mockSiteTools(page);
  const path = resolve(temp, 'example.html');
  const input = { path, editText: true };
  const readOnly = await client.callTool({ name: 'artifact_open', arguments: { path } });
  expect(readOnly.isError).toBeFalsy();
  expect(readOnly.structuredContent).not.toHaveProperty('editText');
  const sibling = resolve(temp, 'sibling.html');
  await writeFile(sibling, '<h1>Read only</h1>');
  const denied = await client.callTool({
    name: 'artifact_open',
    arguments: { ...input, path: sibling },
  });
  expect(denied.isError).toBe(true);
  expect(denied.content).toContainEqual({
    type: 'text',
    text: 'This file has not been configured for direct editing.',
  });

  const result = await client.callTool({ name: 'artifact_open', arguments: input });
  expect(result.isError).toBeFalsy();
  const frame = await openEmbedded(page, { input, result });
  const editor = frame.getByRole('textbox', { name: 'File text' });
  await expect(editor).toHaveValue('<h1>Example</h1>\n');
  await editor.fill('<h1>Edited in Tesseract</h1>\n');
  await expect.poll(() => readFile(path, 'utf8')).toBe('\uFEFF<h1>Edited in Tesseract</h1>\r\n');

  const edited = (await runSiteTool(frame, 'tesseract_read_view')) as ViewIdentity;
  expect(
    await runSiteTool(frame, 'tesseract_stage_file_replacement', {
      artifactId: edited.artifactId,
      revision: edited.revision,
      replacement: { base64: Buffer.from('<h1>Edited by Codex</h1>\n').toString('base64') },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });
  await expect.poll(() => readFile(path, 'utf8')).toBe('<h1>Edited by Codex</h1>\n');
  await expect(editor).toHaveValue('<h1>Edited by Codex</h1>\n');
  await expect(frame.getByRole('group', { name: 'Review file edit' })).toHaveCount(0);

  await editor.fill('<h1>Unsaved draft</h1>\n');
  await writeFile(path, '<h1>Edited elsewhere</h1>\n');
  await expect(frame.getByText('The file changed. Your edits are still here.')).toBeVisible();
  await expect(editor).toHaveValue('<h1>Unsaved draft</h1>\n');
  expect(await readFile(path, 'utf8')).toBe('<h1>Edited elsewhere</h1>\n');
});

test('a configured STL opens directly and autosaves a replacement in the same preview', async ({
  page,
}) => {
  await mockSiteTools(page);
  const path = resolve(temp, 'editable.stl');
  const original = await readFile(path);
  const replacement = Buffer.from(original);
  for (let offset = 84; offset < replacement.length; offset += 50) {
    for (const corner of [12, 24, 36]) {
      const x = offset + corner;
      replacement.writeFloatLE(replacement.readFloatLE(x) + 1, x);
    }
  }
  const replacementPath = resolve(temp, 'replacement.stl');
  await writeFile(replacementPath, replacement);
  const denied = await client.callTool({
    name: 'artifact_open',
    arguments: { path: replacementPath, editFile: true },
  });
  expect(denied.isError).toBe(true);

  const input = { path, editFile: true };
  const result = await client.callTool({ name: 'artifact_open', arguments: input });
  expect(result.structuredContent).toMatchObject({ editFile: true });
  const frame = await openEmbedded(page, { input, result });
  await expect(frame.locator(readyModel)).toBeVisible();
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  const before = (await read()) as ViewIdentity;
  expect(before).toMatchObject({ editing: { canSave: true } });
  expect(
    await runSiteTool(frame, 'tesseract_stage_file_replacement', {
      artifactId: before.artifactId,
      revision: before.revision,
      replacement: { path: replacementPath },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });
  await expect
    .poll(
      async () => {
        const state = (await read()) as ViewIdentity & {
          path: string;
          editing: { draft?: string; canSave: boolean; saveError?: unknown };
        };
        return {
          path: state.path,
          artifactId: state.artifactId,
          revisionChanged: state.revision !== before.revision,
          draft: state.editing.draft,
          canSave: state.editing.canSave,
          saveError: state.editing.saveError,
        };
      },
      { timeout: 15_000 },
    )
    .toMatchObject({
      path,
      artifactId: before.artifactId,
      revisionChanged: true,
      draft: undefined,
      canSave: true,
      saveError: undefined,
    });
  expect((await readFile(path)).equals(replacement)).toBe(true);
  await expect(frame.locator(readyModel)).toBeVisible();
  await expect(frame.getByText('Unsaved edit', { exact: true })).toHaveCount(0);
});

test('an explicit edit to a GLB preview grants access to that file and autosaves in place', async ({
  page,
}) => {
  await mockSiteTools(page);
  const path = resolve(temp, 'workspace.glb');
  const original = await readFile(resolve('test/fixtures/artifacts/bench-vise.glb'));
  const replacement = new Uint8Array(
    editGltfScene(Uint8Array.from(original).buffer, 'glb', [
      { kind: 'set_color', node: 1, primitive: 0, color: '#009900' },
    ]),
  );
  const replacementPath = resolve(temp, 'replacement.glb');
  await writeFile(path, original);
  await writeFile(replacementPath, replacement);
  const input = { path };
  const result = await client.callTool({ name: 'artifact_open', arguments: input });
  const frame = await openEmbedded(page, { input, result });
  await expect(frame.locator(readyModel)).toBeVisible();
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  const before = (await read()) as ViewIdentity;
  expect(before).toMatchObject({ editing: { canSave: false } });
  expect(
    await runSiteTool(frame, 'tesseract_stage_file_replacement', {
      artifactId: before.artifactId,
      revision: before.revision,
      replacement: { path: replacementPath },
      saveToOriginal: true,
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });
  await expect
    .poll(async () => (await readFile(path)).equals(replacement), { timeout: 15_000 })
    .toBe(true);
  await expect.poll(read).toMatchObject({
    path,
    artifactId: before.artifactId,
    editing: { draft: undefined, canSave: false },
  });
  await expect(frame.locator(readyModel)).toBeVisible();
  await expect(frame.getByText('Unsaved edit', { exact: true })).toHaveCount(0);
});

test('an edit to a read-only native HTML preview autosaves its workspace file', async ({
  page,
}) => {
  await mockSiteTools(page);
  const name = 'native-preview.html';
  const path = resolve(temp, name);
  const original = '<h1>Original title</h1>\n';
  await writeFile(path, original);
  const input = { file: { name, resourceUri: `host-resource://${name}` } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    boundFilePath: path,
    fileResource: {
      uri: input.file.resourceUri,
      mimeType: 'text/html',
      blob: Buffer.from(original).toString('base64'),
    },
  });
  await expect(frame.locator('main')).toHaveAccessibleName(name);
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  const before = (await read()) as ViewIdentity;
  expect(before).toMatchObject({ path, editing: { canSave: false } });
  expect(
    await runSiteTool(frame, 'tesseract_stage_fast_edit', {
      artifactId: before.artifactId,
      revision: before.revision,
      action: { kind: 'replace_text', find: 'Original title', text: 'Edited title' },
      saveToOriginal: true,
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });
  await expect.poll(() => readFile(path, 'utf8')).toBe('<h1>Edited title</h1>\n');
  await expect.poll(read).toMatchObject({
    path,
    artifactId: before.artifactId,
    editing: { draft: undefined, canSave: false },
  });
});

test('fullscreen enters, exits, and resizes on a capable host without losing selection', async ({
  page,
}) => {
  const input = { file: { name: 'bench-vise.glb', resourceUri: 'host-resource://bench-vise.glb' } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    fullscreen: true,
    boundFilePath: resolve('test/fixtures/artifacts/bench-vise.glb'),
  });
  await expect(page.locator('html')).toHaveAttribute(
    'data-app-display-modes',
    '["inline","fullscreen"]',
  );
  const { canvas } = await pickVisiblePart(frame);
  const selected = await canvas.getAttribute('data-selected-part');
  const original = await canvas.elementHandle();
  const before = (await canvas.boundingBox())!;
  await frame.getByRole('button', { name: 'Enter fullscreen', exact: true }).click();
  await expect(frame.getByRole('button', { name: 'Exit fullscreen', exact: true })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-display-mode', 'fullscreen');
  expect((await canvas.boundingBox())!.width).toBeGreaterThan(before.width + 100);
  await expect(canvas).toHaveAttribute('data-selected-part', selected!);
  expect(await original?.evaluate((node) => node.isConnected)).toBe(true);
  await canvas.screenshot({ path: 'test-results/fullscreen-scene.png' });
  await frame.getByRole('button', { name: 'Exit fullscreen', exact: true }).click();
  await expect(frame.getByRole('button', { name: 'Enter fullscreen', exact: true })).toBeVisible();
  await canvas.press('f');
  await expect(page.locator('html')).toHaveAttribute('data-display-mode', 'fullscreen');
  await canvas.press('Escape');
  await expect(page.locator('html')).toHaveAttribute('data-display-mode', 'inline');
  await expect(canvas).toHaveAttribute('data-selected-part', selected!);
  await expect(frame.getByRole('alert')).toHaveCount(0);
});

for (const displayMode of ['inline', 'fullscreen'] as const) {
  test(`a fixed ${displayMode} panel hides fullscreen and preserves selection shortcuts`, async ({
    page,
  }) => {
    const input = {
      file: { name: 'bench-vise.glb', resourceUri: 'host-resource://bench-vise.glb' },
    };
    const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
    const frame = await openEmbedded(page, {
      input,
      result,
      displayMode,
      hostDisplayModes: [displayMode],
      boundFilePath: resolve('test/fixtures/artifacts/bench-vise.glb'),
    });
    const { canvas } = await pickVisiblePart(frame);
    const selected = await canvas.getAttribute('data-selected-part');
    await expect(frame.getByRole('button', { name: /fullscreen/ })).toHaveCount(0);
    await canvas.press('f');
    await expect(canvas).toHaveAttribute('data-selected-part', selected!);
    await canvas.press('Escape');
    await expect(canvas).not.toHaveAttribute('data-selected-part', /.+/);
    await expect(page.locator('html')).not.toHaveAttribute('data-requested-mode');
    await expect(frame.getByRole('alert')).toHaveCount(0);
  });
}

test('fullscreen reports when a capable host declines the request', async ({ page }) => {
  const input = { path: 'bench-vise.glb' };
  const result = await client.callTool({ name: 'artifact_open', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    fullscreen: true,
    rejectFullscreen: true,
  });
  await frame.getByRole('button', { name: 'Enter fullscreen', exact: true }).click();
  await expect(frame.getByRole('alert')).toContainText('couldn’t change the display mode');
  await expect(frame.getByRole('button', { name: 'Exit fullscreen', exact: true })).toHaveCount(0);
  await expect(frame.locator(readyModel)).toBeVisible();
});

test('the native picker previews one selected file and autosaves a requested edit in that tab', async ({
  page,
}) => {
  await mockSiteTools(page);
  const path = resolve(temp, 'picked.html');
  const sibling = resolve(temp, 'sibling-of-picked.html');
  const original = '<h1>Original title</h1>\n';
  await writeFile(path, original);
  await writeFile(sibling, original);
  const store = new ArtifactStore(await FileAccess.create([resolve('test/fixtures/artifacts')]));
  let pickCount = 0;
  const server = createMcpServer(store, resolve('dist/embedded/index.html'), async () => {
    if (++pickCount === 1) return undefined;
    return path;
  });
  const mcp = new Client({ name: 'tesseract-picker-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  try {
    const input = {};
    const result = await mcp.callTool({ name: 'artifact_viewer', arguments: input });
    const frame = await openEmbedded(page, { input, result }, mcp);
    const open = frame.getByRole('button', { name: 'Open file', exact: true });
    await open.click();
    await expect(open).toBeVisible();
    await open.click();
    await expect(frame.getByLabel('Text preview')).toHaveText(original.trim());
    const read = () => runSiteTool(frame, 'tesseract_read_view');
    const before = (await read()) as ViewIdentity;
    expect(before).toMatchObject({ path, editing: { canSave: false } });
    await expect(frame.getByRole('textbox', { name: 'File text' })).toHaveCount(0);
    await expect(store.inspect(path)).rejects.toThrow(/outside/);
    await expect(store.inspect(sibling)).rejects.toThrow(/outside/);
    const edited = '<h1>Edited title</h1>\n';
    expect(
      await runSiteTool(frame, 'tesseract_stage_file_replacement', {
        artifactId: before.artifactId,
        revision: before.revision,
        replacement: { base64: Buffer.from(edited).toString('base64') },
        saveToOriginal: true,
      }),
    ).toMatchObject({ status: 'staged', autoSave: true });
    await expect.poll(() => readFile(path, 'utf8')).toBe(edited);
    await expect.poll(read).toMatchObject({
      path,
      artifactId: before.artifactId,
      editing: { draft: undefined, canSave: false },
    });
    await expect(frame.getByLabel('Text preview')).toHaveText(edited.trim());
    expect(await readFile(sibling, 'utf8')).toBe(original);
  } finally {
    await mcp.close();
    await server.close();
  }
});

test('a dropped preview saves to the matching original and reuses it for later edits', async ({
  page,
}) => {
  await mockSiteTools(page);
  const name = 'dropped.html';
  const path = resolve(temp, name);
  const otherDirectory = resolve(temp, 'other-dropped-file');
  await mkdir(otherDirectory);
  const wrongPath = resolve(otherDirectory, name);
  const original = '<h1>First</h1>\n';
  const wrong = '<h1>Other</h1>\n';
  await writeFile(path, original);
  await writeFile(wrongPath, wrong);
  const picks = [undefined, wrongPath, path];
  let pickCount = 0;
  const store = new ArtifactStore(await FileAccess.create([resolve('test/fixtures/artifacts')]));
  const server = createMcpServer(store, resolve('dist/embedded/index.html'), async () =>
    picks.at(pickCount++),
  );
  const mcp = new Client({ name: 'tesseract-drop-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  try {
    const input = {};
    const result = await mcp.callTool({ name: 'artifact_viewer', arguments: input });
    const frame = await openEmbedded(page, { input, result }, mcp);
    await expect(frame.getByRole('button', { name: 'Open file', exact: true })).toBeVisible();
    const dataTransfer = await frame.locator('main').evaluateHandle(
      (_, { name, original }) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([original], name));
        return transfer;
      },
      { name, original },
    );
    await frame.locator('main').dispatchEvent('drop', { dataTransfer });
    await expect(frame.getByLabel('Text preview')).toHaveText(original.trim());
    const read = () => runSiteTool(frame, 'tesseract_read_view');
    const before = (await read()) as ViewIdentity;
    expect(before).toMatchObject({ editing: { canSave: false } });
    expect(pickCount).toBe(0);
    expect(
      await runSiteTool(frame, 'tesseract_stage_fast_edit', {
        artifactId: before.artifactId,
        revision: before.revision,
        action: { kind: 'replace_text', find: 'First', text: 'Second' },
        saveToOriginal: true,
      }),
    ).toMatchObject({ status: 'staged', needsOriginal: true, autoSave: true });
    await expect.poll(read).toMatchObject({
      editing: { draft: 'ready', saveError: { message: expect.stringContaining('canceled') } },
    });
    const draft = (await read()) as ViewIdentity;
    const save = () =>
      runSiteTool(frame, 'tesseract_finish_file_edit', {
        artifactId: draft.artifactId,
        revision: draft.revision,
        decision: 'save',
        saveToOriginal: true,
      });
    expect(await save()).toMatchObject({ error: expect.stringContaining('does not match') });
    expect(await readFile(path, 'utf8')).toBe(original);
    expect(await readFile(wrongPath, 'utf8')).toBe(wrong);
    expect(
      await runSiteTool(frame, 'tesseract_stage_file_replacement', {
        artifactId: draft.artifactId,
        revision: draft.revision,
        replacement: { base64: Buffer.from('<h1>Second</h1>\n').toString('base64') },
        saveToOriginal: true,
      }),
    ).toMatchObject({ status: 'staged', needsOriginal: true, autoSave: true });
    await expect.poll(() => readFile(path, 'utf8')).toBe('<h1>Second</h1>\n');
    await expect(frame.getByLabel('Text preview')).toHaveText('<h1>Second</h1>');
    await expect.poll(read).toMatchObject({ path, editing: { draft: undefined, canSave: false } });
    const saved = (await read()) as ViewIdentity;
    expect(
      await runSiteTool(frame, 'tesseract_stage_fast_edit', {
        artifactId: saved.artifactId,
        revision: saved.revision,
        action: { kind: 'replace_text', find: 'Second', text: 'Third' },
        saveToOriginal: true,
      }),
    ).toMatchObject({ status: 'staged', canSave: true, autoSave: true });
    await expect.poll(() => readFile(path, 'utf8')).toBe('<h1>Third</h1>\n');
    await expect(frame.getByLabel('Text preview')).toHaveText('<h1>Third</h1>');
    expect(pickCount).toBe(3);
    expect(await readFile(wrongPath, 'utf8')).toBe(wrong);
  } finally {
    await mcp.close();
    await server.close();
  }
});

test('Open Tesseract previews files outside the workspace through the browser picker and drop', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 820 });
  const { tools } = await client.listTools();
  expect(tools.find((tool) => tool.name === 'artifact_viewer')?._meta?.['openai/ui']).toEqual({
    entrypoints: [{ type: 'thread' }],
  });
  const input = {};
  const picked = await client.callTool({ name: 'artifact_viewer', arguments: input });
  const result = { ...picked, structuredContent: { picker: true } };
  const frame = await openEmbedded(page, { input, result });
  const openFile = frame.getByRole('button', { name: 'Open file', exact: true });
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), openFile.click()]);
  await picker.setFiles({
    name: 'README.no-extension',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from('Personal notes'),
  });
  await expect(frame.getByLabel('Text preview')).toHaveText('Personal notes');

  const dataTransfer = await frame.locator('main').evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.of(0, 255, 16)], 'unrecognized.bin'));
    return transfer;
  });
  await frame.locator('main').dispatchEvent('drop', { dataTransfer });
  await expect(frame.getByLabel('Binary preview')).toContainText('00 ff 10');
  await expect(openFile).toHaveCount(0);
  await frame.getByLabel('Binary preview').dblclick();
  await expect(frame.getByLabel('View reference')).toHaveValue(/Tesseract preview .*viewId/);
  await expect(frame.getByRole('button', { name: 'Copy reference' })).toBeVisible();
});
for (const model of ['bracket.glb', 'bracket.stl'])
  test(`embedded MCP App reads ${model} through the host bridge and returns a selection`, async ({
    page,
  }) => {
    const input = { path: model };
    const result = await client.callTool({ name: 'artifact_open', arguments: input });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const frame = await openEmbedded(page, { input, result });
    await selectModel(frame);
    const artifact = (result.structuredContent as any).artifact;
    await expect.poll(() => getSelection(artifact.id)).toMatchObject({ kind: 'object' });
    expect(errors).toEqual([]);
    await page.screenshot({ path: `test-results/embedded-${model.split('.').pop()}.png` });
  });
test('desktop file entrypoint renders the STL resource handed off by the host', async ({
  page,
}) => {
  await page.setViewportSize({ width: 542, height: 800 });
  const { tools } = await client.listTools();
  expect(tools.find((tool) => tool.name === 'artifact_open_stl')?._meta).toMatchObject({
    ui: { resourceUri: RESOURCE_URI, visibility: ['app'] },
    'openai/ui': { entrypoints: [{ type: 'file', extensions: ['.stl'] }] },
  });
  const file = { name: 'bracket.STL', resourceUri: 'host-resource://opened-bracket' };
  const input = { file };
  const result = await client.callTool({ name: 'artifact_open_stl', arguments: input });
  expect(result.isError).toBeFalsy();
  const blob = await readFile(resolve('test/fixtures/artifacts/bracket.stl'), 'base64');
  const frame = await openEmbedded(page, {
    input,
    result,
    fileResource: {
      uri: file.resourceUri,
      mimeType: 'model/stl',
      blob,
    },
  });
  await expect(frame.locator('main')).toHaveAccessibleName(file.name);
  await pickVisiblePart(frame);
  await expect(frame.locator('header')).toHaveCount(0);
  await expect(frame.getByRole('button', { name: 'Open file' })).toHaveCount(0);
  expect((await frame.locator('.viewport').boundingBox())!.y).toBe(0);
  await expect(frame.getByRole('button', { name: 'Add to chat' })).toHaveCount(0);
  await expect(frame.locator('.dimensions')).toHaveCount(0);
  await expect(frame.locator('footer')).toHaveCount(0);
  await page.screenshot({ path: 'test-results/clean-model-panel.png' });
});

test('PCD point clouds render and expose selected source coordinates to MCP', async ({ page }) => {
  const frame = page.frameLocator('#app');
  const artifact = await open(page, 'scan.pcd');
  await expect(frame.locator(readyModel)).toBeVisible();
  await expect(frame.getByRole('alert')).toHaveCount(0);
  await selectModel(frame, 0.5);
  await expect
    .poll(() => getSelection(artifact.id))
    .toMatchObject({
      kind: 'object',
      objectName: 'Point cloud',
      coordinates: [expect.any(Number), expect.any(Number), expect.any(Number)],
    });
});

for (const theme of ['dark', 'light'] as const) {
  test(`point clouds use bright, screen-sized Codex accent points in ${theme} mode`, async ({
    page,
  }) => {
    const input = { path: 'scan.pcd' };
    const result = await client.callTool({ name: 'artifact_open', arguments: input });
    const frame = await openEmbedded(page, {
      input,
      result,
      theme,
      styles: { variables: { '--color-text-primary': theme === 'dark' ? '#ffffff' : '#000000' } },
    });
    await expect(frame.locator(readyModel)).toBeVisible();
    const canvas = frame.getByLabel('3D model viewport');
    const countPoints = async (color: number[], name: string) => {
      const screenshot = await canvas.screenshot({
        path: `test-results/points-${name}.png`,
        scale: 'css',
      });
      return page.evaluate(
        async ({ png, color }) => {
          const image = new Image();
          image.src = `data:image/png;base64,${png}`;
          await image.decode();
          const buffer = document.createElement('canvas');
          buffer.width = image.width;
          buffer.height = image.height;
          const context = buffer.getContext('2d')!;
          context.drawImage(image, 0, 0);
          const pixels = context.getImageData(
            Math.round(image.width * 0.1),
            Math.round(image.height * 0.15),
            Math.round(image.width * 0.8),
            Math.round(image.height * 0.7),
          ).data;
          let bright = 0;
          for (let i = 0; i < pixels.length; i += 4)
            if (color.every((value, channel) => Math.abs(value - pixels[i + channel]) <= 3))
              bright++;
          return bright;
        },
        { png: screenshot.toString('base64'), color },
      );
    };
    const color = theme === 'dark' ? [255, 255, 255] : [0, 0, 0];
    expect(await countPoints(color, theme)).toBeGreaterThan(1500);
    const bounds = (await canvas.boundingBox())!;
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await page.mouse.wheel(0, 200);
    expect(await countPoints(color, `${theme}-zoomed-out`)).toBeGreaterThan(1500);
    await frame
      .locator('html')
      .evaluate((root) => root.style.setProperty('--color-text-primary', '#33ccff'));
    expect(await countPoints([51, 204, 255], `${theme}-host-color`)).toBeGreaterThan(1500);
  });
}

for (const source of ['ZIP', 'nested ZIP', 'folder']) {
  test(`models inside a ${source} share, toggle, and receive agent edits`, async ({ page }) => {
    const input = { path: source === 'folder' ? '.' : resolve(temp, 'models.zip') };
    const result = await client.callTool({ name: 'artifact_open', arguments: input });
    const native = source === 'ZIP';
    const uri = 'file://tesseract-model-archive';
    const frame = await openEmbedded(page, {
      input: native ? { file: { name: 'models.zip', resourceUri: uri } } : input,
      result: native ? { content: [] } : result,
      fileResource: native
        ? {
            uri,
            mimeType: 'application/zip',
            blob: await readFile(resolve(temp, 'models.zip'), 'base64'),
          }
        : undefined,
      chatContext: true,
      imageContext: true,
      contextLifecycle: true,
      download: true,
    });
    if (source === 'nested ZIP') {
      await frame.getByRole('button', { name: 'nested.zip', exact: true }).click();
      await expect(frame.getByRole('navigation', { name: 'Folder location' })).toContainText(
        'nested.zip',
      );
    }
    await frame.getByRole('button', { name: 'bracket.stl', exact: true }).last().click();
    await selectModel(frame);
    const canvas = frame.getByLabel('3D model viewport');
    const bounds = (await canvas.boundingBox())!;
    const bracket = { x: bounds.width / 2, y: bounds.height * 0.73 };
    await expect(page.locator('html')).not.toHaveAttribute('data-chat-context', /"viewId"/);
    await canvas.dblclick({ position: bracket });
    const identity = await readPanelReference(page, frame);
    const view = await getVisualContext(identity);
    expect(view).toMatchObject({
      imageMatchesSnapshot: true,
      snapshot: {
        name: 'bracket.stl',
        format: 'stl',
        context: { kind: 'model' },
        selected: { parts: [{ objectId: 'object-0' }] },
      },
    });
    expect(view.image).toBeTruthy();
    await expect(canvas).toHaveAttribute('data-chat-parts', 'object-0');
    await canvas.dblclick({ position: bracket });
    await expect(page.locator('html')).toHaveAttribute('data-chat-context', '');
    await expect(canvas).not.toHaveAttribute('data-chat-parts', /.+/);
    await expect(canvas).not.toHaveAttribute('data-selected-part', /.+/);

    await frame.getByRole('button', { name: 'bench-vise.glb', exact: true }).last().click();
    await frontView(frame);
    const nextBounds = (await canvas.boundingBox())!;
    await canvas.dblclick({
      position: { x: nextBounds.width * 0.37, y: nextBounds.height * 0.46 },
    });
    const next = await readPanelReference(page, frame);
    expect(next.viewId).not.toBe(identity.viewId);
    expect((await getView(next))?.snapshot).toMatchObject({
      name: 'bench-vise.glb',
      format: 'glb',
      selected: { parts: [{ objectId: 'object-1' }] },
    });
    await changeView(next, { kind: 'set_color', objectId: 'object-1', color: '#ff0000' });
    await expect(frame.getByRole('button', { name: 'Save copy', exact: true })).toBeVisible();
    await canvas.screenshot({ path: `test-results/shared-model-${source.replace(' ', '-')}.png` });
    await page.getByRole('button', { name: 'Remove context', exact: true }).click();
    await expect(canvas).not.toHaveAttribute('data-chat-parts', /.+/);
    await expect(canvas).not.toHaveAttribute('data-selected-part', /.+/);
  });
}

test('folders and ZIP entries can be browsed and previewed', async ({ page }) => {
  const frame = page.frameLocator('#app');
  await open(page, '.');
  await frame.getByRole('button', { name: 'telemetry.json', exact: true }).click();
  await expect(frame.locator('pre')).toContainText('base_link');
  const folder = frame.getByRole('button', { name: 'nested', exact: true });
  const nav = frame.getByRole('navigation', { name: 'Folder location' });
  const currentCrumb = nav.locator('[aria-current="location"]');
  const filter = frame.getByRole('searchbox', { name: 'Filter entries' });
  for (const width of [1200, 390]) {
    await page.setViewportSize({ width, height: 820 });
    await open(page, resolve(temp, 'bundle.zip'));
    await expect(folder).toBeVisible();
    await expect(currentCrumb).toHaveText('bundle.zip');
    const filterBounds = await filter.boundingBox();
    const rootLabel = await currentCrumb.boundingBox();
    await expect(currentCrumb).toHaveCSS('font-size', '11px');
    await folder.click();
    await expect(currentCrumb).toHaveText('nested');
    const rootCrumb = nav.getByRole('button', { name: 'bundle.zip', exact: true });
    await expect(rootCrumb).toHaveCSS('font-size', '11px');
    await expect(currentCrumb).toHaveCSS('font-size', '11px');
    expect((await currentCrumb.boundingBox())?.y).toBe(rootLabel?.y);
    expect(await filter.boundingBox()).toEqual(filterBounds);
    await rootCrumb.click();
    await expect(currentCrumb).toHaveText('bundle.zip');
    expect(await filter.boundingBox()).toEqual(filterBounds);
  }
  await folder.press('ArrowRight');
  await expect(nav).toContainText('nested');
  await frame.getByRole('button', { name: 'readme.txt', exact: true }).press('ArrowLeft');
  await expect(folder).toBeFocused();
  await filter.fill('missing');
  await expect(frame.getByText('No matching files')).toBeVisible();
  await filter.fill('readme');
  const entry = frame.getByRole('button', { name: 'nested/readme.txt', exact: true });
  await entry.click();
  await expect(entry).toHaveAttribute('aria-pressed', 'true');
  await expect(frame.locator('pre')).toContainText('archive contents');
  await frame.locator('pre').dblclick();
  const reference = frame.getByLabel('View reference');
  await expect(reference).toBeVisible();
  const identity = viewIdentity.parse(
    JSON.parse((await reference.inputValue()).replace(/^Tesseract preview /, '')),
  );
  await expect
    .poll(async () => (await getView(identity))?.snapshot)
    .toMatchObject({
      context: { kind: 'container', entry: 'nested/readme.txt', textPreview: 'archive contents' },
    });
  await changeView(identity, { kind: 'text_view', find: 'contents', wrap: true });
  await expect(frame.locator('pre mark')).toHaveText('contents');
  await expect
    .poll(async () => (await getView(identity))?.snapshot)
    .toMatchObject({
      context: {
        kind: 'container',
        textPreview: 'archive contents',
        textView: { wrap: true, find: 'contents' },
      },
    });
  const list = (await frame.getByRole('complementary', { name: 'Files' }).boundingBox())!;
  const preview = (await frame.locator('pre').boundingBox())!;
  expect(preview.y).toBeGreaterThanOrEqual(list.y + list.height);
  expect(preview.width).toBeGreaterThan(340);
  await page.screenshot({ path: 'test-results/archive-narrow.png' });
  await changeView(identity, { kind: 'container_view', filter: 'missing' });
  await expect(filter).toHaveValue('missing');
  expect((await getView(identity))?.snapshot).toMatchObject({
    container: { filter: 'missing', entryCount: 0, selected: 'nested/readme.txt' },
  });
});

test('Codex filters and navigates nested archives and the user can save an entry copy', async ({
  page,
}) => {
  await mockSiteTools(page);
  const path = resolve(temp, 'navigation.zip');
  const leaf = strToU8('nested archive body');
  const original = zipSync({
    'docs/readme.txt': strToU8('outer body'),
    'inside.zip': zipSync({ 'leaf.txt': leaf }),
  });
  await writeFile(path, original);
  const result = await client.callTool({ name: 'artifact_open', arguments: { path } });
  const frame = await openEmbedded(page, { input: { path }, result, download: true });
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  const change = (fields: Omit<Extract<ViewAction, { kind: 'container_view' }>, 'kind'>) =>
    runSiteTool(frame, 'tesseract_change_view', { action: { kind: 'container_view', ...fields } });
  await expect.poll(read).toMatchObject({ snapshot: { container: { kind: 'archive' } } });
  expect(await change({ filter: 'readme' })).toHaveProperty('message');
  await expect.poll(read).toMatchObject({
    snapshot: { container: { entries: [{ path: 'docs/readme.txt', directory: false }] } },
  });
  expect(await change({ open: 'docs/readme.txt' })).toHaveProperty('message');
  await expect(frame.getByLabel('Text preview')).toHaveText('outer body');
  expect(await change({ navigate: 'root' })).toHaveProperty('message');
  expect(await change({ filter: '' })).toHaveProperty('message');
  expect(await change({ open: 'inside.zip' })).toHaveProperty('message');
  await expect.poll(read).toMatchObject({
    snapshot: { container: { entries: [{ path: 'leaf.txt', directory: false }], canGoUp: true } },
  });
  expect(await change({ open: 'leaf.txt' })).toHaveProperty('message');
  await expect(frame.getByLabel('Text preview')).toHaveText('nested archive body');
  await expect.poll(read).toMatchObject({ snapshot: { container: { selected: 'leaf.txt' } } });
  await frame.getByRole('button', { name: 'Save entry copy' }).click();
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-download', /leaf\.txt/);
  const contents = JSON.parse((await host.getAttribute('data-download'))!);
  expect(contents[0].resource.blob).toBe(Buffer.from(leaf).toString('base64'));
  expect(await change({ navigate: 'up' })).toHaveProperty('message');
  await expect(frame.getByLabel('Text preview')).toHaveCount(0);
  expect(await change({ navigate: 'root' })).toHaveProperty('message');
  await expect.poll(read).toMatchObject({ snapshot: { container: { canGoUp: false } } });
  expect(await readFile(path)).toEqual(Buffer.from(original));
});

test('Codex opens a workspace folder entry using reported paths', async ({ page }) => {
  await mockSiteTools(page);
  const path = resolve(temp, 'navigation-folder');
  await mkdir(resolve(path, 'docs'), { recursive: true });
  await writeFile(resolve(path, 'docs/readme.txt'), 'workspace body');
  await open(page, path);
  const frame = page.frameLocator('#app');
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  const openEntry = (entry: string) =>
    runSiteTool(frame, 'tesseract_change_view', {
      action: { kind: 'container_view', open: entry },
    });
  await expect.poll(read).toMatchObject({
    snapshot: { container: { kind: 'folder', entries: [{ path: 'docs', directory: true }] } },
  });
  expect(await openEntry('docs')).toHaveProperty('message');
  await expect.poll(read).toMatchObject({
    snapshot: { container: { folder: 'docs', entries: [{ path: 'docs/readme.txt' }] } },
  });
  expect(await openEntry('docs/readme.txt')).toHaveProperty('message');
  await expect(frame.getByLabel('Text preview')).toHaveText('workspace body');
  expect(await openEntry('../bracket.stl')).toHaveProperty('error');
});

test('Codex jumps to absolute binary offsets and the user can copy the displayed bytes', async ({
  page,
}) => {
  await mockSiteTools(page);
  const path = resolve(temp, 'inspection.dat');
  const bytes = Buffer.from(Array.from({ length: 2048 }, (_, i) => (i + (i >> 8)) & 255));
  await writeFile(path, bytes);
  await open(page, path);
  const frame = page.frameLocator('#app');
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  const jump = (offset: number) =>
    runSiteTool(frame, 'tesseract_change_view', {
      action: { kind: 'binary_view', offset, length: 16 },
    });
  await expect.poll(read).toMatchObject({
    snapshot: { context: { kind: 'binary', offset: 0, length: 512, size: bytes.length } },
    editing: { replace: true },
  });
  expect(await jump(1024)).toHaveProperty('message');
  const preview = frame.getByLabel('Binary preview');
  const slice = bytes.subarray(1024, 1040);
  const hex = slice.toString('hex').match(/.{2}/g)!.join(' ');
  await expect(preview).toHaveText(`00000400  ${hex}`);
  expect(
    await runSiteTool(frame, 'tesseract_read_file_bytes', { offset: 1024, length: 16 }),
  ).toMatchObject({ base64: slice.toString('base64') });
  await frame.getByRole('main').evaluate((element) => {
    Object.defineProperty(element.ownerDocument.defaultView!.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => (element.dataset.clipboard = value) },
    });
  });
  await frame.getByRole('button', { name: 'Copy hex' }).click();
  await expect(frame.getByRole('main')).toHaveAttribute('data-clipboard', hex);
  const offset = frame.getByLabel('Byte offset');
  const dump = (await preview.boundingBox())!;
  const controls = (await frame.getByRole('group', { name: 'Binary controls' }).boundingBox())!;
  expect(controls.y).toBeGreaterThanOrEqual(dump.y + dump.height);
  await offset.fill('0x7fc');
  await offset.press('Enter');
  await expect.poll(read).toMatchObject({
    snapshot: { context: { kind: 'binary', offset: 2044, length: 4 } },
  });
  await expect(frame.getByRole('button', { name: 'Next bytes' })).toBeDisabled();
  expect(await jump(bytes.length)).toHaveProperty('error');
  expect(await readFile(path)).toEqual(bytes);
});

test('a binary replacement remains savable after using the preview controls', async ({ page }) => {
  await mockSiteTools(page);
  const path = resolve(temp, 'unknown.dat');
  const original = Buffer.from([0, 8, 32, 64]);
  const replacement = Buffer.from([0, 8, 16, 64]);
  await writeFile(path, original);
  const result = await client.callTool({ name: 'artifact_open', arguments: { path } });
  expect(result.isError).toBeFalsy();
  const frame = await openEmbedded(page, { input: { path }, result, download: true });
  const preview = frame.getByLabel('Binary preview');
  await expect(preview).toHaveText('00000000  00 08 20 40');
  const { artifactId, revision } = (await runSiteTool(
    frame,
    'tesseract_read_view',
  )) as ViewIdentity;
  expect(
    await runPreviewTool(frame, 'tesseract_stage_file_replacement', {
      artifactId,
      revision,
      replacement: { base64: replacement.toString('base64') },
    }),
  ).toMatchObject({ status: 'staged' });
  await expect(preview).toHaveText('00000000  00 08 10 40');
  const offset = frame.getByLabel('Byte offset');
  await offset.fill('999');
  await offset.press('Enter');
  await expect(frame.getByText('That offset is outside the file.')).toBeVisible();
  await frame.getByRole('main').evaluate((element) => {
    Object.defineProperty(element.ownerDocument.defaultView!.navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
  });
  await frame.getByRole('button', { name: 'Copy hex' }).click();
  await expect(frame.getByLabel('Hex bytes')).toHaveValue('00 08 10 40');
  await finishPreviewEdit(frame, 'copy');
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-download', /unknown\.dat/);
  const contents = JSON.parse((await host.getAttribute('data-download'))!);
  expect(contents[0].resource.blob).toBe(replacement.toString('base64'));
  expect(await readFile(path)).toEqual(original);
  await expect(preview).toHaveText('00000000  00 08 10 40');
});

async function readPanelReference(page: Page, frame: FrameLocator) {
  await expect(page.locator('html')).toHaveAttribute('data-chat-context', /"viewId"/);
  await expect(frame.getByRole('button', { name: 'Add to chat' })).toHaveCount(0);
  const context = await page.locator('html').getAttribute('data-chat-context');
  const reference = context?.match(/\{"viewId":.*?\}/)?.[0];
  return viewIdentity.parse(JSON.parse(reference ?? '{}'));
}

async function getView(identity: ViewIdentity) {
  const result = await client.callTool({ name: 'artifact_get_view', arguments: identity });
  expect(result.isError).toBeFalsy();
  return result.structuredContent;
}

async function getVisualContext(identity: ViewIdentity) {
  const result = await client.callTool({
    name: 'artifact_get_view',
    arguments: { ...identity, includeImage: true },
  });
  expect(result.isError).toBeFalsy();
  return {
    ...result.structuredContent,
    image: result.content?.find((item) => item.type === 'image')?.data,
  };
}

async function changeView(identity: ViewIdentity, action: ViewAction) {
  const result = await client.callTool({
    name: 'artifact_change_view',
    arguments: { ...identity, action },
  });
  expect(result.structuredContent).toMatchObject({ status: 'queued' });
  const id = result.structuredContent?.commandId;
  await expect.poll(async () => (await getView(identity))?.lastResult).toMatchObject({ id });
  expect((await getView(identity))?.lastResult).not.toMatchObject({ error: true });
}

test('Codex zooms, fits, and frames a GLB part in a writable file tab', async ({ page }) => {
  await mockSiteTools(page);
  const source = await readFile(resolve('test/fixtures/artifacts/bench-vise.glb'));
  const frame = await openWritableFixture(page, 'bench-vise.glb', source);
  const { canvas } = await pickVisiblePart(frame);
  const selected = (await canvas.getAttribute('data-selected-part'))!;
  const change = (action: ViewAction) => runSiteTool(frame, 'tesseract_change_view', { action });
  const read = async () =>
    (await runSiteTool(frame, 'tesseract_read_view', { includeImage: true })) as {
      content: [{ data: string }];
      structuredContent: {
        artifactId: string;
        revision: string;
        snapshot: { context: { objects: { id: string; name: string }[] } };
      };
    };
  const modelCoverage = async () => {
    const { content } = await read();
    return page.evaluate(async (jpeg) => {
      const image = new Image();
      image.src = `data:image/jpeg;base64,${jpeg}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, image.width, image.height);
      let pixels = 0;
      for (let i = 0; i < data.length; i += 4) {
        const difference =
          Math.abs(data[i] - data[0]) +
          Math.abs(data[i + 1] - data[1]) +
          Math.abs(data[i + 2] - data[2]);
        if (difference > 25) pixels++;
      }
      return pixels / (image.width * image.height);
    }, content[0].data);
  };

  const before = await read();
  const part = before.structuredContent.snapshot.context.objects.find(
    ({ id, name }) => id !== selected && ['Fixed jaw', 'Sliding jaw'].includes(name),
  )!;
  const fitted = await modelCoverage();
  expect(fitted).toBeGreaterThan(0.01);
  expect(await change({ kind: 'zoom_model', direction: 'in', factor: 1.5 })).toMatchObject({
    message: 'Zoomed in.',
  });
  expect(await modelCoverage()).toBeGreaterThan(fitted * 1.4);
  expect(await change({ kind: 'zoom_model', direction: 'out', factor: 2 })).toMatchObject({
    message: 'Zoomed out.',
  });
  expect(await modelCoverage()).toBeLessThan(fitted * 0.85);
  expect(await change({ kind: 'focus_model_part', objectId: 'object-9999' })).toHaveProperty(
    'error',
  );
  expect(await change({ kind: 'focus_model_part', objectId: part.id })).toMatchObject({
    message: `Focused on ${part.name}.`,
  });
  await expect(canvas).toHaveAttribute('data-selected-part', selected);
  await canvas.click();
  await expect(canvas).toHaveAttribute('data-selected-part', part.id);
  expect(await change({ kind: 'fit_model' })).toMatchObject({ message: 'Fit the whole model.' });
  const after = await read();
  expect(after.structuredContent).toMatchObject({
    artifactId: before.structuredContent.artifactId,
    revision: before.structuredContent.revision,
  });
  expect(await modelCoverage()).toBeCloseTo(fitted, 2);

  await expect(frame.getByRole('group', { name: '3D view controls' })).toHaveCount(0);
  await canvas.press('1');
  await canvas.press('Home');
  const beforeOrbit = (await read()).content[0].data;
  expect(await change({ kind: 'orbit_model', azimuth: 30, elevation: 20 })).toHaveProperty(
    'message',
  );
  const orbited = (await read()).content[0].data;
  expect(orbited === beforeOrbit).toBe(false);
  expect(await change({ kind: 'pan_model', x: 0.12, y: -0.05 })).toHaveProperty('message');
  const panned = (await read()).content[0].data;
  expect(panned === orbited).toBe(false);
  expect(await change({ kind: 'isolate_model_part', objectId: part.id })).toHaveProperty('message');
  const isolated = await read();
  expect(isolated.structuredContent.snapshot.context).toMatchObject({ isolatedPart: part.id });
  expect(isolated.content[0].data === panned).toBe(false);
  expect(await change({ kind: 'show_model_parts' })).toHaveProperty('message');
  expect((await read()).structuredContent.snapshot.context).not.toHaveProperty('isolatedPart');
  await expect(canvas).toHaveAttribute('data-selected-part', part.id);
  expect((await read()).structuredContent).toMatchObject({
    artifactId: before.structuredContent.artifactId,
    revision: before.structuredContent.revision,
  });
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-file', /\S/);
});

test('a shared GLB view returns the rendered camera changes', async ({ page }) => {
  const input = { path: 'bench-vise.glb' };
  const result = await client.callTool({ name: 'artifact_open', arguments: input });
  const frame = await openEmbedded(page, { input, result, chatContext: true });
  const { canvas, position } = await pickVisiblePart(frame);
  const objectId = await canvas.getAttribute('data-selected-part');
  await canvas.dblclick({ position });
  const identity = await readPanelReference(page, frame);
  const before = await getVisualContext(identity);
  expect(before.image).toBeTruthy();
  await changeView(identity, { kind: 'zoom_model', direction: 'in' });
  const zoomed = await getVisualContext(identity);
  expect(zoomed.image).toBeTruthy();
  expect(zoomed.image).not.toBe(before.image);
  await changeView(identity, { kind: 'fit_model' });
  const fitted = await getVisualContext(identity);
  expect(fitted.image).toBe(before.image);
  expect(fitted).toMatchObject({ snapshot: { selected: { parts: [{ objectId }] } } });
  await changeView(identity, { kind: 'set_model_view', view: 'top' });
  const top = await getVisualContext(identity);
  expect(top.image).toBeTruthy();
  expect(top.image === fitted.image).toBe(false);
  expect(top).toMatchObject({ snapshot: { selected: { parts: [{ objectId }] } } });
  await changeView(identity, {
    kind: 'set_model_navigation',
    scrollSpeed: 0.5,
    rotationMode: 'pivot',
  });
  expect(await getVisualContext(identity)).toMatchObject({
    image: top.image,
    snapshot: { context: { navigation: { scrollSpeed: 0.5, rotationMode: 'pivot' } } },
  });
});

test('Codex positions model axes in all four corners or at the origin and can hide them', async ({
  page,
}) => {
  await mockSiteTools(page);
  const source = await readFile(
    resolve('node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.stl'),
  );
  const input = { file: { name: 'cube.stl', resourceUri: 'host-resource://cube.stl' } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    fileResource: {
      uri: input.file.resourceUri,
      mimeType: 'application/octet-stream',
      blob: source.toString('base64'),
    },
    fullscreen: true,
    writeFile: true,
  });
  const viewport = frame.getByLabel('3D model viewport');
  await expect(frame.locator(readyModel)).toBeVisible();
  const axes = frame.getByRole('img', { name: /^Model axes/ });
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  const show = (placement: ModelAxesPlacement) =>
    runSiteTool(frame, 'tesseract_change_view', { action: { kind: 'set_model_axes', placement } });
  const pixels = () =>
    axes.evaluate((element: HTMLCanvasElement) => {
      const { width, height, clientWidth, clientHeight } = element;
      const { data } = element.getContext('2d')!.getImageData(0, 0, width, height);
      let left = width;
      let right = -1;
      let top = height;
      let bottom = -1;
      for (let i = 3; i < data.length; i += 4) {
        if (!data[i]) continue;
        const pixel = (i - 3) / 4;
        const x = pixel % width;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, Math.floor(pixel / width));
        bottom = Math.max(bottom, Math.floor(pixel / width));
      }
      return {
        left: (left * clientWidth) / width,
        right: ((right + 1) * clientWidth) / width,
        top: (top * clientHeight) / height,
        bottom: (bottom * clientHeight) / height,
        width: clientWidth,
        height: clientHeight,
        image: element.toDataURL(),
      };
    });

  await expect(axes).toHaveCount(0);
  expect(await read()).toMatchObject({ snapshot: { context: { axes: 'off' } } });
  expect(await show('corner')).toMatchObject({ message: expect.stringContaining('top-right') });
  await expect(axes).toHaveAccessibleName('Model axes in the top-right corner');
  const corner = await pixels();
  const viewportBounds = (await viewport.boundingBox())!;
  const actions = (await frame.getByRole('group', { name: 'Preview actions' }).boundingBox())!;
  const rightInset = viewportBounds.x + viewportBounds.width - actions.x - actions.width;
  const bottomInset = viewportBounds.y + viewportBounds.height - actions.y - actions.height;
  expect(Math.abs(corner.width - corner.right - rightInset)).toBeLessThanOrEqual(1);
  expect(Math.abs(corner.top - bottomInset)).toBeLessThanOrEqual(1);
  await viewport.press('1');
  const frontCorner = await pixels();
  expect(frontCorner.image).not.toBe(corner.image);
  expect(Math.abs(frontCorner.width - frontCorner.right - rightInset)).toBeLessThanOrEqual(1);
  expect(Math.abs(frontCorner.top - bottomInset)).toBeLessThanOrEqual(1);

  const center = {
    x: viewportBounds.x + viewportBounds.width / 4,
    y: viewportBounds.y + viewportBounds.height / 4,
    width: viewportBounds.width / 2,
    height: viewportBounds.height / 2,
  };
  const modelBefore = await page.screenshot({ clip: center });
  for (const placement of ['top-left', 'bottom-right', 'bottom-left', 'top-right'] as const) {
    expect(await show(placement)).toMatchObject({ message: expect.stringContaining(placement) });
    await expect(axes).toHaveAccessibleName(`Model axes in the ${placement} corner`);
    const box = await pixels();
    const horizontal = placement.endsWith('left') ? box.left : box.width - box.right;
    const vertical = placement.startsWith('top') ? box.top : box.height - box.bottom;
    const expectedVertical =
      placement === 'bottom-right' ? bottomInset + actions.height + 8 : bottomInset;
    expect(Math.abs(horizontal - rightInset)).toBeLessThanOrEqual(1);
    expect(Math.abs(vertical - expectedVertical)).toBeLessThanOrEqual(1);
    expect(await read()).toMatchObject({ snapshot: { context: { axes: placement } } });
  }
  expect((await page.screenshot({ clip: center })).equals(modelBefore)).toBe(true);

  expect(await show('origin')).toMatchObject({ message: expect.stringContaining('origin') });
  await expect(axes).toHaveAccessibleName('Model axes at the origin');
  const origin = await pixels();
  expect(origin.left).toBeLessThan(origin.width * 0.6);
  expect(origin.right).toBeGreaterThan(origin.width / 2);
  expect(origin.right - origin.left).toBeLessThan(160);
  expect(origin.bottom).toBeGreaterThan(90);
  expect(await read()).toMatchObject({ snapshot: { context: { axes: 'origin' } } });

  expect(await show('off')).toMatchObject({ message: 'Hidden model axes.' });
  await expect(axes).toHaveCount(0);
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-file', /\S/);
});

for (const model of [
  'node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.stp',
  'test/fixtures/artifacts/bench-vise.glb',
  'test/fixtures/artifacts/bracket.obj',
]) {
  test(`Codex can show and hide axes on a native .${model.split('.').at(-1)} preview`, async ({
    page,
  }) => {
    await mockSiteTools(page);
    const frame = await openNativeFixture(page, resolve(model));
    await expect(frame.locator(readyModel)).toBeVisible();
    const axes = frame.getByRole('img', { name: /^Model axes/ });
    const setAxes = (placement: 'corner' | 'origin' | 'off') =>
      runSiteTool(frame, 'tesseract_change_view', {
        action: { kind: 'set_model_axes', placement },
      });
    const hasAxisPixels = () =>
      axes.evaluate((canvas: HTMLCanvasElement) =>
        canvas
          .getContext('2d')!
          .getImageData(0, 0, canvas.width, canvas.height)
          .data.some((value, index) => index % 4 === 3 && value > 0),
      );

    await expect(axes).toHaveCount(0);
    expect(await setAxes('corner')).toMatchObject({
      message: expect.stringContaining('top-right'),
    });
    await expect(axes).toHaveAccessibleName('Model axes in the top-right corner');
    expect(await hasAxisPixels()).toBe(true);
    expect(await setAxes('origin')).toMatchObject({ message: expect.stringContaining('origin') });
    await expect(axes).toHaveAccessibleName('Model axes at the origin');
    expect(await hasAxisPixels()).toBe(true);
    expect(await setAxes('off')).toMatchObject({ message: 'Hidden model axes.' });
    await expect(axes).toHaveCount(0);
  });
}

test('Codex points at a workcell part and clears it without moving the user selection', async ({
  page,
}) => {
  await mockSiteTools(page);
  const source = await readFile(resolve('test/fixtures/artifacts/simulation/world.sdf'));
  const frame = await openWritableFixture(page, 'world.sdf', source);
  const { canvas, position } = await pickVisiblePart(frame);
  const selected = await canvas.getAttribute('data-selected-part');
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  const change = (action: object) => runSiteTool(frame, 'tesseract_change_view', { action });
  const { snapshot } = (await read()) as {
    snapshot: { context: { objects: { name: string; id: string }[] } };
  };
  const part = snapshot.context.objects.find(({ name }) => name === 'right/right_box')!;
  const before = await canvas.screenshot();
  expect(await change({ kind: 'highlight_part', objectId: part.id })).toMatchObject({
    message: expect.stringContaining('Highlighted'),
  });
  expect(await read()).toMatchObject({ snapshot: { context: { highlightedPart: part.id } } });
  await expect(canvas).toHaveAttribute('data-selected-part', selected!);
  const after = await canvas.screenshot({ path: 'test-results/workcell-agent-highlight.png' });
  expect(after.equals(before)).toBe(false);
  expect(await change({ kind: 'highlight_part', objectId: 'object-9999' })).toHaveProperty('error');
  expect(await read()).toMatchObject({ snapshot: { context: { highlightedPart: part.id } } });
  const face = { kind: 'triangle', index: 0 };
  expect(await change({ kind: 'highlight_part', objectId: part.id, face })).toHaveProperty(
    'message',
  );
  expect(await read()).toMatchObject({
    snapshot: { context: { highlightedPart: part.id + '/triangle/0' } },
  });
  expect(await change({ kind: 'clear_highlight' })).toHaveProperty('message');
  expect((await canvas.screenshot()).equals(before)).toBe(true);
  await change({ kind: 'highlight_part', objectId: part.id });
  expect(selected).not.toBe(part.id);
  await canvas.click({ position });
  expect(await read()).not.toHaveProperty('snapshot.context.highlightedPart');
  await expect(canvas).toHaveAttribute('data-selected-part', selected!);

  const background = { x: 8, y: 8 };
  await canvas.click({ position: background });
  await expect(canvas).not.toHaveAttribute('data-selected-part', /.+/);
  await change({ kind: 'highlight_part', objectId: part.id });
  const bounds = (await canvas.boundingBox())!;
  const x = bounds.x + background.x;
  const y = bounds.y + background.y;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 60, y + 15, { steps: 4 });
  await page.mouse.move(x, y, { steps: 4 });
  await page.mouse.up();
  expect(await read()).toMatchObject({ snapshot: { context: { highlightedPart: part.id } } });
  await canvas.click({ position: background });
  expect(await read()).not.toHaveProperty('snapshot.context.highlightedPart');
  await expect(canvas).toBeVisible();
});

test.describe('model selection outline', () => {
  test.use({ deviceScaleFactor: 2 });

  for (const theme of ['dark', 'light'] as const) {
    test(`a single click draws a visible theme outline in ${theme} mode`, async ({ page }) => {
      await mockSiteTools(page);
      const input = { path: 'bench-vise.glb' };
      const result = await client.callTool({ name: 'artifact_open', arguments: input });
      const frame = await openEmbedded(page, {
        input,
        result,
        chatContext: true,
        theme,
        styles: { variables: { '--color-text-primary': theme === 'dark' ? '#fff' : '#000' } },
      });
      const canvas = await frontView(frame);
      const bounds = (await canvas.boundingBox())!;
      const fixed = { x: bounds.width * 0.37, y: bounds.height * 0.46 };
      await canvas.click({ position: fixed });
      await expect(canvas).toHaveAttribute('data-selected-part', 'object-1');
      await expect(canvas).not.toHaveAttribute('data-chat-parts', /.+/);

      const screenshot = await page.screenshot({
        clip: bounds,
        path: `test-results/bench-vise-selected-${theme}.png`,
        scale: 'device',
      });
      const readPixels = (screenshot: Buffer) =>
        page.evaluate(
          async ({ png, theme }) => {
            const image = new Image();
            image.src = `data:image/png;base64,${png}`;
            await image.decode();
            const buffer = document.createElement('canvas');
            buffer.width = image.width;
            buffer.height = image.height;
            const context = buffer.getContext('2d')!;
            context.drawImage(image, 0, 0);
            // Cross the jaw's top edge, excluding the canvas focus ring and the base.
            const column = context.getImageData(
              Math.round(image.width * 0.37),
              Math.round(image.height * 0.2),
              1,
              Math.round(image.height * 0.3),
            ).data;
            let run = 0;
            let longest = 0;
            for (let i = 0; i < column.length; i += 4) {
              const channels = [column[i], column[i + 1], column[i + 2]];
              const accent = channels.every((c) => (theme === 'dark' ? c > 168 : c < 85));
              run = accent ? run + 1 : 0;
              longest = Math.max(longest, run);
            }
            const body = context.getImageData(
              Math.round(image.width * 0.37),
              Math.round(image.height * 0.46),
              1,
              1,
            ).data;
            return { thickness: longest, body: [...body].slice(0, 3) };
          },
          { png: screenshot.toString('base64'), theme },
        );
      const pixels = await readPixels(screenshot);
      // A 2 CSS px stroke at 2x spans about four pixels, including antialiased edges.
      expect(pixels.thickness).toBeGreaterThanOrEqual(2);
      expect(pixels.thickness).toBeLessThanOrEqual(6);
      const point = (action: object) => runSiteTool(frame, 'tesseract_change_view', { action });
      expect(await point({ kind: 'highlight_part', objectId: 'object-1' })).toHaveProperty(
        'message',
      );
      const agentPixels = await readPixels(
        await page.screenshot({ clip: bounds, scale: 'device' }),
      );
      expect(Math.abs(agentPixels.thickness - pixels.thickness)).toBeLessThanOrEqual(1);
      expect(await point({ kind: 'clear_highlight' })).toHaveProperty('message');
      await canvas.dblclick({ position: fixed });
      await expect(canvas).toHaveAttribute('data-chat-parts', 'object-1');
      const shared = await page.screenshot({
        clip: bounds,
        path: `test-results/bench-vise-context-${theme}.png`,
        scale: 'css',
      });
      const filled = await readPixels(shared);
      expect(agentPixels.body).toEqual(filled.body);
      expect(
        filled.body.every((value, i) =>
          theme === 'dark' ? value > pixels.body[i] + 5 : value < pixels.body[i] - 5,
        ),
      ).toBe(true);
      await canvas.press('0');
      await canvas.screenshot({ path: `test-results/bench-vise-perspective-${theme}.png` });
      await canvas.click({ position: { x: 8, y: 8 } });
      await expect(canvas).not.toHaveAttribute('data-selected-part', /.+/);
      await expect(canvas).toHaveAttribute('data-chat-parts', 'object-1');
    });
  }
});

for (const deviceScaleFactor of [1, 2]) {
  test.describe(`oblique outlines at ${deviceScaleFactor}x`, () => {
    test.use({ deviceScaleFactor, viewport: { width: 560, height: 720 } });

    test('zoomed outline stays continuous over the selected faces', async ({ page }) => {
      const input = { path: 'bench-vise.glb' };
      const result = await client.callTool({ name: 'artifact_open', arguments: input });
      const frame = await openEmbedded(page, {
        input,
        result,
        chatContext: true,
        theme: 'dark',
        styles: { variables: { '--color-text-primary': '#fff' } },
      });
      const canvas = await frontView(frame);
      const bounds = (await canvas.boundingBox())!;
      await canvas.dblclick({ position: { x: bounds.width * 0.63, y: bounds.height * 0.46 } });
      await expect(canvas).toHaveAttribute('data-chat-parts', 'object-2');
      await canvas.press('0');
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await page.mouse.wheel(0, -1400);
      const screenshot = await canvas.screenshot({
        path: `test-results/outline-closeup-${deviceScaleFactor}x.png`,
        scale: 'css',
      });
      const edges = await page.evaluate(async (png) => {
        const image = new Image();
        image.src = `data:image/png;base64,${png}`;
        await image.decode();
        const buffer = document.createElement('canvas');
        buffer.width = image.width;
        buffer.height = image.height;
        const context = buffer.getContext('2d')!;
        context.drawImage(image, 0, 0);
        const { width, height, data } = context.getImageData(0, 0, image.width, image.height);
        const white = (x: number, y: number) => {
          const i = (y * width + x) * 4;
          return data[i] > 235 && data[i + 1] > 235 && data[i + 2] > 235;
        };
        const edge: { x: number; y: number }[] = [];
        for (let x = 20; x < width - 20; x++) {
          for (let y = Math.round(height * 0.2); y < height - 20; y++) {
            if (white(x, y)) {
              edge.push({ x, y });
              break;
            }
          }
        }
        const left = edge[0]?.x ?? 0;
        const span = (edge.at(-1)?.x ?? 0) - left;
        const top = edge.reduce((a, b) => (a.y < b.y ? a : b), { x: 0, y: height });
        let checked = 0;
        let frayed = 0;
        let gaps = 0;
        let previousX: number | undefined;
        for (const { x, y } of edge) {
          if (x < left + span * 0.2 || x > left + span * 0.8 || Math.abs(x - top.x) < span * 0.1) {
            previousX = undefined;
            continue;
          }
          checked++;
          if (previousX !== undefined) gaps += x - previousX - 1;
          previousX = x;
          for (let offset = 5; offset < 9; offset++) {
            if (white(x, y + offset)) {
              frayed++;
              break;
            }
          }
        }
        return { checked, frayed, gaps };
      }, screenshot.toString('base64'));
      expect(edges.checked).toBeGreaterThan(20);
      expect(edges.gaps / edges.checked).toBeLessThan(0.05);
      expect(edges.frayed / edges.checked).toBeLessThan(0.05);
    });
  });
}

test('double-click commits model context while single clicks stay in the viewer', async ({
  page,
}) => {
  const input = { path: 'bench-vise.glb' };
  const result = await client.callTool({ name: 'artifact_open', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    chatContext: true,
    theme: 'dark',
    styles: { variables: { '--color-text-primary': '#fff' } },
  });
  const canvas = await frontView(frame);
  const bounds = (await canvas.boundingBox())!;
  const fixed = { x: bounds.width * 0.37, y: bounds.height * 0.46 };
  const sliding = { x: bounds.width * 0.63, y: bounds.height * 0.46 };
  await canvas.click({ position: fixed });
  await canvas.click({ position: sliding, modifiers: ['Shift'] });
  await expect(page.locator('html')).not.toHaveAttribute('data-chat-context', /"viewId"/);
  await expect(canvas).not.toHaveAttribute('data-chat-parts', /.+/);
  await canvas.dblclick({ position: sliding });
  const identity = await readPanelReference(page, frame);
  const attachment = page.locator('html');
  const footer = frame.locator('footer');
  const parts = [
    { objectName: 'Fixed jaw', objectId: expect.any(String), coordinates: expect.any(Array) },
    { objectName: 'Sliding jaw', objectId: expect.any(String), coordinates: expect.any(Array) },
  ];
  expect((await getView(identity))?.snapshot).toMatchObject({ selected: { parts } });
  await expect(attachment).toHaveAttribute(
    'data-chat-context',
    /selected parts are "Fixed jaw" and "Sliding jaw"/,
  );
  await expect(canvas).toHaveAttribute('data-chat-parts', 'object-1 object-2');
  await expect(footer).toHaveCount(0);
  const artifact = result.structuredContent?.artifact as { id: string };
  await expect.poll(() => getSelection(artifact.id)).toMatchObject({ parts });
  const groupImage = (await getVisualContext(identity)).image;
  expect(groupImage).toBeTruthy();
  await expect(attachment).toHaveAttribute('data-chat-context', /"includeImage":true/);
  // Hosts accepting text context can retrieve the automatically refreshed image through MCP.
  expect(await attachment.getAttribute('data-chat-image')).toBe('');
  await page.screenshot({ path: 'test-results/bench-vise.png' });

  const syncCount = Number(await attachment.getAttribute('data-sync-count'));
  await canvas.click({ position: fixed, modifiers: ['Shift'] });
  await expect
    .poll(async () => Number(await attachment.getAttribute('data-sync-count')))
    .toBeGreaterThan(syncCount);
  const pendingGroup = await getVisualContext(identity);
  expect(pendingGroup.snapshot).toMatchObject({ selected: { parts } });
  expect(pendingGroup.image).toBe(groupImage);
  await expect(attachment).toHaveAttribute(
    'data-chat-context',
    /selected parts are "Fixed jaw" and "Sliding jaw"/,
  );
  await canvas.dblclick({ position: sliding });
  await expect
    .poll(async () => (await getView(identity))?.snapshot)
    .toMatchObject({
      selected: { parts: [parts[0]] },
    });
  await expect(attachment).toHaveAttribute('data-chat-context', /selected part is "Fixed jaw"/);
  await expect(canvas).toHaveAttribute('data-chat-parts', 'object-1');
  await expect(canvas).not.toHaveAttribute('data-selected-part', /.+/);
  const removed = await getVisualContext(identity);
  expect(removed).toMatchObject({ imageMatchesSnapshot: true });
  expect(removed.image).not.toBe(groupImage);
  await canvas.click({ position: sliding });
  await expect.poll(() => getSelection(artifact.id)).toMatchObject({ parts: [parts[1]] });
  expect((await getView(identity))?.snapshot).toMatchObject({ selected: { parts: [parts[0]] } });
  await canvas.dblclick({ position: sliding });
  await expect(attachment).toHaveAttribute(
    'data-chat-context',
    /selected parts are "Fixed jaw" and "Sliding jaw"/,
  );
  await expect(canvas).toHaveAttribute('data-chat-parts', 'object-1 object-2');
  await canvas.dblclick({ position: fixed });
  await expect(canvas).toHaveAttribute('data-chat-parts', 'object-2');
  expect((await getView(identity))?.snapshot).toMatchObject({ selected: { parts: [parts[1]] } });
  await canvas.dblclick({ position: sliding });
  await expect(attachment).toHaveAttribute('data-chat-context', '');
  await expect(canvas).not.toHaveAttribute('data-selected-part', /.+/);
  await expect(canvas).not.toHaveAttribute('data-chat-parts', /.+/);
  await expect
    .poll(
      async () =>
        (await client.callTool({ name: 'artifact_get_view', arguments: identity })).isError,
    )
    .toBe(true);
  await expect(footer).toHaveCount(0);
});

test('successive double-clicks and Shift-selected groups accumulate in chat context', async ({
  page,
}) => {
  const input = { path: 'bench-vise.glb' };
  const result = await client.callTool({ name: 'artifact_open', arguments: input });
  const frame = await openEmbedded(page, { input, result, chatContext: true, imageContext: true });
  const canvas = await frontView(frame);
  const bounds = (await canvas.boundingBox())!;
  const fixed = { x: bounds.width * 0.37, y: bounds.height * 0.46 };
  const sliding = { x: bounds.width * 0.63, y: bounds.height * 0.46 };
  const base = { x: bounds.width * 0.5, y: bounds.height * 0.59 };
  await page.evaluate(() => {
    const call = window.callMcp;
    window.callMcp = async (params) => {
      if (params.name === 'artifact_share_view') {
        document.documentElement.dataset.sharePending = 'true';
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      return call(params);
    };
  });
  await canvas.dblclick({ position: fixed });
  await expect(page.locator('html')).toHaveAttribute('data-share-pending', 'true');
  await canvas.dblclick({ position: sliding });
  const identity = await readPanelReference(page, frame);
  await expect
    .poll(() => getVisualContext(identity))
    .toMatchObject({
      imageMatchesSnapshot: true,
      snapshot: { selected: { parts: [{ objectId: 'object-1' }, { objectId: 'object-2' }] } },
    });
  await expect(canvas).toHaveAttribute('data-chat-parts', 'object-1 object-2');

  await canvas.click({ position: base });
  await expect(canvas).toHaveAttribute('data-selected-part', 'object-0');
  await canvas.click({ position: fixed, modifiers: ['Shift'] });
  await canvas.dblclick({ position: fixed });
  const group = {
    selected: {
      parts: [{ objectId: 'object-1' }, { objectId: 'object-2' }, { objectId: 'object-0' }],
    },
  };
  await expect.poll(async () => (await getView(identity))?.snapshot).toMatchObject(group);
  await expect(canvas).toHaveAttribute('data-chat-parts', 'object-1 object-2 object-0');
  await canvas.dblclick({ position: fixed });
  await expect
    .poll(async () => (await getView(identity))?.snapshot)
    .toMatchObject({
      selected: { parts: [{ objectId: 'object-2' }, { objectId: 'object-0' }] },
    });
  await expect(canvas).toHaveAttribute('data-chat-parts', 'object-2 object-0');
  await canvas.dblclick({ position: fixed });
  await expect
    .poll(async () => (await getView(identity))?.snapshot)
    .toMatchObject({
      selected: {
        parts: [{ objectId: 'object-2' }, { objectId: 'object-0' }, { objectId: 'object-1' }],
      },
    });
  await expect(page.locator('html')).toHaveAttribute(
    'data-chat-context',
    /selected parts are "Sliding jaw", "Base", and "Fixed jaw"/,
  );
  await canvas.screenshot({ path: 'test-results/multiple-context-parts.png' });
});

test('unnamed parts keep their highlighted image current in chat and MCP', async ({ page }) => {
  const source = await readFile(resolve('test/fixtures/artifacts/bench-vise.glb'));
  const jsonLength = source.readUInt32LE(12);
  const model = JSON.parse(source.subarray(20, 20 + jsonLength).toString());
  for (const node of model.nodes) delete node.name;
  const text = Buffer.from(JSON.stringify(model));
  const json = Buffer.alloc(Math.ceil(text.length / 4) * 4, 0x20);
  text.copy(json);
  const unnamed = Buffer.concat([source.subarray(0, 20), json, source.subarray(20 + jsonLength)]);
  unnamed.writeUInt32LE(unnamed.length, 8);
  unnamed.writeUInt32LE(json.length, 12);

  const input = { file: { name: 'unnamed.glb', resourceUri: 'host-resource://unnamed-model' } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    fileResource: {
      uri: input.file.resourceUri,
      mimeType: 'model/gltf-binary',
      blob: unnamed.toString('base64'),
    },
    chatContext: true,
    imageContext: true,
  });
  const canvas = await frontView(frame);
  const bounds = (await canvas.boundingBox())!;
  const fixed = { x: bounds.width * 0.37, y: bounds.height * 0.46 };
  const sliding = { x: bounds.width * 0.63, y: bounds.height * 0.46 };
  await canvas.click({ position: fixed });
  await canvas.dblclick({ position: fixed });
  const identity = await readPanelReference(page, frame);
  const first = await getVisualContext(identity);
  expect(first).toMatchObject({
    imageMatchesSnapshot: true,
    snapshot: { selected: { objectId: 'object-1', objectName: 'mesh_1' } },
  });
  expect(first.image).toBeTruthy();
  await writeFile('test-results/unnamed-fixed-context.jpg', Buffer.from(first.image!, 'base64'));
  const chatImage = () => page.locator('html').getAttribute('data-chat-image');
  await expect.poll(chatImage).toBe(first.image);

  const syncCount = Number(await page.locator('html').getAttribute('data-sync-count'));
  await canvas.click({ position: sliding });
  await expect(canvas).toHaveAttribute('data-selected-part', 'object-2');
  await expect
    .poll(async () => Number(await page.locator('html').getAttribute('data-sync-count')))
    .toBeGreaterThan(syncCount);
  const pending = await getVisualContext(identity);
  expect(pending.snapshot).toMatchObject({ selected: { objectId: 'object-1' } });
  expect(pending.image).toBe(first.image);
  expect(await chatImage()).toBe(first.image);
  await canvas.dblclick({ position: sliding });
  await expect(canvas).toHaveAttribute('data-chat-parts', 'object-1 object-2');
  const second = await getVisualContext(identity);
  expect(second).toMatchObject({
    imageMatchesSnapshot: true,
    snapshot: { selected: { objectId: 'object-2', objectName: 'mesh_2' } },
  });
  expect(second.image).toBeTruthy();
  expect(second.image).not.toBe(first.image);
  await writeFile('test-results/unnamed-sliding-context.jpg', Buffer.from(second.image!, 'base64'));
  await expect.poll(chatImage).toBe(second.image);

  // Delay one sync to exercise several selection changes while a capture is in flight.
  await page.evaluate(() => {
    const call = window.callMcp;
    let delayed = false;
    window.callMcp = async (params) => {
      if (!delayed && params.name === 'artifact_sync_view' && params.arguments?.snapshot) {
        delayed = true;
        document.documentElement.dataset.delayedSync = 'pending';
        await new Promise((resolve) => setTimeout(resolve, 500));
        const result = await call(params);
        document.documentElement.dataset.delayedSync = 'done';
        return result;
      }
      return call(params);
    };
  });
  await canvas.dblclick({ position: sliding });
  await expect(page.locator('html')).toHaveAttribute('data-delayed-sync', 'pending');
  await canvas.dblclick({ position: sliding });
  await expect(page.locator('html')).toHaveAttribute('data-delayed-sync', 'done');
  await expect.poll(chatImage).toBe(second.image);
  await expect
    .poll(() => getVisualContext(identity))
    .toMatchObject({
      imageMatchesSnapshot: true,
      snapshot: { selected: { parts: [{ objectId: 'object-1' }, { objectId: 'object-2' }] } },
      image: second.image,
    });

  await canvas.click({ position: fixed });
  await changeView(identity, { kind: 'set_color', objectId: 'object-2', color: '#ff0000' });
  const recolored = await getVisualContext(identity);
  expect(recolored.snapshot).toMatchObject({ selected: { objectId: 'object-2' } });
  expect(recolored.image).not.toBe(second.image);
  await expect(canvas).toHaveAttribute('data-selected-part', 'object-1');
  await expect.poll(chatImage).toBe(recolored.image);
  await writeFile(
    'test-results/committed-selection-context.jpg',
    Buffer.from(recolored.image!, 'base64'),
  );
  await canvas.press('Escape');
  await expect(canvas).toHaveAttribute('data-chat-parts', 'object-1 object-2');
  expect((await getView(identity))?.snapshot).toMatchObject({ selected: { objectId: 'object-2' } });
});

test('Codex gets none of the Claude-only behaviour', async ({ page }) => {
  const names = async (mcp: Client) => (await mcp.listTools()).tools.map(({ name }) => name);
  expect(await names(client)).not.toEqual(expect.arrayContaining(['artifact_panel_poll']));
  expect(await names(client)).not.toEqual(expect.arrayContaining(['artifact_panel_read']));
  expect(await names(claudeClient)).toEqual(
    expect.arrayContaining(['artifact_panel_poll', 'artifact_panel_read', 'artifact_panel_edit']),
  );

  const input = { path: 'bench-vise.glb' };
  const result = await client.callTool({ name: 'artifact_open', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    chatContext: true,
    imageContext: true,
    theme: 'dark',
    styles: { variables: { '--color-background-primary': '#181819' } },
  });
  await page.evaluate(() => {
    const call = window.callMcp;
    window.callMcp = (params) => {
      if (params.name === 'artifact_panel_poll') document.documentElement.dataset.panelPolls = '1';
      return call(params);
    };
  });
  await expect(frame.locator('html')).toHaveCSS('background-color', 'rgb(24, 24, 25)');
  const canvas = await frontView(frame);
  const bounds = (await canvas.boundingBox())!;
  await canvas.dblclick({ position: { x: bounds.width * 0.37, y: bounds.height * 0.46 } });
  const identity = await readPanelReference(page, frame);
  await getView(identity);
  // Longer than Claude's release delay: in Codex the share and its highlight stay.
  await page.waitForTimeout(22_000);
  await expect(canvas).toHaveAttribute('data-chat-parts', 'object-1');
  await getView(identity);
  await expect(page.locator('html')).not.toHaveAttribute('data-panel-polls', '1');
  await expect(frame.locator('html')).not.toHaveAttribute('data-host', /.+/);
});

test('Claude reaches the panel tools through the server', async ({ page }) => {
  const input = { path: 'bench-vise.glb' };
  const result = await claudeClient.callTool({ name: 'artifact_open', arguments: input });
  const artifactId = (result.structuredContent as any).artifact.id;
  await openEmbedded(page, { input, result }, claudeClient);
  const panel = (name: string) =>
    claudeClient.callTool({ name: 'artifact_panel_read', arguments: { name, artifactId } });
  const listed = await panel('tesseract_list_tools');
  expect(listed.isError).toBeFalsy();
  const names = (listed.structuredContent as any).tools.map(({ name }: { name: string }) => name);
  expect(names).toContain('tesseract_stage_fast_edit');
  expect(names).not.toContain('tesseract_patch_file');
  expect((listed.structuredContent as any).tools[0]).not.toHaveProperty('inputSchema');
  const one = await claudeClient.callTool({
    name: 'artifact_panel_read',
    arguments: {
      name: 'tesseract_list_tools',
      artifactId,
      arguments: { name: 'tesseract_stage_fast_edit' },
    },
  });
  expect((one.structuredContent as any).tools).toMatchObject([
    { name: 'tesseract_stage_fast_edit', inputSchema: { type: 'object' } },
  ]);
  expect((await panel('tesseract_read_view')).structuredContent).toMatchObject({ artifactId });
  expect((await panel('tesseract_stage_fast_edit')).isError).toBe(true);
});

test('Claude clears a share when the chat reads it and closes it once the chat goes quiet', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const input = { path: 'bench-vise.glb' };
  const result = await claudeClient.callTool({ name: 'artifact_open', arguments: input });
  const frame = await openEmbedded(
    page,
    { input, result, chatContext: true, imageContext: true, fullscreen: true },
    claudeClient,
  );
  await expect(frame.locator('html')).toHaveAttribute('data-host', 'claude');
  await expect(frame.locator('html')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  // Claude moves a preview with its own header control, so the viewer offers no expand button.
  await expect(frame.getByRole('button', { name: 'Enter fullscreen', exact: true })).toHaveCount(0);
  const canvas = await frontView(frame);
  const bounds = (await canvas.boundingBox())!;
  const fixed = { x: bounds.width * 0.37, y: bounds.height * 0.46 };
  const sliding = { x: bounds.width * 0.63, y: bounds.height * 0.46 };
  await canvas.dblclick({ position: fixed });
  const identity = await readPanelReference(page, frame);
  await expect(canvas).toHaveAttribute('data-chat-parts', 'object-1');
  const read = (view = identity) =>
    claudeClient.callTool({ name: 'artifact_get_view', arguments: view });
  expect((await read()).isError).toBeFalsy();

  // The highlight and the chat context go as soon as the chat has read the share.
  await expect(canvas).not.toHaveAttribute('data-chat-parts', /.+/, { timeout: 5_000 });
  await expect(canvas).not.toHaveAttribute('data-selected-part', /.+/);
  await expect(page.locator('html')).toHaveAttribute('data-chat-context', '');

  // The view still serves the chat: it keeps the selection and takes a preview change.
  expect((await read()).structuredContent).toMatchObject({
    snapshot: { selected: { parts: [{ objectId: 'object-1' }] } },
  });
  const queued = await claudeClient.callTool({
    name: 'artifact_change_view',
    arguments: { ...identity, action: { kind: 'highlight_part', objectId: 'object-2' } },
  });
  const id = queued.structuredContent?.commandId;
  await expect.poll(async () => (await read()).structuredContent?.lastResult).toMatchObject({ id });

  // The next share starts on a new view with only its own part.
  await canvas.dblclick({ position: sliding });
  await expect(canvas).toHaveAttribute('data-chat-parts', 'object-2');
  const next = await readPanelReference(page, frame);
  expect(next.viewId).not.toBe(identity.viewId);
  expect((await read(next)).structuredContent).toMatchObject({
    snapshot: { selected: { parts: [{ objectId: 'object-2' }] } },
  });
  await expect.poll(async () => (await read()).isError).toBe(true);

  // Both views are closed once the chat has been quiet for the release delay.
  await page.waitForTimeout(22_000);
  expect((await read(next)).isError).toBe(true);
});

for (const imageOnly of [false, true]) {
  test(`host × removal clears highlights for ${imageOnly ? 'an image block' : 'the whole context'}`, async ({
    page,
  }) => {
    const input = { path: 'bench-vise.glb' };
    const result = await client.callTool({ name: 'artifact_open', arguments: input });
    const frame = await openEmbedded(page, {
      input,
      result,
      chatContext: true,
      imageContext: true,
      contextLifecycle: true,
    });
    const canvas = await frontView(frame);
    const bounds = (await canvas.boundingBox())!;
    const fixed = { x: bounds.width * 0.37, y: bounds.height * 0.46 };
    const sliding = { x: bounds.width * 0.63, y: bounds.height * 0.46 };
    await canvas.dblclick({ position: fixed });
    const identity = await readPanelReference(page, frame);
    await expect(canvas).toHaveAttribute('data-chat-parts', 'object-1');
    expect(JSON.parse((await page.locator('html').getAttribute('data-attachments'))!)).toEqual([
      { type: 'image', 'openai/group': { title: 'bench-vise.glb' }, 'openai/title': 'Fixed jaw' },
    ]);
    await page
      .getByRole('button', {
        name: imageOnly ? 'Remove context image' : 'Remove context',
        exact: true,
      })
      .click();
    await expect(page.locator('html')).toHaveAttribute('data-chat-context', '');
    await expect(page.locator('html')).toHaveAttribute('data-chat-image', '');
    await expect(canvas).not.toHaveAttribute('data-chat-parts', /.+/);
    await expect(canvas).not.toHaveAttribute('data-selected-part', /.+/);
    await expect
      .poll(
        async () =>
          (await client.callTool({ name: 'artifact_get_view', arguments: identity })).isError,
      )
      .toBe(true);
    await canvas.screenshot({
      path: `test-results/context-removed-${imageOnly ? 'image' : 'all'}.png`,
    });

    await canvas.click({ position: sliding });
    await expect(page.locator('html')).toHaveAttribute('data-chat-context', '');
    await canvas.dblclick({ position: sliding });
    const next = await readPanelReference(page, frame);
    expect(next.viewId).not.toBe(identity.viewId);
    await expect(canvas).toHaveAttribute('data-chat-parts', 'object-2');
    expect((await getView(next))?.snapshot).toMatchObject({
      selected: { parts: [{ objectId: 'object-2' }] },
    });
  });
}

test('host × during an update stays removed when its acknowledgement arrives', async ({ page }) => {
  const input = { path: 'bench-vise.glb' };
  const result = await client.callTool({ name: 'artifact_open', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    chatContext: true,
    imageContext: true,
    contextLifecycle: true,
    contextUpdateDelayMs: 1000,
  });
  const canvas = await frontView(frame);
  const bounds = (await canvas.boundingBox())!;
  await canvas.dblclick({ position: { x: bounds.width * 0.37, y: bounds.height * 0.46 } });
  await expect(page.locator('html')).toHaveAttribute('data-context-delayed', 'true');
  await page.getByRole('button', { name: 'Remove context', exact: true }).click();
  await expect(canvas).not.toHaveAttribute('data-selected-part', /.+/);
  await expect(canvas).not.toHaveAttribute('data-chat-parts', /.+/);
  await expect(page.locator('html')).toHaveAttribute('data-chat-context', '');
  await canvas.dblclick({ position: { x: bounds.width * 0.63, y: bounds.height * 0.46 } });
  const identity = await readPanelReference(page, frame);
  await expect(page.locator('html')).toHaveAttribute('data-context-delayed', 'done');
  await expect(canvas).toHaveAttribute('data-chat-parts', 'object-2');
  expect((await getView(identity))?.snapshot).toMatchObject({
    selected: { parts: [{ objectId: 'object-2' }] },
  });
  await expect(frame.locator('footer')).toHaveCount(0);
});

test.describe('touch selection', () => {
  test.use({ hasTouch: true });

  test('double-tap shares a part with chat', async ({ page }) => {
    const input = { path: 'bench-vise.glb' };
    const result = await client.callTool({ name: 'artifact_open', arguments: input });
    const frame = await openEmbedded(page, { input, result, chatContext: true });
    const canvas = await frontView(frame);
    const bounds = (await canvas.boundingBox())!;
    const position = { x: bounds.width * 0.37, y: bounds.height * 0.46 };
    const tap = () => page.touchscreen.tap(bounds.x + position.x, bounds.y + position.y);
    await tap();
    await tap();
    const identity = await readPanelReference(page, frame);
    expect(JSON.parse((await page.locator('html').getAttribute('data-attachments'))!)).toEqual([
      { type: 'text', 'openai/group': { title: 'bench-vise.glb' }, 'openai/title': 'Fixed jaw' },
    ]);
    expect((await getView(identity))?.snapshot).toMatchObject({
      selected: { parts: [{ objectName: 'Fixed jaw' }] },
    });
    await tap();
    await tap();
    await expect(page.locator('html')).toHaveAttribute('data-chat-context', '');
    await expect(canvas).not.toHaveAttribute('data-chat-parts', /.+/);
    await expect(canvas).not.toHaveAttribute('data-selected-part', /.+/);
  });
});

test('chat recolors a GLB opened by the host and saves a copy from the same panel', async ({
  page,
}) => {
  const name = 'bracket.glb';
  const input = { file: { name, resourceUri: 'host-resource://shared-bracket' } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    fileResource: {
      uri: input.file.resourceUri,
      mimeType: 'model/gltf-binary',
      blob: await readFile(resolve('test/fixtures/artifacts', name), 'base64'),
    },
    chatContext: true,
    download: true,
  });
  const { canvas, position } = await selectModel(frame);
  const save = frame.getByRole('button', { name: 'Save copy', exact: true });
  await expect(save).toHaveCount(0);
  await expect(frame.locator('footer')).toHaveCount(0);
  await canvas.dblclick({ position });
  const identity = await readPanelReference(page, frame);
  const view = await getView(identity);
  expect(view?.snapshot).toMatchObject({
    name,
    selected: { objectId: expect.any(String) },
  });
  const image = await client.callTool({
    name: 'artifact_get_view',
    arguments: { ...identity, includeImage: true },
  });
  expect(image.content).toEqual(
    expect.arrayContaining([expect.objectContaining({ type: 'image' })]),
  );
  const objectId = (view?.snapshot as { selected: { objectId: string } }).selected.objectId;
  const stale = await client.callTool({
    name: 'artifact_change_view',
    arguments: {
      ...identity,
      revision: 'older',
      action: { kind: 'set_color', objectId, color: '#ff0000' },
    },
  });
  expect(stale.isError).toBe(true);
  await changeView(identity, { kind: 'set_color', objectId, color: '#ff0000' });
  expect((await getView(identity))?.snapshot).toMatchObject({
    context: {
      objects: expect.arrayContaining([
        expect.objectContaining({
          id: objectId,
          name: expect.any(String),
          color: '#ff0000',
          textured: false,
        }),
      ]),
    },
  });
  await expect(frame.getByLabel('Part color')).toHaveCount(0);
  await expect(frame.getByRole('button', { name: /undo/i })).toHaveCount(0);
  expect((await getView(identity))?.hasSharedImage).toBe(true);
  expect((await getView(identity))?.imageMatchesSnapshot).toBe(true);
  const automaticImage = await client.callTool({
    name: 'artifact_get_view',
    arguments: { ...identity, includeImage: true },
  });
  const imageBytes = (response: typeof image) =>
    response.content?.find((item) => item.type === 'image')?.data;
  expect(imageBytes(automaticImage)).toBeTruthy();
  expect(imageBytes(automaticImage)).not.toBe(imageBytes(image));
  await changeView(identity, { kind: 'capture' });
  const updatedImage = await client.callTool({
    name: 'artifact_get_view',
    arguments: { ...identity, includeImage: true },
  });
  expect(imageBytes(updatedImage)).toBeTruthy();
  expect(imageBytes(updatedImage)).not.toBe(imageBytes(image));
  await canvas.click({ position: { x: 8, y: 8 } });
  await expect(canvas).not.toHaveAttribute('data-selected-part', /.+/);
  expect((await getView(identity))?.snapshot).toMatchObject({ selected: { objectId } });
  await save.click();
  await expect(page.locator('html')).toHaveAttribute('data-download', /bracket-edited\.glb/);
  const dataTransfer = await frame.locator('main').evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['Next file'], 'notes.txt', { type: 'text/plain' }));
    return transfer;
  });
  await frame.locator('main').dispatchEvent('drop', { dataTransfer });
  await expect(frame.getByLabel('Text preview')).toHaveText('Next file');
  await expect
    .poll(
      async () =>
        (await client.callTool({ name: 'artifact_get_view', arguments: identity })).isError,
    )
    .toBe(true);
});

test('MCAP double-click shares the visible frame and keeps it pinned when chat seeks', async ({
  page,
}) => {
  const name = 'cameras.mcap';
  const input = { file: { name, resourceUri: 'host-resource://shared-camera' } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    boundFilePath: resolve(temp, name),
    chatContext: true,
    imageContext: true,
    browserFullscreen: true,
  });
  const video = frame.getByLabel('Recorded camera video');
  await expect(video).toHaveAttribute('data-frame-timestamp-ns', '42000000000');
  await expect(frame.getByRole('button', { name: 'Select video timestamp' })).toHaveCount(0);
  await expect(frame.getByText('Review options', { exact: true })).toHaveCount(0);
  await expect(video).toHaveJSProperty('controls', true);
  expect(await video.evaluate((element) => element.ownerDocument.fullscreenEnabled)).toBe(true);
  await seekCamera(video, 0.125);
  await expect(video).toHaveAttribute('data-frame-timestamp-ns', '42100000000');
  const frontTopic = frame.getByRole('button', { name: '/camera/front', exact: true });
  await frontTopic.click();
  await expect(page.locator('html')).not.toHaveAttribute('data-chat-context', /"viewId"/);
  await frontTopic.dblclick();
  await expect(page.locator('html')).toHaveAttribute(
    'data-attachments',
    /"openai\/title":"\/camera\/front"/,
  );
  const topicIdentity = await readPanelReference(page, frame);
  expect((await getView(topicIdentity))?.snapshot).toMatchObject({
    selected: { timestampNs: '42125000000', item: { label: '/camera/front' } },
  });
  await video.dblclick();
  const identity = await readPanelReference(page, frame);
  expect(identity).toEqual(topicIdentity);
  await expect(page.locator('html')).toHaveAttribute(
    'data-chat-context',
    /42100000000 ns.*\/camera\/front/,
  );
  expect(await video.evaluate((element) => !!element.ownerDocument.fullscreenElement)).toBe(false);
  expect(await video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(0.125);
  const first = await getVisualContext(identity);
  await expect(video).toHaveJSProperty('paused', true);
  const snapshot = first.snapshot as {
    recording: { topics: { name: string; id: number }[] };
  };
  const front = snapshot.recording.topics.find((topic) => topic.name === '/camera/front')!.id;
  const side = snapshot.recording.topics.find((topic) => topic.name === '/camera/side')!.id;
  expect(first.image).toBeTruthy();
  expect(first).toMatchObject({
    imageMatchesSnapshot: true,
    snapshot: { selected: { timestampNs: '42100000000', channelId: front } },
  });
  const range = { startNs: '42100000000', endNs: '42700000000' };
  await changeView(identity, {
    kind: 'mcap_view',
    cameraChannelId: side,
    timestampNs: '42300000000',
    range,
    channelIds: [side],
  });
  await expect(video).toHaveAttribute('data-camera', '/camera/side');
  await expect(video).toHaveAttribute('data-frame-timestamp-ns', '42300000000');
  expect(await getVisualContext(identity)).toMatchObject({
    image: first.image,
    imageMatchesSnapshot: true,
    snapshot: {
      context: { timestampNs: '42300000000', cameraChannelId: side, range, channelIds: [side] },
      selected: { timestampNs: '42100000000', channelId: front },
    },
  });
  await changeView(identity, { kind: 'mcap_sample', channelId: side, ...range, limit: 2 });
  expect((await getView(identity))?.lastResult).toMatchObject({
    samples: [
      { channelId: side, timestampNs: expect.any(String), value: expect.any(String) },
      { channelId: side, timestampNs: expect.any(String), value: expect.any(String) },
    ],
  });
  await video.dblclick();
  await expect(page.locator('html')).toHaveAttribute(
    'data-chat-context',
    /42300000000 ns.*\/camera\/side/,
  );
  expect(await readPanelReference(page, frame)).toEqual(identity);
  const second = await getVisualContext(identity);
  expect(second.snapshot).toMatchObject({
    selected: { timestampNs: '42300000000', channelId: side },
  });
  expect(second.image).toBeTruthy();
  expect(second.image).not.toEqual(first.image);
  await changeView(identity, { kind: 'undo' });
  await expect(video).toHaveAttribute('data-camera', '/camera/front');
  await expect(video).toHaveAttribute('data-frame-timestamp-ns', '42100000000');
});
test('STEP tessellation renders using the bundled CAD decoder', async ({ page }) => {
  const frame = page.frameLocator('#app');
  for (const name of ['part.step', 'part.iges']) {
    await open(page, resolve(temp, name));
    await expect(frame.locator(readyModel)).toBeVisible({ timeout: 25000 });
    await expect(frame.getByRole('alert')).toHaveCount(0);
    const { canvas } = await pickVisiblePart(frame, true);
    await expect(canvas).toHaveAttribute('data-selected-part', /^object-\d+\/surface\/\d+$/);
  }
});
test('scientific data and ROS message readers inspect real fixtures', async ({ page }) => {
  await mockSiteTools(page);
  const frame = page.frameLocator('#app');
  for (const [path, expected] of [
    ['array.npy', 'row-major'],
    ['datasets.h5', 'temperature'],
    ['climate.nc', 'temperature'],
    ['scan.e57', 'e57Root'],
    ['telemetry.bag', '/temperature'],
  ]) {
    if (path === 'telemetry.bag') await page.setViewportSize({ width: 390, height: 800 });
    await open(page, `scientific/${path}`, path === 'telemetry.bag');
    await expect(frame.locator('pre').first()).toContainText(expected, { timeout: 25000 });
    if (path === 'scan.e57') {
      expect(
        await runSiteTool(frame, 'tesseract_change_view', {
          action: { kind: 'text_view', find: 'e57Root', wrap: true },
        }),
      ).toHaveProperty('message');
      await expect(frame.getByLabel('Data preview').locator('mark')).toHaveText('e57Root');
      await expect(frame.getByLabel('Data preview')).toHaveAttribute('data-wrap', 'true');
    }
    if (path === 'telemetry.bag') {
      const message = frame.getByLabel('Decoded message');
      const player = frame.getByRole('group', { name: 'Message controls' });
      const scrubber = player.getByRole('slider', { name: 'Message preview index' });
      await expect(player).toContainText('0:00.0 / 0:00.2');
      await player.getByRole('button', { name: 'Play preview' }).click();
      await expect(scrubber).not.toHaveValue('0');
      await scrubber.press('End');
      await expect(player.getByRole('button', { name: 'Play preview' })).toBeVisible();
      await expect(player).toContainText('0:00.2 / 0:00.2');
      await expect(message).toContainText('1200000000');
      expect(
        await runSiteTool(frame, 'tesseract_change_view', {
          action: { kind: 'playback', seek: '1000000000' },
        }),
      ).toHaveProperty('message');
      await expect(scrubber).toHaveValue('0');
      expect(
        await runSiteTool(frame, 'tesseract_change_view', {
          action: { kind: 'playback', step: 'next' },
        }),
      ).toHaveProperty('message');
      await expect(scrubber).toHaveValue('1');
      await scrubber.press('End');
      await message.dblclick();
      const identity = await readPanelReference(page, frame);
      expect((await getView(identity))?.snapshot).toMatchObject({
        selected: { timestampNs: '1200000000' },
      });
      await changeView(identity, { kind: 'playback', step: 'previous' });
      await expect(scrubber).toHaveValue('1');
      expect((await getView(identity))?.snapshot).toMatchObject({
        context: { kind: 'bag', index: 1 },
        selected: { timestampNs: '1200000000' },
      });
      await frame.locator('.message-player').screenshot({ path: 'test-results/rosbag-player.png' });
    }
    await expect(frame.getByRole('alert')).toHaveCount(0);
  }
});
test('LAS, compressed LAZ and VTK meshes render', async ({ page }) => {
  const frame = page.frameLocator('#app');
  for (const name of ['points.las', 'points.laz', 'surface.vtk', 'surface.vtp']) {
    await open(page, `scientific/${name}`);
    await expect(frame.locator(readyModel)).toBeVisible({ timeout: 25000 });
    await expect(frame.getByRole('alert')).toHaveCount(0);
  }
});

test('a fast rename uses the topic of the visible ROS message', async ({ page }) => {
  await mockSiteTools(page);
  const source = await readFile(resolve('test/fixtures/artifacts/scientific/telemetry.bag'));
  const frame = await openWritableFixture(page, 'telemetry.bag', source);
  await expect(frame.getByLabel('Decoded message')).toContainText('/temperature');
  await autosaveAgentFileEdit(
    frame,
    { kind: 'rename', name: '/sensor_temp' },
    'tesseract_stage_fast_edit',
  );
  await expect(frame.getByLabel('Decoded message')).toContainText('/sensor_temp');
  await expect
    .poll(() => runSiteTool(frame, 'tesseract_read_view'))
    .toMatchObject({
      snapshot: { context: { kind: 'bag', topic: '/sensor_temp' } },
    });
});

for (const name of ['robot.mcap', 'pyramid.ply'])
  test(`native file handoff opens ${name} without loopback access`, async ({ page }) => {
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === 'artifact_open_file')?._meta).toMatchObject({
      'openai/ui': {
        entrypoints: [{ type: 'file', extensions: expect.arrayContaining(['.mcap', '.ply']) }],
      },
    });
    const input = { file: { name, resourceUri: `host-resource://${name}` } };
    const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
    expect(result.isError).toBeFalsy();
    const frame = await openEmbedded(page, {
      input,
      result,
      fileResource: {
        uri: input.file.resourceUri,
        mimeType: 'application/octet-stream',
        blob: await readFile(resolve('test/fixtures/artifacts', name), 'base64'),
      },
    });
    await expect(frame.locator('main')).toHaveAccessibleName(name);
    if (name.endsWith('.mcap')) {
      await expect(frame.getByRole('slider', { name: 'Recording timeline' })).toBeVisible();
      await frame.getByRole('slider', { name: 'Recording timeline' }).fill('5000');
      await expect(frame.locator('footer')).toHaveCount(0);
    } else await expect(frame.locator(readyModel)).toBeVisible();
    await expect(frame.getByRole('alert')).toHaveCount(0);
  });

test('file registrations cover text and specialized formats while preserving media viewers', async () => {
  const { tools } = await client.listTools();
  const ui = tools.find((tool) => tool.name === 'artifact_open_file')?._meta?.['openai/ui'];
  expect(ui).toMatchObject({
    entrypoints: [
      {
        type: 'file',
        extensions: expect.arrayContaining([
          '.step',
          '.stp',
          '.iges',
          '.igs',
          '.laz',
          '.npy',
          '.h5',
          '.hdf5',
          '.nc',
          '.netcdf',
          '.bag',
          '.e57',
          '.mov',
          '.qt',
          '.m4v',
          '.mkv',
          '.3gp',
          '.3g2',
          '.weba',
          '.mka',
          '.gltf',
          '.tgz',
          '.whl',
          '.usd',
          '.usda',
          '.usdc',
          '.usdz',
          '.urdf',
          '.sdf',
          '.world',
          '.mjcf',
          '.dae',
          '.md',
          '.html',
          '.css',
          '.js',
          '.xml',
          '.csv',
        ]),
      },
    ],
  });
  const extensions = (ui as { entrypoints: { extensions: string[] }[] }).entrypoints[0].extensions;
  for (const extension of ['.stl', '.mp4', '.webm', '.ogv', '.mp3', '.png', '.pdf']) {
    expect(extensions).not.toContain(extension);
  }
});

test('native QuickTime preview shares by double-click and expands with its fullscreen icon', async ({
  page,
}) => {
  const input = { file: { name: 'quicktime.MOV', resourceUri: 'host-resource://quicktime' } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  expect(result.isError).toBeFalsy();
  // Remuxed from test/fixtures/artifacts/video.mp4 using avconvert's PresetPassthrough.
  const blob = await readFile(resolve('test/fixtures/quicktime.mov'), 'base64');
  const frame = await openEmbedded(page, {
    input,
    result,
    fileResource: { uri: input.file.resourceUri, mimeType: 'application/octet-stream', blob },
    chatContext: true,
    imageContext: true,
    browserFullscreen: true,
  });
  const video = frame.locator('video');
  await expect(video).toBeVisible();
  await video.evaluate((element: HTMLVideoElement) => {
    element.muted = true;
    return element.play();
  });
  await expect
    .poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime))
    .toBeGreaterThan(0);
  await video.evaluate((element: HTMLVideoElement) => element.pause());
  await seekCamera(video, 0.5);
  await expect(video).toHaveJSProperty('seeking', false);
  await video.dblclick();
  const identity = await readPanelReference(page, frame);
  expect((await getVisualContext(identity)).snapshot).toMatchObject({
    selected: { item: { id: 'time:0.500' } },
  });
  expect(await video.evaluate((element) => element.ownerDocument.fullscreenElement)).toBeNull();
  await expect(video).toHaveJSProperty('paused', true);

  // Playwright locators cannot see the browser's own media controls.
  await video.hover();
  const child = await (await page.locator('#app').elementHandle())!.contentFrame();
  // Chrome may put the sandboxed app in a separate renderer process.
  const session = await page
    .context()
    .newCDPSession(child!)
    .catch((error: Error) => {
      if (
        !/part of the parent frame.s session|does not have a separate CDP session/i.test(
          error.message,
        )
      )
        throw error;
      return page.context().newCDPSession(page);
    });
  await session.send('DOM.enable');
  const { nodes } = await session.send('DOM.getFlattenedDocument', { depth: -1, pierce: true });
  const icon = nodes.find(
    ({ attributes }) =>
      attributes?.includes('-webkit-media-controls-fullscreen-button') &&
      !attributes.includes('aria-hidden'),
  );
  expect(icon).toBeDefined();
  const { model } = await session.send('DOM.getBoxModel', { nodeId: icon!.nodeId });
  const [left, top, , , right, bottom] = model.content;
  await page.mouse.click((left + right) / 2, (top + bottom) / 2);
  await expect.poll(() => video.evaluate((element) => element.matches(':fullscreen'))).toBe(true);
  await session.detach();
});

test('native panel renders glTF with an embedded mesh', async ({ page }) => {
  const glb = await readFile(resolve('test/fixtures/artifacts/bracket.glb'));
  const jsonEnd = 20 + glb.readUInt32LE(12);
  const gltf = JSON.parse(glb.toString('utf8', 20, jsonEnd));
  gltf.buffers[0].uri = `data:application/octet-stream;base64,${glb.subarray(jsonEnd + 8).toString('base64')}`;
  const input = { file: { name: 'bracket.gltf', resourceUri: 'host-resource://bracket.gltf' } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  expect(result.isError).toBeFalsy();
  const blob = Buffer.from(JSON.stringify(gltf)).toString('base64');
  const frame = await openEmbedded(page, {
    input,
    result,
    fileResource: { uri: input.file.resourceUri, mimeType: 'model/gltf+json', blob },
  });
  await expect(frame.locator(readyModel)).toBeVisible();
});

for (const [path, preview] of [
  ['part.step', 'model'],
  ['part.iges', 'model'],
  ['points.laz', 'model'],
  ['array.npy', 'row-major'],
  ['climate.nc', 'temperature'],
  ['datasets.h5', 'temperature'],
  ['scan.e57', 'e57Root'],
  ['telemetry.bag', '/temperature'],
])
  test(`native panel previews ${path}`, async ({ page }) => {
    const source = path.startsWith('part.')
      ? resolve(temp, path)
      : resolve('test/fixtures/artifacts/scientific', path);
    const input = { file: { name: path, resourceUri: `host-resource://${path}` } };
    const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
    expect(result.isError).toBeFalsy();
    const frame = await openEmbedded(page, {
      input,
      result,
      fileResource: {
        uri: input.file.resourceUri,
        mimeType: 'application/octet-stream',
        blob: await readFile(source, 'base64'),
      },
    });
    if (preview === 'model') await expect(frame.locator(readyModel)).toBeVisible();
    else await expect(frame.locator('pre').first()).toContainText(preview);
    await expect(frame.getByRole('alert')).toHaveCount(0);
  });

test('native host blob plays the synthetic recording with zstd chunks', async ({ page }) => {
  const bytes = await readFile(resolve(temp, 'cameras.mcap'));
  const input = { file: { name: 'cameras.mcap', resourceUri: 'host-resource://cameras' } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    fileResource: {
      uri: input.file.resourceUri,
      mimeType: 'application/octet-stream',
      blob: bytes.toString('base64'),
    },
  });
  await expect(frame.locator('main')).toHaveAccessibleName(input.file.name);
  await expect(frame.locator('.recording-summary, .camera-detail')).toHaveCount(0);
  await expect(frame.getByRole('combobox', { name: 'Recording topic' })).toHaveCount(0);
  await expect(frame.locator('.camera-screen .preview-pane-title')).toHaveText('/camera/front');
  await expect(frame.getByRole('button', { name: /(?:previous|next) frame/i })).toHaveCount(0);
  await expect(frame.getByRole('button', { name: '/camera/side', exact: true })).toBeVisible();
  await expect(frame.getByRole('slider', { name: 'Recording timeline' })).toHaveCount(0);
  await expect(frame.getByText('Timestamp', { exact: true })).toHaveCount(0);
  await expect(frame.getByRole('alert')).toHaveCount(0);
  await checkCameraPlayback(frame);
  await page.screenshot({ path: 'test-results/native-camera-summary.png' });
});

test('native panel shares timestamps from a narrow side panel', async ({ page }) => {
  const path = resolve(temp, 'cameras.mcap');
  await page.setViewportSize({ width: 390, height: 820 });
  const input = { file: { name: 'cameras.mcap', resourceUri: 'host-resource://narrow-cameras' } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    boundFilePath: path,
    theme: 'light',
    styles: {
      variables: { '--color-background-primary': '#fdfbf9', '--color-text-primary': '#252525' },
    },
  });
  await expect(frame.locator('html')).toHaveCSS('background-color', 'rgb(253, 251, 249)');
  const video = frame.getByLabel('Recorded camera video');
  await expect(video).toHaveJSProperty('controls', true);
  const side = frame.getByRole('button', { name: '/camera/side', exact: true });
  await side.press('Space');
  await expect(side).toBeFocused();
  await expect(frame.locator('.camera-screen .preview-pane-title')).toHaveText('/camera/side');
  await frame.getByRole('button', { name: '/camera/front', exact: true }).click();
  const bounds = (await video.boundingBox())!;
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  await expect(frame.getByRole('button', { name: 'Select video timestamp' })).toHaveCount(0);
  await expect(frame.getByText('Review options', { exact: true })).toHaveCount(0);
  await checkCameraPlayback(frame);
  const inspection = await client.callTool({ name: 'artifact_inspect', arguments: { path } });
  const artifactId = (inspection.structuredContent as any).artifact.id;
  const selection = await client.callTool({
    name: 'artifact_get_selection',
    arguments: { artifactId },
  });
  expect(selection.structuredContent?.selection).toMatchObject({
    timestampNs: '42100000000',
    channelId: 1,
  });
  await page.screenshot({ path: 'test-results/native-camera-narrow-light.png' });
});

async function seekCamera(video: Locator, time: number) {
  await video.evaluate((element: HTMLVideoElement, target) => {
    element.currentTime = target;
  }, time);
}

async function checkCameraPlayback(view: FrameLocator) {
  const video = view.getByLabel('Recorded camera video');
  await expect(video).toHaveJSProperty('controls', true);
  await expect(video).toHaveAttribute('data-frame-timestamp-ns', '42000000000');
  const fingerprint = () =>
    video.evaluate((element: HTMLVideoElement) => {
      const stamp = document.createElement('canvas');
      stamp.width = element.videoWidth;
      stamp.height = element.videoHeight;
      const context = stamp.getContext('2d')!;
      context.drawImage(element, 0, 0);
      const p = context.getImageData(0, 0, stamp.width, stamp.height).data;
      let sum = 0;
      for (let i = 0; i < p.length; i += 4)
        sum = (sum + p[i] * (i + 1) + p[i + 1] * 3 + p[i + 2] * 7) % 2147483647;
      return sum;
    });
  expect(await fingerprint()).toBeGreaterThan(0);
  await video.evaluate((element: HTMLVideoElement) => element.play());
  await expect
    .poll(async () => BigInt((await video.getAttribute('data-frame-timestamp-ns')) ?? '0'))
    .toBeGreaterThan(42200000000n);
  await video.evaluate((element: HTMLVideoElement) => element.pause());
  await expect(video).toHaveJSProperty('paused', true);
  await seekCamera(video, 0.525);
  await expect(video).toHaveAttribute('data-frame-timestamp-ns', '42500000000');
  const cameraPixels = await fingerprint();
  await view.getByRole('button', { name: '/camera/side', exact: true }).click();
  await expect(video).toHaveAttribute('data-camera', '/camera/side');
  await expect(video).toHaveAttribute('data-frame-timestamp-ns', '42500000000');
  expect(await fingerprint()).not.toBe(cameraPixels);
  await seekCamera(video, 0.125);
  await expect(video).toHaveAttribute('data-frame-timestamp-ns', '42100000000');
  await video.dblclick();
  expect(await video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(0.125);
  await expect(view.getByRole('alert')).toHaveCount(0);
}

test('camera video plays, pauses, seeks and switches cameras for an indexed workspace file', async ({
  page,
}) => {
  const frame = page.frameLocator('#app');
  const artifact = await open(page, resolve(temp, 'cameras.mcap'));
  await checkCameraPlayback(frame);
  const result = await client.callTool({
    name: 'artifact_get_selection',
    arguments: { artifactId: artifact.id },
  });
  expect(result.structuredContent?.selection).toMatchObject({
    timestampNs: '42100000000',
    channelId: 1,
  });
  await page.screenshot({ path: 'test-results/camera-video-playback.png' });
});

test('camera video uses native playback when the host has no WebCodecs decoder', async ({
  page,
}) => {
  const frame = page.frameLocator('#app');
  await page.addInitScript(() => {
    Object.defineProperty(window, 'VideoDecoder', { value: undefined });
  });
  await open(page, resolve(temp, 'cameras.mcap'));
  const video = frame.getByLabel('Recorded camera video');
  await expect(video).toHaveJSProperty('controls', true);
  await expect(video).toHaveAttribute('data-frame-timestamp-ns', '42000000000');
  await expect(frame.getByRole('alert')).toHaveCount(0);
});

test('DreamTac swaps same-height previews, keeps the playhead, and shares exact pose and gripper readings', async ({
  page,
}) => {
  const path = resolve('samples/external/dreamtac-cut-banana-episode-017.mcap');
  test.skip(!existsSync(path), 'Local DreamTac recording is optional.');
  await page.setViewportSize({ width: 500, height: 800 });
  const frame = await openNativeFixture(page, path);
  const video = frame.getByLabel('Recorded camera video');
  const topic = (name: string) => frame.getByRole('button', { name, exact: true });
  await expect(video).toHaveJSProperty('controls', true);
  const { height: videoHeight } = (await frame.locator('.camera-screen').boundingBox())!;
  await expect(frame.locator('.camera-screen .preview-pane-title')).toHaveText('/camera');
  await expect(frame.getByRole('button', { name: '/camera', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await seekCamera(video, 0.125);
  await expect(video).toHaveAttribute('data-frame-timestamp-ns', '1000000000100000000');
  await video.dblclick();
  const identity = await readPanelReference(page, frame);
  const shared = await getVisualContext(identity);
  expect(shared.snapshot).toMatchObject({
    selected: { timestampNs: '1000000000100000000' },
  });
  expect(shared.image).toBeTruthy();
  await video.hover();
  await video.screenshot({ path: 'test-results/dreamtac-native-video.png' });

  await seekCamera(video, 2.0125);
  await expect(video).toHaveAttribute('data-frame-timestamp-ns', '1000000002000000000');
  const gripper = frame.getByRole('button', { name: '/gripper.plot', exact: true });
  await gripper.click();
  const graph = frame.getByRole('slider', { name: '/gripper.plot timeline' });
  await expect(frame.locator('.mcap-plot .preview-pane-title')).toHaveText('/gripper.plot');
  await expect(video).toHaveCount(0);
  expect(
    (await frame.getByRole('region', { name: '/gripper.plot graph' }).boundingBox())!.height,
  ).toBe(videoHeight);
  await expect(graph).toHaveAttribute('aria-valuenow', '25');

  await graph.scrollIntoViewIfNeeded();
  const { x, y, width, height } = (await graph.boundingBox())!;
  const center = y + height / 2;
  await page.mouse.move(x + width * 0.1, center);
  await page.mouse.down();
  await page.mouse.move(x + width * 0.75, center, { steps: 6 });
  await page.mouse.up();
  await expect(graph).toHaveAttribute('aria-valuenow', '75');
  await topic('/camera').click();
  await expect(frame.getByRole('button', { name: '/camera', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect
    .poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime))
    .toBeCloseTo(6.04, 1);
  await topic('/gripper.plot').click();
  await expect(gripper).toHaveAttribute('aria-pressed', 'true');
  await expect(graph).toHaveAttribute('aria-valuenow', '75');
  expect((await getVisualContext(identity)).snapshot).toMatchObject({
    selected: { timestampNs: '1000000000100000000' },
  });

  await graph.dblclick({ position: { x: width * 0.49, y: height / 2 } });
  const selected = {
    timestampNs: '1000000003950000000',
    channelId: 8,
    item: {
      label: '/gripper.plot · opening',
      details: expect.stringMatching(/^opening = -?\d/),
    },
  };
  await expect
    .poll(async () => (await getVisualContext(identity)).snapshot)
    .toMatchObject({ selected });
  await expect(page.locator('html')).toHaveAttribute('data-chat-context', /opening = .*?/);
  await expect(graph.locator('.mcap-plot-shared')).toBeVisible();
  await page.screenshot({ path: 'test-results/dreamtac-telemetry.png' });
  await topic('/camera').click();
  await expect
    .poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime))
    .toBeCloseTo(3.95);
  await seekCamera(video, 6);
  await expect(video).toHaveAttribute('data-frame-timestamp-ns', '1000000006000000000');
  await topic('/gripper.plot').click();
  await expect(graph).toHaveAttribute('aria-valuenow', '75');
  expect((await getVisualContext(identity)).snapshot).toMatchObject({ selected });
  await page.getByRole('button', { name: 'Remove context', exact: true }).click();
  await expect(graph.locator('.mcap-plot-shared')).toHaveCount(0);

  await topic('/end-effector-pose').click();
  await expect(
    frame.getByRole('button', { name: '/end-effector-pose', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  const fields = frame.getByRole('combobox', { name: 'Graph field' });
  await expect(fields.locator('option')).toHaveText([
    'position.x',
    'position.y',
    'position.z',
    'orientation.x',
    'orientation.y',
    'orientation.z',
    'orientation.w',
  ]);
  const pose = frame.getByRole('slider', { name: '/end-effector-pose timeline' });
  await fields.press('Space');
  await expect.poll(() => fields.evaluate((element) => element.matches(':open'))).toBe(true);
  expect(
    await fields.evaluate((element) => getComputedStyle(element, '::picker(select)').appearance),
  ).toBe('base-select');
  await page.screenshot({ path: 'test-results/dreamtac-field-menu.png' });
  await fields.press('Escape');
  await expect(fields).toBeFocused();
  await fields.selectOption('orientation.w');
  await pose.press('Home');
  await expect(pose).toHaveAttribute('aria-valuetext', /· orientation.w 0\.03408/);
  await pose.press('Enter');
  const poseView = await readPanelReference(page, frame);
  expect((await getVisualContext(poseView)).snapshot).toMatchObject({
    selected: {
      timestampNs: '1000000000000000000',
      channelId: 6,
      item: { details: 'orientation.w = 0.034079536003309825' },
    },
  });
  const position = frame.getByRole('slider', { name: 'Graph playback position' });
  const play = frame.getByRole('button', { name: 'Play graph' });
  const pause = frame.getByRole('button', { name: 'Pause graph' });
  await play.click();
  await expect(pause).toBeVisible();
  await expect.poll(async () => Number(await position.inputValue())).toBeGreaterThan(0);
  await pause.click();
  await expect(play).toBeVisible();
  await play.click();
  await position.fill('500000');
  await expect(play).toBeVisible();
  await expect(pose).toHaveAttribute('aria-valuenow', '50');
  await position.fill('980000');
  await play.click();
  await expect(pose).toHaveAttribute('aria-valuenow', '100');
  await expect(play).toBeVisible();
  await play.click();
  await expect(pause).toBeVisible();
  await expect.poll(async () => Number(await position.inputValue())).toBeLessThan(500000);
  await pause.click();
  await page.screenshot({ path: 'test-results/dreamtac-pose.png' });
});

test('DreamTac preserves playback and pane size when switching topics', async ({ page }) => {
  const path = resolve('samples/external/dreamtac-cut-banana-episode-017.mcap');
  test.skip(!existsSync(path), 'Local DreamTac recording is optional.');
  const frame = await openNativeFixture(page, path);
  const video = frame.getByLabel('Recorded camera video');
  const topic = (name: string) => frame.getByRole('button', { name, exact: true });
  const progress = frame.getByRole('slider', { name: 'Graph playback position' });
  const videoTime = () => video.evaluate((element: HTMLVideoElement) => element.currentTime);
  const graphTime = async () => (Number(await progress.inputValue()) * 8.05) / 1_000_000;
  await expect(video).toHaveJSProperty('controls', true);
  await seekCamera(video, 1.5);
  await expect(video).toHaveJSProperty('seeking', false);
  await video.evaluate((element: HTMLVideoElement) => element.play());
  await expect.poll(videoTime).toBeGreaterThan(1.7);
  await topic('/camera').click();
  await expect(video).toHaveJSProperty('paused', false);
  const fromVideo = await videoTime();

  await topic('/gripper.plot').click();
  await expect(frame.getByRole('button', { name: 'Pause graph' })).toBeVisible();
  expect(await graphTime()).toBeGreaterThanOrEqual(fromVideo - 0.05);
  await expect.poll(graphTime).toBeGreaterThan(fromVideo + 0.15);
  const fromGraph = await graphTime();

  await topic('/camera').click();
  await expect(video).toHaveJSProperty('controls', true);
  await expect(video).toHaveJSProperty('paused', false);
  expect(await videoTime()).toBeGreaterThanOrEqual(fromGraph - 0.05);
  await expect.poll(videoTime).toBeGreaterThan(fromGraph + 0.15);

  await video.evaluate((element: HTMLVideoElement) => element.pause());
  const pausedAt = await videoTime();
  await topic('/gripper.plot').click();
  await expect(frame.getByRole('button', { name: 'Play graph' })).toBeVisible();
  expect(await graphTime()).toBeCloseTo(pausedAt, 3);
  await topic('/camera').click();
  await expect(video).toHaveJSProperty('controls', true);
  await expect(video).toHaveJSProperty('paused', true);
  await expect.poll(videoTime).toBeCloseTo(pausedAt, 3);
  const preview = frame.locator('.mcap-preview');
  const cameraHeight = (await preview.boundingBox())!.height;
  await topic('/instruction').click();
  const messagePane = frame.getByRole('region', { name: '/instruction messages' });
  const message = messagePane.getByLabel('/instruction message', { exact: true });
  await expect(messagePane.locator(':scope > .preview-pane-title:first-child')).toHaveText(
    '/instruction',
  );
  await expect(message).toHaveText('Cut the banana with a knife.');
  expect((await preview.boundingBox())!.height).toBeCloseTo(cameraHeight, 1);
  await expect(messagePane.getByRole('button', { name: 'Play recording' })).toBeVisible();
  const messagePosition = messagePane.getByRole('slider', { name: 'Recording playback position' });
  expect((Number(await messagePosition.inputValue()) * 8.05) / 1_000_000).toBeCloseTo(pausedAt, 3);
  const positionBeforeClick = await messagePosition.inputValue();
  await topic('/instruction').click();
  await expect(message).toBeVisible();
  await expect(messagePosition).toHaveValue(positionBeforeClick);
});

test('Codex can open an MCAP with an arranged workspace preview', async ({ page }) => {
  const layout = {
    columns: 2,
    panes: [
      { channelId: 1, field: 'value' },
      { channelId: 1, field: 'frame' },
    ],
  };
  const input = { path: 'robot.mcap', layout };
  const result = await client.callTool({ name: 'artifact_open', arguments: input });
  expect(result.isError).toBeFalsy();
  const frame = await openEmbedded(page, { input, result });
  await expect(frame.locator('.mcap-panes .preview-pane-title')).toHaveText([
    '/telemetry/temperature',
    '/telemetry/temperature',
  ]);
  const fields = frame.getByRole('combobox', { name: 'Graph field' });
  await expect(fields.nth(0)).toHaveValue('value');
  await expect(fields.nth(1)).toHaveValue('frame');
  await expect(frame.getByRole('group', { name: 'Recording playback' })).toHaveCount(1);
});

test('Codex lays out DreamTac plots and cameras with one playhead', async ({ page }) => {
  const path = resolve('samples/external/dreamtac-cut-banana-episode-017.mcap');
  test.skip(!existsSync(path), 'Local DreamTac recording is optional.');
  await page.setViewportSize({ width: 500, height: 800 });
  const frame = await openNativeFixture(page, path);
  const videos = frame.getByLabel('Recorded camera video');
  const titles = frame.locator('.mcap-panes .preview-pane-title');
  await expect(videos).toHaveJSProperty('controls', true);
  await videos.dblclick();
  const identity = await readPanelReference(page, frame);
  const layout = {
    columns: 2 as const,
    panes: [
      { channelId: 8, field: 'opening' },
      { channelId: 6, field: 'position.z' },
    ],
  };
  await changeView(identity, { kind: 'mcap_view', layout });
  await expect(titles).toHaveText(['/gripper.plot', '/end-effector-pose']);
  await expect(videos).toHaveCount(0);
  await expect(frame.getByRole('combobox', { name: 'Graph field' })).toHaveValue('position.z');
  const first = (await titles.nth(0).boundingBox())!;
  const second = (await titles.nth(1).boundingBox())!;
  expect(second.x).toBeGreaterThan(first.x);
  expect(Math.abs(second.y - first.y)).toBeLessThan(4);
  await page.screenshot({ path: 'test-results/dreamtac-two-plots.png' });
  expect((await getView(identity))?.snapshot).toMatchObject({ context: { layout } });

  await changeView(identity, {
    kind: 'mcap_view',
    layout: { columns: 2, panes: [{ channelId: 2 }, { channelId: 3 }, { channelId: 8 }] },
  });
  await expect(titles).toHaveText(['/camera', '/wrist-camera', '/gripper.plot']);
  await expect(frame.getByRole('combobox', { name: 'Recording topic' })).toHaveCount(0);
  await expect(videos).toHaveCount(2);
  const position = frame.getByRole('slider', { name: 'Recording playback position' });
  await position.fill('250000');
  const videoTimes = () =>
    videos.evaluateAll((elements) =>
      elements.map((element) => (element as HTMLVideoElement).currentTime),
    );
  await expect
    .poll(async () => (await videoTimes()).every((time) => Math.abs(time - 2.0125) < 0.035))
    .toBe(true);
  await expect(frame.getByRole('slider', { name: '/gripper.plot timeline' })).toHaveAttribute(
    'aria-valuenow',
    '25',
  );
  await frame.getByRole('button', { name: 'Play recording' }).click();
  await expect.poll(async () => (await videoTimes()).every((time) => time > 2.15)).toBe(true);
  await frame.getByRole('button', { name: 'Pause recording' }).click();
  const [front, wrist] = await videoTimes();
  expect(Math.abs(front - wrist)).toBeLessThan(0.2);
  await position.fill('250000');
  await position.fill('251000');
  await expect(videos.nth(1)).toHaveAttribute('data-frame-timestamp-ns', '1000000002000000000');
  await page.screenshot({ path: 'test-results/dreamtac-mixed-layout.png' });
  await videos.nth(1).dblclick();
  await expect
    .poll(async () => (await getVisualContext(identity)).snapshot)
    .toMatchObject({
      selected: { channelId: 3, timestampNs: expect.any(String) },
    });
  expect((await getVisualContext(identity)).image).toBeTruthy();
  await changeView(identity, { kind: 'undo' });
  await expect(titles).toHaveText(['/gripper.plot', '/end-effector-pose']);
});

test('Codex shows every DreamTac topic with one reachable playback control', async ({ page }) => {
  const path = resolve('samples/external/dreamtac-cut-banana-episode-017.mcap');
  test.skip(!existsSync(path), 'Local DreamTac recording is optional.');
  await page.setViewportSize({ width: 500, height: 810 });
  const frame = await openNativeFixture(page, path);
  const video = frame.getByLabel('Recorded camera video');
  await expect(video).toHaveJSProperty('controls', true);
  await video.dblclick();
  const identity = await readPanelReference(page, frame);
  const layout = { allTopics: true as const };
  await changeView(identity, { kind: 'mcap_view', layout });
  await expect(frame.locator('.mcap-panes .preview-pane-title')).toHaveText([
    '/instruction',
    '/camera',
    '/wrist-camera',
    '/tactile-left',
    '/tactile-right',
    '/end-effector-pose',
    '/end-effector.plot',
    '/gripper.plot',
  ]);
  expect((await getView(identity))?.snapshot).toMatchObject({ context: { layout } });
  const message = frame.getByLabel('/instruction message', { exact: true });
  await expect(message).toHaveText('Cut the banana with a knife.');
  await expect(
    frame.locator('.mcap-panes .preview-pane > .preview-pane-title:first-child'),
  ).toHaveCount(8);
  const transport = frame.getByRole('group', { name: 'Recording playback', exact: true });
  await expect(transport).toHaveCount(1);
  await expect(transport).toBeInViewport();
  await expect(video).toHaveCount(4);
  await transport.getByRole('slider').fill('250000');
  await expect
    .poll(() =>
      video.evaluateAll((elements) =>
        elements.every(
          (element) => Math.abs((element as HTMLVideoElement).currentTime - 2.0125) < 0.035,
        ),
      ),
    )
    .toBe(true);
  await expect(frame.getByRole('slider', { name: '/gripper.plot timeline' })).toHaveAttribute(
    'aria-valuenow',
    '25',
  );
  await message.dblclick();
  await expect
    .poll(async () => (await getVisualContext(identity)).snapshot)
    .toMatchObject({
      selected: {
        timestampNs: '1000000000000000000',
        channelId: 1,
        item: { label: '/instruction', details: expect.stringContaining('Cut the banana') },
      },
    });
  const panes = frame.locator('.mcap-panes .preview-pane');
  const messagePane = frame.getByRole('region', { name: '/instruction messages' });
  await message.click();
  expect(
    await panes.evaluateAll(
      (elements) => new Set(elements.map((element) => element.getBoundingClientRect().height)).size,
    ),
  ).toBe(1);
  await messagePane.evaluate((element) => {
    element.dataset.originalPane = 'true';
  });
  await frame.getByRole('button', { name: '/instruction', exact: true }).click();
  await frame.getByRole('button', { name: '/wrist-camera', exact: true }).click();
  await frame.getByRole('button', { name: '/gripper.plot', exact: true }).click();
  await expect(frame.locator('.camera-screen').filter({ hasText: /^\/camera$/ })).toHaveCount(0);
  await expect(messagePane).toHaveAttribute('data-original-pane', 'true');
  await expect(message).toHaveText('Cut the banana with a knife.');
  await expect(frame.locator('.mcap-panes .preview-pane-title')).toHaveCount(8);
  const gripperTopic = frame.getByRole('button', { name: '/gripper.plot', exact: true });
  await gripperTopic.dblclick();
  await expect
    .poll(async () => (await getView(identity))?.snapshot)
    .toMatchObject({
      context: { layout },
      selected: {
        timestampNs: '1000000002012500000',
        channelId: 8,
        item: { label: '/gripper.plot' },
      },
    });
  await expect(frame.locator('.mcap-panes .preview-pane-title')).toHaveCount(8);
  await expect(transport.getByRole('slider')).toHaveValue('250000');
  await page.setViewportSize({ width: 1024, height: 810 });
  await frame.locator('.mcap-view').evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.screenshot({ path: 'test-results/dreamtac-all-topics.png' });
});

async function mockSiteTools(page: Page) {
  await page.addInitScript(() => {
    const tools = new Map<string, { execute: (args: unknown) => unknown }>();
    Object.defineProperty(document, 'modelContext', {
      value: {
        registerTool(tool: { name: string; execute: (args: unknown) => unknown }) {
          tools.set(tool.name, tool);
        },
      },
    });
    Object.assign(window, {
      callSiteTool: (name: string, args: unknown) => tools.get(name)?.execute(args),
    });
  });
}

function runSiteTool(frame: FrameLocator, name: string, args: object = {}) {
  return frame.getByRole('main').evaluate(
    (element, [tool, input]) => {
      const host = element.ownerDocument.defaultView as Window & {
        callSiteTool: (name: string, args: unknown) => unknown;
      };
      return host.callSiteTool(tool, input);
    },
    [name, args] as const,
  );
}

function runPreviewTool(frame: FrameLocator, name: string, args: object) {
  return runSiteTool(frame, name, { ...args, previewOnly: true });
}

async function editDraftInChat(frame: FrameLocator, decision: 'save' | 'copy' | 'discard') {
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  await expect.poll(read).toMatchObject({
    editing: { draft: decision === 'discard' ? expect.stringMatching(/^(ready|error)$/) : 'ready' },
  });
  const { artifactId, revision } = (await read()) as ViewIdentity;
  return runSiteTool(frame, 'tesseract_finish_file_edit', { artifactId, revision, decision });
}

async function finishPreviewEdit(frame: FrameLocator, decision: 'save' | 'copy' | 'discard') {
  expect(await editDraftInChat(frame, decision)).toMatchObject(
    decision === 'save'
      ? { outcome: 'saved' }
      : { status: decision === 'copy' ? 'copied' : 'discarded' },
  );
}

async function autosaveAgentFileEdit(
  frame: FrameLocator,
  action: object,
  tool = 'tesseract_stage_fast_edit',
) {
  const viewport = frame.getByRole('region', { name: 'Artifact preview' });
  const bounds = await viewport.boundingBox();
  const read = async () =>
    (await runSiteTool(frame, 'tesseract_read_view')) as {
      artifactId: string;
      revision: string;
      editing: { draft?: string };
    };
  const { artifactId, revision } = await read();
  expect(await runSiteTool(frame, tool, { artifactId, revision, action })).toMatchObject({
    status: 'staged',
    autoSave: true,
  });
  await expect
    .poll(
      async () => {
        const view = await read();
        return (
          view &&
          (view.artifactId !== artifactId || view.revision !== revision) &&
          !view.editing.draft
        );
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  await expect(frame.getByRole('group', { name: 'Autosave file edit' })).toHaveCount(0);
  expect(await viewport.boundingBox()).toEqual(bounds);
  await expect(frame.getByRole('button', { name: /^(Save|Discard)$/ })).toHaveCount(0);
}

test('WebMCP reads and arranges the open MCAP without a chat attachment', async ({ page }) => {
  await mockSiteTools(page);
  const dreamtac = resolve('samples/external/dreamtac-cut-banana-episode-017.mcap');
  const path = existsSync(dreamtac) ? dreamtac : resolve(temp, 'cameras.mcap');
  const frame = await openNativeFixture(page, path);
  const video = frame.getByLabel('Recorded camera video');
  await expect(video).toHaveAttribute('data-frame-timestamp-ns', /^\d+$/);
  const main = frame.getByRole('main');
  await main.evaluate((element) => {
    element.dataset.originalPanel = 'true';
  });
  const call = (name: string, args?: object) => runSiteTool(frame, name, args);
  const { snapshot } = (await call('tesseract_read_view')) as {
    snapshot: { name: string; recording: { topics: { id: number; name: string }[] } };
  };
  expect(snapshot.name).toBe(basename(path));
  const topics = snapshot.recording.topics.map(({ name }) => name);
  expect(topics.length).toBeGreaterThan(1);
  if (path === dreamtac) expect(topics).toHaveLength(8);
  expect(await call('tesseract_read_view', { includeImage: true })).toMatchObject({
    structuredContent: { hasImage: true },
    content: [{ type: 'image', mimeType: 'image/jpeg' }],
  });
  expect(
    await call('tesseract_change_view', { action: { kind: 'mcap_view', layout: { columns: 9 } } }),
  ).toEqual({ error: 'Invalid view action.' });
  const layout = { allTopics: true };
  expect(
    await call('tesseract_change_view', { action: { kind: 'mcap_view', layout } }),
  ).toMatchObject({
    message: 'Updated recording view.',
  });
  await expect(frame.locator('.mcap-panes .preview-pane-title')).toHaveText(topics);
  expect(await call('tesseract_read_view')).toMatchObject({ snapshot: { context: { layout } } });
  const remaining = snapshot.recording.topics.filter(({ name }) => name !== '/instruction');
  const channelIds = remaining.map(({ id }) => id);
  const fullWidthLayout = {
    columns: 2,
    panes: channelIds.map((channelId, index) =>
      index === 0 ? { channelId, fullWidth: true } : { channelId },
    ),
  };
  const playhead = frame.getByRole('slider', { name: 'Recording playback position' });
  await playhead.fill('250000');
  expect(
    await call('tesseract_change_view', {
      action: { kind: 'mcap_view', channelIds, layout: fullWidthLayout },
    }),
  ).toMatchObject({ message: 'Updated recording view.' });
  const grid = frame.locator('.mcap-panes');
  const titles = grid.locator('.preview-pane-title');
  await expect(titles).toHaveText(remaining.map(({ name }) => name));
  const fullWidthPane = grid.locator('.mcap-full-width-pane');
  await expect(fullWidthPane.locator('.preview-pane-title')).toHaveText(remaining[0].name);
  for (const width of [500, 1024]) {
    await page.setViewportSize({ width, height: 810 });
    const gridWidth = (await grid.boundingBox())!.width;
    expect((await fullWidthPane.boundingBox())!.width).toBeCloseTo(gridWidth, 1);
    expect((await titles.nth(1).boundingBox())!.width).toBeLessThan(gridWidth);
  }
  await expect(playhead).toHaveValue('250000');
  await expect(frame.getByRole('button', { name: '/instruction', exact: true })).toHaveCount(0);
  await expect(main).toHaveAttribute('data-original-panel', 'true');
  await expect(page.locator('html')).not.toHaveAttribute('data-chat-context', /\S/);
  await expect(frame.getByLabel('View reference')).toHaveCount(0);
});

test('an agent renames a ZIP entry and preserves its original contents', async ({ page }) => {
  await mockSiteTools(page);
  const input = { file: { name: 'bundle.zip', resourceUri: 'host-resource://writable-zip' } };
  const source = zipSync({ 'readme.txt': strToU8('archive contents') });
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    fileResource: {
      uri: input.file.resourceUri,
      mimeType: 'application/zip',
      blob: Buffer.from(source).toString('base64'),
    },
    writeFile: true,
    resourceUpdates: true,
  });
  const entry = frame.getByRole('button', { name: 'readme.txt', exact: true });
  await entry.click();
  await expect(frame.getByRole('textbox', { name: 'File text' })).toHaveValue('archive contents');
  await expect(frame.getByRole('button', { name: /Rename archive entry|Edit text/ })).toHaveCount(
    0,
  );
  await entry.press('ArrowLeft');
  await autosaveAgentFileEdit(frame, {
    kind: 'rename',
    target: 'readme.txt',
    name: 'renamed.txt',
  });
  await expect(page.locator('html')).toHaveAttribute('data-saved-file', /\S/);
  const saved = Buffer.from(
    (await page.locator('html').getAttribute('data-saved-file'))!,
    'base64',
  );
  expect(unzipSync(saved)).toEqual({ 'renamed.txt': strToU8('archive contents') });
  await expect(frame.getByRole('button', { name: 'renamed.txt', exact: true })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-file-reads', '1');
  await autosaveAgentFileEdit(
    frame,
    { kind: 'replace_entry', path: 'renamed.txt', text: 'new contents' },
    'tesseract_stage_fast_edit',
  );
  const replacement = (await page.locator('html').getAttribute('data-saved-file'))!;
  expect(unzipSync(Buffer.from(replacement, 'base64'))).toEqual({
    'renamed.txt': strToU8('new contents'),
  });
});

for (const resourceUpdates of [true, false]) {
  test(`an external edit refreshes a ZIP above 1 MiB ${resourceUpdates ? 'from its host notification' : 'with the older host fallback'}`, async ({
    page,
  }) => {
    const uri = 'host-resource://large-zip';
    const input = { file: { name: 'large.zip', resourceUri: uri } };
    const archive = (entry: string) =>
      Buffer.from(
        zipSync(
          {
            [entry]: strToU8('archive contents'),
            'padding.bin': new Uint8Array(2 * 1024 * 1024),
          },
          { level: 0 },
        ),
      ).toString('base64');
    const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
    const frame = await openEmbedded(page, {
      input,
      result,
      resourceUpdates,
      writeFile: !resourceUpdates,
      fileResource: { uri, mimeType: 'application/zip', blob: archive('before.txt') },
    });
    const host = page.locator('html');
    const main = frame.getByRole('main', { name: 'large.zip' });
    await expect(frame.getByRole('button', { name: 'before.txt' })).toBeVisible();
    await main.evaluate((element) => {
      element.dataset.samePanel = 'true';
    });
    if (resourceUpdates) {
      await expect(host).toHaveAttribute('data-subscribed-file', uri);
      await host.evaluate((element) => {
        element.dataset.notifyResource = 'host-resource://other';
      });
    }
    await host.evaluate(
      (element, { next, changedUri }) => {
        element.dataset.externalFile = next;
        if (changedUri) element.dataset.notifyResource = changedUri;
      },
      { next: archive('after.txt'), changedUri: resourceUpdates ? uri : undefined },
    );
    await expect(frame.getByRole('button', { name: 'after.txt' })).toBeVisible();
    await expect(main).toHaveAttribute('data-same-panel', 'true');
    if (resourceUpdates) await expect(host).toHaveAttribute('data-file-reads', '2');
  });
}

test('renames an MCAP topic through Codex without inline edit controls', async ({ page }) => {
  await mockSiteTools(page);
  const source = await readFile(resolve('test/fixtures/artifacts/robot.mcap'));
  const frame = await openWritableFixture(page, 'robot.mcap', source);
  const read = async () =>
    (await runSiteTool(frame, 'tesseract_read_view')) as {
      artifactId: string;
      revision: string;
      snapshot: { recording: { topics: { id: number; name: string }[] } };
    };
  await expect(frame.getByRole('button', { name: '/joint_states', exact: true })).toBeVisible();
  await expect(frame.getByRole('button', { name: /^Rename / })).toHaveCount(0);
  const { snapshot } = await read();
  const topic = snapshot.recording.topics.find(({ name }) => name === '/joint_states');
  expect(topic).toBeDefined();

  const name = '/arm/joint_states';
  await frame.getByRole('button', { name: '/joint_states', exact: true }).click();
  await autosaveAgentFileEdit(frame, { kind: 'rename', name }, 'tesseract_stage_fast_edit');
  const renamed = frame.getByRole('button', { name, exact: true });
  await expect(page.locator('html')).toHaveAttribute('data-saved-file', /\S/);
  await expect(frame.getByRole('group', { name: 'Review file edit' })).toHaveCount(0);
  await expect(renamed).toBeVisible();
});

test('the open STEP panel renders both its own save and an external revision', async ({ page }) => {
  await mockSiteTools(page);
  const source = await readFile(
    resolve('node_modules/occt-import-js/test/testfiles/cax-if/io1-tu-203.stp'),
  );
  const original = Buffer.from("#1345=OVER_RIDING_STYLED_ITEM('',(#1313),#1096,#1306);");
  const updated = Buffer.from("#1345=OVER_RIDING_STYLED_ITEM('',(#1333),#1096,#1306);");
  const offset = source.indexOf(original);
  expect(offset).toBeGreaterThan(0);
  const input = { file: { name: 'Torus.step', resourceUri: 'host-resource://torus' } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    fileResource: {
      uri: input.file.resourceUri,
      mimeType: 'model/step',
      blob: source.toString('base64'),
    },
    writeFile: true,
  });
  const canvas = frame.locator(readyModel);
  await expect(canvas).toBeVisible();
  const main = frame.getByRole('main', { name: 'Torus.step' });
  await main.evaluate((element) => {
    element.dataset.initialPanel = 'true';
  });
  const countRed = async () => {
    await canvas.press('2');
    const capture = (await runSiteTool(frame, 'tesseract_read_view', { includeImage: true })) as {
      content?: { data: string }[];
    };
    const thumbnail = capture.content?.[0]?.data;
    if (!thumbnail) return Number.NaN;
    return canvas.evaluate(async (element, base64) => {
      const document = element.ownerDocument;
      const image = document.createElement('img');
      image.src = 'data:image/jpeg;base64,' + base64;
      await image.decode();
      const buffer = document.createElement('canvas');
      buffer.width = image.width;
      buffer.height = image.height;
      const imageContext = buffer.getContext('2d')!;
      imageContext.drawImage(image, 0, 0);
      const { data } = imageContext.getImageData(0, 0, buffer.width, buffer.height);
      let red = 0;
      for (let index = 0; index < data.length; index += 4)
        if (
          data[index] > 120 &&
          data[index] > data[index + 1] * 2 &&
          data[index] > data[index + 2] * 2
        )
          red++;
      return red;
    }, thumbnail);
  };
  const redBefore = await countRed();
  expect(Number.isFinite(redBefore)).toBe(true);
  const bytes = (await runSiteTool(frame, 'tesseract_read_file_bytes', {
    offset,
    length: original.length,
  })) as {
    artifactId: string;
    revision: string;
    base64: string;
  };
  expect(bytes.base64).toBe(original.toString('base64'));
  const patch = {
    artifactId: bytes.artifactId,
    revision: bytes.revision,
    offset,
    expectedBase64: bytes.base64,
    replacementBase64: updated.toString('base64'),
  };
  await page.locator('html').evaluate((element) => {
    element.dataset.forceConflict = 'true';
  });
  expect(await runSiteTool(frame, 'tesseract_patch_file', patch)).toEqual({
    error: 'The file changed. Reload it before saving.',
  });
  expect(await page.locator('html').getAttribute('data-saved-file')).toBeNull();
  await page.locator('html').evaluate((element) => {
    delete element.dataset.forceConflict;
  });
  expect(await runSiteTool(frame, 'tesseract_patch_file', patch)).toMatchObject({
    outcome: 'saved',
  });
  const expected = Buffer.concat([
    source.subarray(0, offset),
    updated,
    source.subarray(offset + original.length),
  ]);
  expect(await page.locator('html').getAttribute('data-saved-file')).toBe(
    expected.toString('base64'),
  );
  await expect(frame.getByRole('main')).toHaveAccessibleName('Torus.step');
  await expect(canvas).toBeVisible();
  await expect.poll(countRed).toBeGreaterThan(redBefore + 100);
  await page.locator('html').evaluate((element, blob) => {
    element.dataset.externalFile = blob;
  }, source.toString('base64'));
  await expect.poll(countRed).toBeLessThan(redBefore + 50);
  await expect(main).toHaveAttribute('data-initial-panel', 'true');
});

async function openNativeFixture(page: Page, path: string, bound = false) {
  const name = basename(path);
  const input = { file: { name, resourceUri: `host-resource://${name}` } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  expect(result.isError).toBeFalsy();
  return openEmbedded(page, {
    input,
    result,
    boundFilePath: bound ? path : undefined,
    fileResource: {
      uri: input.file.resourceUri,
      mimeType: 'application/octet-stream',
      blob: await readFile(path, 'base64'),
    },
    chatContext: true,
    imageContext: true,
    contextLifecycle: true,
  });
}

async function usdPreviewColors(page: Page, image: Buffer) {
  return page.evaluate(async (encoded) => {
    const screenshot = new Image();
    screenshot.src = 'data:image/png;base64,' + encoded;
    await screenshot.decode();
    const canvas = document.createElement('canvas');
    canvas.width = screenshot.width;
    canvas.height = screenshot.height;
    const context = canvas.getContext('2d')!;
    context.drawImage(screenshot, 0, 0);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    const colors = { vivid: 0, redAbove: 0, blueBelow: 0 };
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
      const above = i / 4 < (canvas.width * canvas.height) / 2;
      if (Math.max(r, g, b) - Math.min(r, g, b) > 46) colors.vivid++;
      if (above && r > g + 60 && r > b + 60) colors.redAbove++;
      if (!above && b > r + 60 && b > g + 60) colors.blueBelow++;
    }
    return colors;
  }, image.toString('base64'));
}

for (const [extension, mime] of [
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
]) {
  test(`USDZ reads an embedded ${extension.toUpperCase()} texture from a referenced layer and preserves its orientation`, async ({
    page,
  }) => {
    const pixels = await page.evaluate((mime) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 32;
      const context = canvas.getContext('2d')!;
      context.fillStyle = 'red';
      context.fillRect(0, 0, 32, 16);
      context.fillStyle = 'blue';
      context.fillRect(0, 16, 32, 16);
      return canvas.toDataURL(mime).split(',')[1];
    }, mime);
    const path = resolve(temp, 'textured-panel.usdz');
    await writeFile(
      path,
      zipSync({
        'scene.usda': strToU8(`#usda 1.0
def Xform "Scene" (
    prepend references = @layers/panel.usda@</Panel>
)
{
}
`),
        'layers/panel.usda': strToU8(`#usda 1.0
def Xform "Panel"
{
    def Mesh "Plane"
    {
        point3f[] points = [(-1, -1, 0), (1, -1, 0), (1, 1, 0), (-1, 1, 0)]
        int[] faceVertexCounts = [4]
        int[] faceVertexIndices = [0, 1, 2, 3]
        texCoord2f[] primvars:st = [(0, 0), (1, 0), (1, 1), (0, 1)] (
            interpolation = "vertex"
        )
        rel material:binding = </Panel/Paint>
    }
    def Material "Paint"
    {
        token outputs:surface.connect = </Panel/Paint/Surface.outputs:surface>
        def Shader "Surface"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor.connect = </Panel/Paint/Image.outputs:rgb>
            token outputs:surface
        }
        def Shader "Image"
        {
            uniform token info:id = "UsdUVTexture"
            asset inputs:file = @../textures/paint.${extension}@
            float3 outputs:rgb
        }
    }
}
`),
        [`textures/paint.${extension}`]: Buffer.from(pixels, 'base64'),
      }),
    );
    const frame = await openNativeFixture(page, path);
    const canvas = frame.locator(readyModel);
    await expect(canvas).toBeVisible();
    await canvas.press('1');
    const colors = await usdPreviewColors(page, await canvas.screenshot());
    expect(colors.redAbove).toBeGreaterThan(1000);
    expect(colors.blueBelow).toBeGreaterThan(1000);
  });
}

test('Apple Vintage Robot renders its embedded USDZ colors in the native file panel', async ({
  page,
}, testInfo) => {
  const path = process.env.TESSERACT_VINTAGE_ROBOT;
  test.skip(!path, 'Set TESSERACT_VINTAGE_ROBOT to the downloaded Apple Quick Look sample.');
  await page.setViewportSize({ width: 760, height: 760 });
  const neutralPath = resolve(temp, 'vintage-robot-geometry-only.usdz');
  const layers = unzipSync(await readFile(path!), {
    filter: ({ name }) => /\.usd[ac]?$/i.test(name),
  });
  await writeFile(neutralPath, zipSync(layers, { level: 0 }));
  const neutral = (await openNativeFixture(page, neutralPath)).locator(readyModel);
  await expect(neutral).toBeVisible();
  const neutralColors = await usdPreviewColors(page, await neutral.screenshot());

  const frame = await openNativeFixture(page, path!);
  const canvas = frame.locator(readyModel);
  await expect(canvas).toBeVisible();
  await expect(frame.getByRole('alert')).toHaveCount(0);
  const screenshot = await canvas.screenshot({
    path:
      process.env.TESSERACT_VINTAGE_ROBOT_SCREENSHOT ?? testInfo.outputPath('vintage-robot.png'),
  });
  const colors = await usdPreviewColors(page, screenshot);
  expect(colors.vivid).toBeGreaterThan(neutralColors.vivid + 1000);
});

for (const file of ['7z', 'rar', 'cab', 'iso', 'txt.xz', 'txt.bz2', 'txt.zst']) {
  test(`expanded formats browse ${file} and share an entry in the native panel`, async ({
    page,
  }) => {
    const frame = await openNativeFixture(page, resolve('test/fixtures/archives', `notes.${file}`));
    await frame.getByRole('button', { name: /^notes\.txt$/i }).click();
    const text = frame.getByLabel('Text preview');
    await expect(text).toContainText('Archive preview fixture');
    await text.dblclick();
    const identity = await readPanelReference(page, frame);
    expect((await getView(identity))?.snapshot).toMatchObject({
      context: { kind: 'container', textPreview: 'Archive preview fixture\n' },
    });
  });
}

for (const name of ['3mf', 'amf', 'fbx', '3ds', '3dm', 'dxf', 'ifc', 'brep']) {
  test(`expanded formats pick and share ${name} geometry in the native panel`, async ({ page }) => {
    const path =
      name === 'brep'
        ? resolve('node_modules/occt-import-js/test/testfiles/cax-if-brep/as1_pe_203.brep')
        : resolve('test/fixtures/geometry', `block.${name}`);
    const frame = await openNativeFixture(page, path);
    await expect(frame.locator(readyModel)).toBeVisible({ timeout: 20000 });
    const { canvas, position } = await pickVisiblePart(frame);
    await canvas.dblclick({ position });
    const identity = await readPanelReference(page, frame);
    expect(await getVisualContext(identity)).toMatchObject({
      imageMatchesSnapshot: true,
      snapshot: { format: name, selected: { objectId: expect.any(String) } },
    });
  });
}

for (const [name, label] of [
  ['bands.tif', /Band 1 preview/],
  ['layers.psd', /Composite preview/],
  ['sample.exr', /Composite preview/],
  ['sample.hdr', /Composite preview/],
  ['frames.dcm', /Frame 1 preview/],
  ['slices.nii', /Slice \d+ preview/],
  ['slices.nii.gz', /Slice \d+ preview/],
  ['slices.nrrd', /Slice \d+ preview/],
] as const) {
  test(`expanded formats render and share ${name} without sending file bytes to chat`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 440, height: 760 });
    const frame = await openNativeFixture(page, resolve('test/fixtures/raster', name));
    if (name.endsWith('.tif')) await frame.getByLabel('Channel').selectOption({ label: 'Band 1' });
    await frame.getByRole('button', { name: label }).dblclick();
    await expect(frame.getByText('Preview details', { exact: true })).toHaveCount(0);
    const identity = await readPanelReference(page, frame);
    const context = await getVisualContext(identity);
    expect(context.snapshot).toMatchObject({
      name,
      selected: { item: { id: expect.any(String) } },
    });
    if (name.endsWith('.dcm')) {
      expect(context.image).toBeFalsy();
      await changeView(identity, { kind: 'image_view', frame: 1, zoom: 'actual' });
      await expect(frame.getByRole('button', { name: 'Frame 2 preview' })).toBeVisible();
      await expect
        .poll(async () => (await getView(identity))?.snapshot)
        .toMatchObject({
          context: { kind: 'image', frame: 1, sizing: 'actual' },
          selected: { item: { id: 'dicom:0:0' } },
        });
    } else expect(context.image).toBeTruthy();
  });
}

test('expanded formats read a Shapefile’s attributes inside an archive', async ({ page }) => {
  const path = resolve(temp, 'map-companions.zip');
  await writeFile(
    path,
    zipSync({
      'maps/stations.shp': await readFile(resolve('test/fixtures/structured/stations.shp')),
      'maps/stations.dbf': await readFile(resolve('test/fixtures/structured/stations.dbf')),
    }),
  );
  const frame = await openNativeFixture(page, path);
  await frame.getByRole('button', { name: 'maps', exact: true }).click();
  await frame.getByRole('button', { name: 'stations.shp', exact: true }).click();
  await frame.getByLabel('Map feature').selectOption({ label: 'Downtown station' });
  await frame.getByLabel('Map preview').press('Enter');
  const identity = await readPanelReference(page, frame);
  expect((await getView(identity))?.snapshot).toMatchObject({
    selected: { item: { label: 'Downtown station' } },
  });
});

for (const [ext, kind] of [
  ['avi', 'video'],
  ['mpg', 'video'],
  ['wmv', 'video'],
  ['flac', 'audio'],
  ['aiff', 'audio'],
]) {
  test(`expanded formats play and share ${ext} in the native panel`, async ({ page }) => {
    test.skip(
      ext !== 'flac' && !process.env.TESSERACT_FFMPEG,
      'Set TESSERACT_FFMPEG for conversion tests.',
    );
    const frame = await openNativeFixture(page, resolve('test/fixtures/media', `sample.${ext}`));
    const media = frame.locator(kind);
    await expect
      .poll(
        () =>
          media
            .evaluate((node: HTMLMediaElement) => node.readyState, undefined, { timeout: 1000 })
            .catch(() => 0),
        { timeout: 20000 },
      )
      .toBeGreaterThanOrEqual(2);
    await media.dispatchEvent('dblclick', { bubbles: true });
    const context = await getVisualContext(await readPanelReference(page, frame));
    expect(context.snapshot).toMatchObject({ selected: { item: { id: 'time:0.000' } } });
    if (kind === 'video') expect(context.image).toBeTruthy();
  });
}

for (const name of ['rows.sqlite', 'rows.parquet']) {
  test(`expanded formats select and share a row from ${name}`, async ({ page }) => {
    await page.setViewportSize({ width: 440, height: 760 });
    const frame = await openNativeFixture(page, resolve('test/fixtures/structured', name));
    if (name === 'rows.sqlite')
      await frame.getByLabel('Table', { exact: true }).selectOption('samples');
    const row = frame.getByRole('row').filter({ hasText: 'sample-0' });
    await row.dblclick();
    const identity = await readPanelReference(page, frame);
    expect((await getView(identity))?.snapshot).toMatchObject({
      selected: { item: { details: expect.stringContaining('sample-0') } },
    });
    await expect(row).toHaveAttribute('data-shared', 'true');
    if (name === 'rows.parquet') await page.screenshot({ path: 'test-results/parquet-panel.png' });
    await page.getByRole('button', { name: 'Remove context', exact: true }).click();
    await expect(row).not.toHaveAttribute('data-shared', 'true');
  });
}

for (const [name, label] of [
  ['tracks.geojson', 'Downtown route'],
  ['tracks.kml', 'Downtown route'],
  ['stations.shp', 'Downtown station'],
]) {
  test(`expanded formats select and share a feature from ${name}`, async ({ page }) => {
    await page.setViewportSize({ width: 440, height: 760 });
    const fixture = name.endsWith('.shp')
      ? resolve(temp, name)
      : resolve('test/fixtures/structured', name);
    if (name.endsWith('.shp')) {
      await copyFile(resolve('test/fixtures/structured', name), fixture);
      await copyFile(
        resolve('test/fixtures/structured/stations.dbf'),
        resolve(temp, 'stations.dbf'),
      );
    }
    const frame = await openNativeFixture(page, fixture, name.endsWith('.shp'));
    await expect(frame.getByLabel('Map preview')).toBeVisible();
    await frame.getByLabel('Map feature').selectOption({ label });
    await frame.getByLabel('Map preview').press('Enter');
    const identity = await readPanelReference(page, frame);
    expect(await getVisualContext(identity)).toMatchObject({
      imageMatchesSnapshot: true,
      snapshot: { selected: { item: { label } } },
    });
    if (name === 'tracks.geojson') await page.screenshot({ path: 'test-results/map-panel.png' });
  });
}

test('Codex filters ML operators and follows tensor details in the native preview', async ({
  page,
}) => {
  await mockSiteTools(page);
  const source = await readFile(resolve('test/fixtures/structured/add.tflite'));
  const frame = await openWritableFixture(page, 'add.tflite', source);
  const read = async () =>
    (await runSiteTool(frame, 'tesseract_read_view')) as {
      artifactId: string;
      revision: string;
      snapshot: { context: { items: { id: string }[] } };
    };
  const inspect = (fields: Omit<Extract<ViewAction, { kind: 'ml_view' }>, 'kind'>) =>
    runSiteTool(frame, 'tesseract_change_view', { action: { kind: 'ml_view', ...fields } });
  await expect.poll(read).toMatchObject({
    snapshot: { context: { kind: 'ml', graph: 0, section: 'operators' } },
    editing: { replace: true },
  });
  expect(await inspect({ filter: 'add' })).toHaveProperty('message');
  await expect.poll(read).toMatchObject({ snapshot: { context: { filter: 'add', itemCount: 1 } } });
  const [{ id }] = (await read()).snapshot.context.items;
  expect(await inspect({ itemId: id })).toHaveProperty('message');
  await expect.poll(read).toMatchObject({
    snapshot: {
      context: {
        item: { id, type: 'Add', inputs: ['lhs', 'rhs'], outputs: ['output'] },
      },
    },
  });
  await frame.getByRole('button', { name: 'lhs', exact: true }).click();
  await expect.poll(read).toMatchObject({
    snapshot: {
      context: { filter: '', section: 'tensors', item: { name: 'lhs', shape: '2' } },
    },
  });
  const { artifactId, revision } = await read();
  await expect.poll(read).toMatchObject({
    editing: { fastActions: [], replace: true },
  });
  expect(
    await runSiteTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: { kind: 'set_value', value: 'Addition fixture' },
    }),
  ).toMatchObject({ error: expect.stringContaining('file replacement') });
  const replacement = Buffer.from(
    await editModelDescription(withTfliteDescriptionField(source), 'tflite', 'Addition fixture'),
  );
  expect(
    await runSiteTool(frame, 'tesseract_stage_file_replacement', {
      artifactId,
      revision,
      replacement: { base64: replacement.toString('base64') },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });
  await expect(page.locator('html')).toHaveAttribute(
    'data-saved-file',
    replacement.toString('base64'),
  );
  await expect.poll(read).toMatchObject({
    editing: { draft: undefined, fastActions: ['set_value'] },
    snapshot: { context: { kind: 'ml', hasDescriptionField: true } },
  });
  expect(await inspect({ section: 'metadata', filter: 'description' })).toHaveProperty('message');
  await expect(frame.getByRole('row').filter({ hasText: 'Description' })).toContainText(
    'Addition fixture',
  );
  await autosaveAgentFileEdit(
    frame,
    { kind: 'set_value', value: 'Updated fixture' },
    'tesseract_stage_fast_edit',
  );
  expect(await inspect({ section: 'metadata', filter: 'description' })).toHaveProperty('message');
  await expect(frame.getByRole('row').filter({ hasText: 'Description' })).toContainText(
    'Updated fixture',
  );
});

for (const [name, label] of [
  ['relu.onnx', 'Relu'],
  ['add.tflite', 'Add'],
  ['weights.safetensors', 'weight'],
  ['weights.gguf', 'weight'],
]) {
  test(`expanded formats inspect and share a model item from ${name}`, async ({ page }) => {
    const frame = await openNativeFixture(page, resolve('test/fixtures/structured', name));
    const row = frame
      .getByRole('row')
      .filter({ hasText: new RegExp(label, 'i') })
      .first();
    await row.dblclick();
    const identity = await readPanelReference(page, frame);
    expect((await getView(identity))?.snapshot).toMatchObject({
      name,
      selected: { item: { id: expect.any(String) } },
    });
  });
}

async function openWritableFixture(page: Page, name: string, source: Buffer, download = false) {
  const input = { file: { name, resourceUri: `host-resource://${name}` } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  expect(result.isError).toBeFalsy();
  return openEmbedded(page, {
    input,
    result,
    fileResource: {
      uri: input.file.resourceUri,
      mimeType: 'application/octet-stream',
      blob: source.toString('base64'),
    },
    writeFile: true,
    download,
  });
}

for (const name of ['robot.urdf', 'scene.xml']) {
  test(`an explicit agent request opens ${name} as editable XML and preserves linked assets`, async ({
    page,
  }) => {
    await mockSiteTools(page);
    const urdf = name.endsWith('.urdf');
    const path = urdf ? resolve('test/fixtures/artifacts/simulation', name) : resolve(temp, name);
    if (!urdf) {
      await writeFile(
        resolve(temp, 'scene-parts.xml'),
        '<mujocoinclude><geom name="base" type="box" size="1 1 0.1"/></mujocoinclude>',
      );
      await writeFile(
        path,
        `\uFEFF<!--${' '.repeat(600)}-->\r\n<mujoco>\r\n  <worldbody>\r\n    <include file="scene-parts.xml"/>\r\n    <geom name="tool" type="sphere" size="0.2" pos="0 0 0.5"/>\r\n  </worldbody>\r\n</mujoco>\r\n`,
      );
    }
    const source = await readFile(path);
    const input = { file: { name, resourceUri: `host-resource://${name}` } };
    const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
    expect(result.isError).toBeFalsy();
    const frame = await openEmbedded(page, {
      input,
      result,
      boundFilePath: path,
      fileResource: {
        uri: input.file.resourceUri,
        mimeType: 'application/xml',
        blob: source.toString('base64'),
      },
      writeFile: true,
    });
    const canvas = frame.locator(readyModel);
    await expect(canvas).toBeVisible();
    const before = await canvas.screenshot();
    const initial = source
      .toString()
      .replace(/^\uFEFF/, '')
      .replaceAll('\r\n', '\n');
    const editor = frame.getByRole('textbox', { name: 'File text' });
    await expect(frame.getByRole('button', { name: 'Edit XML' })).toHaveCount(0);
    await expect(editor).toHaveCount(0);
    const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
      artifactId: string;
      revision: string;
    };
    const openXml = (rev: string) =>
      runSiteTool(frame, 'tesseract_open_xml_source', { artifactId, revision: rev });
    expect(await openXml('stale')).toHaveProperty('error');
    await expect(canvas).toBeVisible();
    expect(await openXml(revision)).toMatchObject({ view: 'xml' });
    await expect(editor).toHaveValue(initial);
    await expect(editor).toBeFocused();
    expect(await runSiteTool(frame, 'tesseract_read_view')).toMatchObject({ view: 'xml' });

    const host = page.locator('html');
    const preview = frame.getByRole('button', { name: 'Preview model' });
    await editor.fill(urdf ? '<robot>' : '<robot/>');
    await expect(frame.getByRole('alert')).toBeVisible();
    await expect(preview).toBeDisabled();
    await expect(host).not.toHaveAttribute('data-saved-file', /\S/);

    const find = urdf ? '1 0.8 0.2' : '0 0 0.5';
    const replace = urdf ? '2 0.8 0.2' : '0 0 1.5';
    await editor.fill(initial.replace(find, replace));
    const expected = Buffer.from(source.toString().replace(find, replace)).toString('base64');
    await expect(host).toHaveAttribute('data-saved-file', expected);
    await expect(frame.getByRole('status').filter({ hasText: /^Saved$/ })).toHaveCount(0);
    await preview.click();

    await expect(canvas).toBeVisible();
    await expect(frame.getByRole('alert')).toHaveCount(0);
    await expect(frame.getByRole('button', { name: 'Edit XML' })).toHaveCount(0);
    expect(await canvas.screenshot()).not.toEqual(before);
    expect(await runSiteTool(frame, 'tesseract_read_view', { includeImage: true })).toMatchObject({
      structuredContent: {
        hasImage: true,
        editing: { canSave: true },
        snapshot: { context: { objects: Array(urdf ? 3 : 2).fill(expect.any(Object)) } },
      },
    });
  });
}

test('an agent saves URDF joint limits from the 3D preview', async ({ page }) => {
  await mockSiteTools(page);
  const source = await readFile(resolve('test/fixtures/simulation/sim-arm.urdf'));
  const frame = await openWritableFixture(page, 'arm.urdf', source);
  await expect(frame.locator(readyModel)).toBeVisible();
  const { artifactId, revision } = (await runSiteTool(
    frame,
    'tesseract_read_view',
  )) as ViewIdentity;
  const replacement = Buffer.from(
    source.toString().replace(/lower="[^"]+" upper="[^"]+"/, 'lower="-0.5" upper="0.75"'),
  );
  expect(
    await runSiteTool(frame, 'tesseract_stage_file_replacement', {
      artifactId,
      revision,
      replacement: { base64: replacement.toString('base64') },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });
  await expect(frame.getByRole('textbox', { name: 'File text' })).toHaveCount(0);
  await expect(page.locator('html')).toHaveAttribute('data-saved-file', /\S/);
  await expect
    .poll(() => runSiteTool(frame, 'tesseract_read_view'))
    .toMatchObject({
      snapshot: {
        context: {
          joints: expect.arrayContaining([expect.objectContaining({ min: -0.5, max: 0.75 })]),
        },
      },
    });
});

test('Markdown autosave preserves text through a conflict and keeps its source encoding', async ({
  page,
}) => {
  await mockSiteTools(page);
  const frame = await openWritableFixture(page, 'README.md', Buffer.from('\uFEFF# Title\r\n'));
  const editor = frame.getByRole('textbox', { name: 'File text' });
  const host = page.locator('html');
  await expect(editor).toHaveValue('# Title\n');
  await expect(frame.getByRole('button', { name: 'Edit text' })).toHaveCount(0);
  const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
  };
  await host.evaluate((element) => {
    element.dataset.forceConflict = 'true';
  });
  await editor.fill('# Revised\nSecond line\n');
  expect(
    await runSiteTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: { kind: 'replace_text', text: 'An agent edit' },
    }),
  ).toMatchObject({ error: expect.stringContaining('text changes') });
  await expect(frame.getByRole('alert')).toContainText('The file changed');
  await expect(editor).toHaveValue('# Revised\nSecond line\n');
  await expect(host).not.toHaveAttribute('data-saved-file', /\S/);
  await host.evaluate((element) => {
    delete element.dataset.forceConflict;
  });
  await frame.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(host).toHaveAttribute(
    'data-saved-file',
    Buffer.from('\uFEFF# Revised\r\nSecond line\r\n').toString('base64'),
  );
  await expect(editor).toHaveValue('# Revised\nSecond line\n');
  await expect(frame.getByRole('status').filter({ hasText: /^Saved$/ })).toHaveCount(0);
  await expect(frame.getByRole('button', { name: /^(Save|Discard)$/ })).toHaveCount(0);
});

test('a real text revision conflict keeps the draft available to export', async ({ page }) => {
  const frame = await openWritableFixture(page, 'note.txt', Buffer.from('Original'), true);
  const host = page.locator('html');
  const editor = frame.getByRole('textbox', { name: 'File text' });
  await expect(editor).toHaveValue('Original');
  const external = Buffer.from('External change').toString('base64');
  await host.evaluate((element, blob) => (element.dataset.externalBeforeWrite = blob), external);
  await editor.fill('My draft');
  await expect(frame.getByRole('alert')).toContainText('The file changed');
  await expect(editor).toHaveValue('My draft');
  await expect(frame.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
  await frame.getByRole('button', { name: 'Save copy', exact: true }).click();
  await expect(host).toHaveAttribute('data-download', /\S/);
  const contents = JSON.parse((await host.getAttribute('data-download'))!);
  expect(contents[0].resource.blob).toBe(Buffer.from('My draft').toString('base64'));
  await expect(host).not.toHaveAttribute('data-saved-file', /\S/);
  await frame.getByRole('button', { name: 'Revert unsaved changes' }).click();
  await expect(editor).toHaveValue('External change');
});

test('graceful panel teardown flushes text still waiting for autosave', async ({ page }) => {
  const frame = await openWritableFixture(page, 'note.txt', Buffer.from('Original'));
  const editor = frame.getByRole('textbox', { name: 'File text' });
  await editor.fill('Pending');
  expect(await page.locator('html').getAttribute('data-saved-file')).toBeNull();
  await page.evaluate(() =>
    (window as Window & { closeArtifact: () => Promise<void> }).closeArtifact(),
  );
  await expect(page.locator('html')).toHaveAttribute(
    'data-saved-file',
    Buffer.from('Pending').toString('base64'),
  );
  await expect(page.locator('#app')).toHaveCount(0);
});

test('graceful panel teardown finishes a queued text write after the active write', async ({
  page,
}) => {
  const frame = await openWritableFixture(page, 'note.txt', Buffer.from('Original'));
  const editor = frame.getByRole('textbox', { name: 'File text' });
  const host = page.locator('html');
  await host.evaluate((element) => (element.dataset.writeDelay = '500'));
  await editor.fill('First');
  await expect(host).toHaveAttribute('data-saving-file', 'true');
  await editor.fill('Second');
  await page.evaluate(() => window.closeArtifact());
  await expect(host).toHaveAttribute('data-saved-file', Buffer.from('Second').toString('base64'));
  await expect(page.locator('#app')).toHaveCount(0);
});

test('text autosave keeps the editor size and caret while queuing a second write', async ({
  page,
}) => {
  const frame = await openWritableFixture(page, 'note.txt', Buffer.from('Original'));
  const host = page.locator('html');
  const editor = frame.getByRole('textbox', { name: 'File text' });
  const status = frame
    .getByRole('status')
    .filter({ hasText: /^(Changes pending…|Saving…|Saved)$/ });
  await expect(editor).toHaveValue('Original');
  const bounds = await editor.boundingBox();
  await host.evaluate((element) => {
    element.dataset.writeDelay = '500';
  });
  await editor.fill('First');
  await expect(status).toHaveCount(0);
  expect(await editor.boundingBox()).toEqual(bounds);
  await expect(host).toHaveAttribute('data-saving-file', 'true');
  await expect(status).toHaveCount(0);
  expect(await editor.boundingBox()).toEqual(bounds);
  await editor.fill('Second');
  await editor.press('ArrowLeft');
  await expect(host).toHaveAttribute('data-saved-file', Buffer.from('First').toString('base64'));
  await expect(host).toHaveAttribute('data-saved-file', Buffer.from('Second').toString('base64'));
  await expect(status).toHaveCount(0);
  expect(await editor.boundingBox()).toEqual(bounds);
  await expect(editor).toBeFocused();
  await expect
    .poll(() => editor.evaluate((element: HTMLTextAreaElement) => element.selectionStart))
    .toBe(5);
});

for (const [name, original, changed] of [
  ['index.html', '<p>Hello</p>\n', '<p>Edited</p>\n'],
  ['styles.css', '', 'p { color: red; }\n'],
  ['script.js', 'const count = 1;\n', 'const count = 2;\n'],
]) {
  test(`a writable ${name} opens as editable source`, async ({ page }) => {
    const frame = await openWritableFixture(page, name, Buffer.from(original));
    const editor = frame.getByRole('textbox', { name: 'File text' });
    await expect(editor).toHaveValue(original);
    await editor.fill(changed);
    await expect(page.locator('html')).toHaveAttribute(
      'data-saved-file',
      Buffer.from(changed).toString('base64'),
    );
  });
}

test('typing in a ZIP member saves that entry and keeps it open', async ({ page }) => {
  const source = zipSync({
    'site/index.html': strToU8('<p>Hello</p>\n'),
    'site/styles.css': strToU8('p { color: red; }\n'),
  });
  const frame = await openWritableFixture(page, 'site.zip', Buffer.from(source));
  await frame.getByRole('button', { name: 'site', exact: true }).click();
  const entry = frame.getByRole('button', { name: 'index.html', exact: true });
  await entry.click();
  const editor = frame.getByRole('textbox', { name: 'File text' });
  await expect(editor).toHaveValue('<p>Hello</p>\n');
  await editor.fill('<p>Updated</p>\n');
  const sibling = frame.getByRole('button', { name: 'styles.css', exact: true });
  await expect(sibling).toBeDisabled();
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-file', /\S/);
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const entries = unzipSync(Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64'));
  expect(entries).toEqual({
    'site/index.html': strToU8('<p>Updated</p>\n'),
    'site/styles.css': strToU8('p { color: red; }\n'),
  });
  await expect(entry).toHaveAttribute('aria-pressed', 'true');
  await expect(editor).toHaveValue('<p>Updated</p>\n');
  await expect(sibling).toBeEnabled();
  await expect(editor).toBeFocused();
  await editor.fill('<p>Updated again</p>\n');
  await expect
    .poll(async () => {
      const saved = (await host.getAttribute('data-saved-file'))!;
      return unzipSync(Buffer.from(saved, 'base64'))['site/index.html'];
    })
    .toEqual(strToU8('<p>Updated again</p>\n'));
  await expect(editor).toBeFocused();
});

test('an agent edits a SQLite cell and reads the changed row from the saved database', async ({
  page,
}) => {
  await mockSiteTools(page);
  const source = await readFile(resolve('test/fixtures/structured/rows.sqlite'));
  const frame = await openWritableFixture(page, 'rows.sqlite', source);
  const table = frame.getByLabel('Table', { exact: true });
  await table.selectOption('samples');
  await frame.getByRole('row').filter({ hasText: 'sample-0' }).click();
  await expect(frame.getByRole('button', { name: 'Edit cell' })).toHaveCount(0);
  const view = (await runSiteTool(frame, 'tesseract_read_view')) as {
    snapshot: { context: { table: string; rowId: string; editableColumns: string[] } };
  };
  const { context } = view.snapshot;
  expect(context).toMatchObject({
    table: 'samples',
    rowId: '1',
    editableColumns: expect.arrayContaining(['name']),
  });
  await autosaveAgentFileEdit(
    frame,
    {
      kind: 'set_value',
      table: context.table,
      rowId: context.rowId,
      column: 'name',
      value: 'changed sample',
    },
    'tesseract_stage_fast_edit',
  );
  await expect(page.locator('html')).toHaveAttribute('data-saved-file', /\S/);
  await table.selectOption('samples');
  await expect(frame.getByRole('row').filter({ hasText: 'changed sample' })).toBeVisible();
});

test('shared text controls navigate the writable editor without saving', async ({ page }) => {
  await mockSiteTools(page);
  const original = 'Top\nFirst [term]\nBetween\nNext [term]\nTail';
  const frame = await openWritableFixture(page, 'notes.md', Buffer.from(original));
  const editor = frame.getByRole('textbox', { name: 'File text' });
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  const apply = (change: object) =>
    runSiteTool(frame, 'tesseract_change_view', {
      action: { kind: 'text_view', ...change },
    });
  await expect.poll(read).toMatchObject({ snapshot: { context: { kind: 'text', lineCount: 5 } } });
  await expect(frame.getByRole('group', { name: 'Text controls' })).toHaveCount(0);
  expect(await apply({ find: '[term]' })).toHaveProperty('message');
  await expect
    .poll(() => editor.evaluate((node: HTMLTextAreaElement) => node.selectionStart))
    .toBe(original.indexOf('[term]'));
  expect(await apply({ match: 'next', wrap: false })).toHaveProperty('message');
  await expect
    .poll(read)
    .toMatchObject({ snapshot: { context: { line: 4, wrap: false, find: '[term]' } } });
  expect(await apply({ line: 5 })).toHaveProperty('message');
  await expect
    .poll(() => editor.evaluate((node: HTMLTextAreaElement) => node.selectionStart))
    .toBe(original.indexOf('Tail'));
  await expect(editor).toHaveValue(original);
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-file', /\S/);
});

test('shared table controls sort visible rows and jump to a source row', async ({ page }) => {
  await mockSiteTools(page);
  const original = await readFile(resolve('test/fixtures/structured/rows.sqlite'));
  const frame = await openWritableFixture(page, 'rows.sqlite', original);
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  const apply = (change: object) =>
    runSiteTool(frame, 'tesseract_change_view', {
      action: { kind: 'table_view', ...change },
    });
  await expect.poll(read).toMatchObject({ snapshot: { context: { kind: 'table' } } });
  expect(
    await apply({ table: 'samples', sort: { column: 'score', direction: 'desc' } }),
  ).toHaveProperty('message');
  await expect(frame.locator('tbody tr').first()).toContainText('sample-63');
  expect(await apply({ row: 1, column: 'name' })).toHaveProperty('message');
  await expect
    .poll(() => frame.getByLabel('Table preview').evaluate((node) => node.scrollTop))
    .toBeGreaterThan(0);
  expect(
    await apply({ row: 66, filter: 'sample-65', column: 'score', columns: ['score'] }),
  ).toHaveProperty('message');
  await expect(frame.getByRole('columnheader', { name: /^name/i })).toHaveCount(0);
  await expect(frame.locator('td[data-selected]')).toHaveText('4611686018427387969');
  await expect.poll(read).toMatchObject({
    snapshot: { context: { offset: 64, row: 66, column: 'score', rowCount: 1 } },
  });
  expect(await apply({ row: 1, filter: '', column: 'missing' })).toHaveProperty('error');
  await expect.poll(read).toMatchObject({
    snapshot: { context: { offset: 64, row: 66, column: 'score', rowCount: 1 } },
  });
  await frame.getByRole('button', { name: 'Show all columns' }).click();
  await expect(frame.getByRole('columnheader', { name: /^name/i })).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-file', /\S/);
});

test('shared array controls inspect decoded values in NumPy, NetCDF, and HDF5', async ({
  page,
}) => {
  await mockSiteTools(page);
  const frame = page.frameLocator('#app');
  const read = async () =>
    (await runSiteTool(frame, 'tesseract_read_view')) as {
      snapshot?: {
        context?: { kind: string; datasets?: { name: string; previewCount: number }[] };
      };
    };
  for (const name of ['array.npy', 'climate.nc', 'datasets.h5', 'arrays.npz']) {
    await open(page, `scientific/${name}`);
    if (name.endsWith('.npz'))
      await frame.getByRole('button', { name: 'positions.npy', exact: true }).click();
    await expect.poll(read).toMatchObject({ snapshot: { context: { kind: 'array' } } });
    const dataset = (await read()).snapshot!.context!.datasets!.find(
      ({ previewCount }) => previewCount >= 2,
    )!;
    expect(dataset).toBeDefined();
    expect(
      await runSiteTool(frame, 'tesseract_change_view', {
        action: { kind: 'array_view', dataset: dataset.name, index: 1, length: 1 },
      }),
    ).toHaveProperty('message');
    await expect
      .poll(async () => JSON.parse((await frame.getByLabel('Data preview').textContent()) ?? '{}'))
      .toMatchObject({
        dataset: dataset.name,
        index: 1,
        preview: [expect.anything()],
      });
    await expect(frame.getByLabel('Index', { exact: true })).toHaveValue('1');
    const preview = (await frame.getByLabel('Data preview').boundingBox())!;
    const controls = (await frame.getByRole('form', { name: 'Array controls' }).boundingBox())!;
    expect(controls.y).toBeGreaterThanOrEqual(preview.y + preview.height);
  }
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-file', /\S/);
});

test('an agent stages a map edit and can preview a general replacement before saving', async ({
  page,
}) => {
  await mockSiteTools(page);
  const source = await readFile(resolve('test/fixtures/structured/tracks.geojson'));
  const frame = await openWritableFixture(page, 'tracks.geojson', source);
  const mapFeature = frame.getByRole('combobox', { name: 'Map feature' });
  await mapFeature.selectOption({ label: 'Downtown route' });
  await expect(frame.getByRole('button', { name: 'Rename feature' })).toHaveCount(0);
  const featureId = await mapFeature.inputValue();
  expect(
    await runSiteTool(frame, 'tesseract_change_view', {
      action: { kind: 'map_view', featureId, focus: true, pan: { x: 0.1, y: 0 } },
    }),
  ).toHaveProperty('message');
  await expect(frame.getByLabel('Feature attributes')).toContainText('open');
  await expect
    .poll(() => runSiteTool(frame, 'tesseract_read_view'))
    .toMatchObject({
      snapshot: {
        context: { kind: 'map', featureId, attributes: expect.stringContaining('open') },
      },
    });
  await expect(frame.getByRole('group', { name: 'Map controls' })).toHaveCount(0);
  await frame.getByLabel('Map preview').press('Home');
  await expect
    .poll(() => runSiteTool(frame, 'tesseract_read_view'))
    .toMatchObject({
      snapshot: { context: { scale: 1, offset: [0, 0], featureId } },
    });
  const original = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
  };
  const { artifactId, revision } = original;
  expect(original).toMatchObject({
    editing: {
      fastActions: ['rename', 'replace_text'],
      replace: true,
    },
  });
  expect(
    await runPreviewTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: { kind: 'rename', name: 'Agent route' },
    }),
  ).toMatchObject({ status: 'staged' });
  await expect(mapFeature.locator('option').filter({ hasText: 'Agent route' })).toHaveCount(1);
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-file', /\S/);
  expect(
    await runSiteTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: { kind: 'rename', target: featureId, name: 'Stale route' },
    }),
  ).toMatchObject({ error: expect.stringMatching(/changed/) });
  await finishPreviewEdit(frame, 'discard');
  await expect(mapFeature.locator('option').filter({ hasText: 'Downtown route' })).toHaveCount(1);
  expect(
    await runSiteTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: { kind: 'transform', translation: [1, 0, 0] },
    }),
  ).toHaveProperty('error');
  const replacement = Buffer.from(source.toString().replace('Downtown route', 'Replacement route'));
  const path = resolve(temp, 'replacement.geojson');
  await writeFile(path, replacement);
  expect(
    await runPreviewTool(frame, 'tesseract_stage_file_replacement', {
      artifactId,
      revision,
      replacement: { path },
    }),
  ).toMatchObject({ status: 'staged' });
  await expect(mapFeature.locator('option').filter({ hasText: 'Replacement route' })).toHaveCount(
    1,
  );
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-file', /\S/);
  await page.locator('html').evaluate((element) => {
    element.dataset.forceConflict = 'true';
  });
  expect(await editDraftInChat(frame, 'save')).toMatchObject({
    error: expect.stringContaining('The file changed'),
  });
  await expect
    .poll(() => runSiteTool(frame, 'tesseract_read_view'))
    .toMatchObject({
      editing: {
        draft: 'ready',
        saveError: { message: expect.stringContaining('The file changed') },
      },
    });
  await expect(mapFeature.locator('option').filter({ hasText: 'Replacement route' })).toHaveCount(
    1,
  );
  await page.locator('html').evaluate((element) => {
    delete element.dataset.forceConflict;
  });
  await finishPreviewEdit(frame, 'save');
  await expect(page.locator('html')).toHaveAttribute(
    'data-saved-file',
    replacement.toString('base64'),
  );
  await expect(mapFeature.locator('option').filter({ hasText: 'Replacement route' })).toHaveCount(
    1,
  );
  await mapFeature.selectOption({ label: 'Replacement route' });
  await autosaveAgentFileEdit(frame, {
    kind: 'rename',
    name: 'Autosaved route',
  });
  await expect(mapFeature.locator('option').filter({ hasText: 'Autosaved route' })).toHaveCount(1);
});

test('an archive entry draft can be discarded back to the same entry', async ({ page }) => {
  await mockSiteTools(page);
  await open(page, resolve(temp, 'bundle.zip'));
  const frame = page.frameLocator('#app');
  await frame.getByRole('searchbox', { name: 'Filter entries' }).fill('readme');
  await frame.getByRole('button', { name: 'nested/readme.txt', exact: true }).click();
  await expect(frame.getByText('archive contents', { exact: true })).toBeVisible();
  const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
  };
  expect(
    await runSiteTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: { kind: 'replace_text', text: 'edited archive entry' },
    }),
  ).toMatchObject({ status: 'staged' });
  await expect(frame.getByText('edited archive entry', { exact: true })).toBeVisible();
  await expect(frame.getByRole('group', { name: 'Review file edit' })).toHaveCount(0);
  await finishPreviewEdit(frame, 'discard');
  await expect(frame.getByText('archive contents', { exact: true })).toBeVisible();
  expect(await runSiteTool(frame, 'tesseract_read_view')).toMatchObject({ artifactId, revision });
});

test('a replacement keeps the model camera, navigation, and selected part through save', async ({
  page,
}) => {
  await mockSiteTools(page);
  const star = (points: number) => {
    const ring = Array.from({ length: points * 2 }, (_, i) => {
      const angle = (i * Math.PI) / points;
      const radius = i % 2 ? 0.45 : 1;
      return `v ${Math.sin(angle) * radius} ${Math.cos(angle) * radius} 0`;
    });
    const faces = ring.map((_, i) => `f 1 ${2 + ((i + 1) % ring.length)} ${2 + i}`);
    return Buffer.from(['o Star', 'v 0 0 0', ...ring, ...faces, ''].join('\n'));
  };
  const original = star(5);
  const replacement = star(4);
  const frame = await openWritableFixture(page, 'star.obj', original);
  const { canvas } = await pickVisiblePart(frame);
  const objectId = await canvas.getAttribute('data-selected-part');
  expect(
    await runSiteTool(frame, 'tesseract_change_view', {
      action: { kind: 'zoom_model', direction: 'in', factor: 1.5 },
    }),
  ).toMatchObject({ message: 'Zoomed in.' });
  expect(
    await runSiteTool(frame, 'tesseract_change_view', {
      action: { kind: 'set_model_navigation', scrollSpeed: 2, rotationMode: 'orbit' },
    }),
  ).toHaveProperty('message');
  const read = async () =>
    (await runSiteTool(frame, 'tesseract_read_view', { includeImage: true })) as {
      structuredContent: { artifactId: string; revision: string; editing: { draft?: string } };
      content: { data: string }[];
    };
  const before = await read();
  const host = page.locator('html');
  await host.evaluate((element) => {
    element.dataset.writeDelay = '1000';
  });
  const identity = {
    artifactId: before.structuredContent.artifactId,
    revision: before.structuredContent.revision,
  };
  expect(
    await runSiteTool(frame, 'tesseract_read_file_bytes', { ...identity, offset: 0, length: 9 }),
  ).toMatchObject({ base64: original.subarray(0, 9).toString('base64') });
  expect(
    await runSiteTool(frame, 'tesseract_stage_file_replacement', {
      ...identity,
      replacement: { base64: replacement.toString('base64') },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });
  const autosave = frame.getByRole('group', { name: 'Autosave file edit' });
  await expect(host).toHaveAttribute('data-saving-file', 'true');
  await expect(autosave).toHaveCount(0);
  await expect(canvas).toHaveAttribute('data-selected-part', objectId!);
  const edited = await read();
  expect(edited.content[0].data).not.toBe(before.content[0].data);
  const navigation = { scrollSpeed: 2, rotationMode: 'orbit' };
  expect(edited.structuredContent).toMatchObject({ snapshot: { context: { navigation } } });
  await expect(host).toHaveAttribute('data-saved-file', replacement.toString('base64'));
  await expect.poll(async () => (await read()).structuredContent.editing.draft).toBeUndefined();
  await expect(autosave).toHaveCount(0);
  await expect(canvas).toHaveAttribute('data-selected-part', objectId!);
  await expect
    .poll(async () => (await read()).content[0]?.data === edited.content[0].data)
    .toBe(true);

  const saved = (await read()).structuredContent;
  expect(saved.editing.draft).toBeUndefined();
  expect(saved).toMatchObject({ snapshot: { context: { navigation } } });
  expect(
    await runSiteTool(frame, 'tesseract_read_file_bytes', { ...identity, offset: 0, length: 9 }),
  ).toMatchObject({ error: expect.stringContaining('changed') });
  expect(
    await runSiteTool(frame, 'tesseract_stage_file_replacement', {
      artifactId: saved.artifactId,
      revision: saved.revision,
      replacement: { base64: original.toString('base64') },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });
  await expect(host).toHaveAttribute('data-saved-file', original.toString('base64'));
  await expect.poll(async () => (await read()).structuredContent.editing.draft).toBeUndefined();
  await expect(autosave).toHaveCount(0);
  await expect(canvas).toHaveAttribute('data-selected-part', objectId!);
  await expect
    .poll(async () => (await read()).content[0]?.data === before.content[0].data)
    .toBe(true);
});

test('an agent recolors the selected GLB part and the saved material reloads', async ({ page }) => {
  await mockSiteTools(page);
  const original = await readFile(resolve('test/fixtures/artifacts/bracket.glb'));
  const frame = await openWritableFixture(page, 'bracket.glb', original);
  const { canvas } = await pickVisiblePart(frame);
  const objectId = await canvas.getAttribute('data-selected-part');
  await expect(frame.getByRole('button', { name: 'Edit color' })).toHaveCount(0);
  const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
  };
  expect(
    await runSiteTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: { kind: 'set_color', target: objectId, color: '#ff0000' },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });

  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const edited = Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64');
  expect(edited.subarray(20 + edited.readUInt32LE(12))).toEqual(
    original.subarray(20 + original.readUInt32LE(12)),
  );
  await expect
    .poll(() => runSiteTool(frame, 'tesseract_read_view'))
    .toMatchObject({
      snapshot: {
        name: 'bracket.glb',
        context: {
          objects: expect.arrayContaining([
            expect.objectContaining({
              id: objectId,
              color: '#ff0000',
              name: expect.any(String),
              textured: false,
            }),
          ]),
        },
      },
    });
  await expect(canvas).toHaveAttribute('data-selected-part', objectId!);
});

test('a shared rename resolves the selected GLB node', async ({ page }) => {
  await mockSiteTools(page);
  const original = await readFile(resolve('test/fixtures/artifacts/bench-vise.glb'));
  const frame = await openWritableFixture(page, 'bench-vise.glb', original);
  const { canvas } = await pickVisiblePart(frame);
  const objectId = (await canvas.getAttribute('data-selected-part'))!;
  const view = await runSiteTool(frame, 'tesseract_read_view');
  expect(view).toMatchObject({ editing: { fastActions: ['transform', 'rename', 'set_color'] } });
  await autosaveAgentFileEdit(
    frame,
    { kind: 'rename', name: 'Renamed part' },
    'tesseract_stage_fast_edit',
  );
  await expect
    .poll(() => runSiteTool(frame, 'tesseract_read_view'))
    .toMatchObject({
      snapshot: { selected: { objectId, objectName: 'Renamed part' } },
    });
});

test('an agent glTF color edit saves to the original document without changing buffer URIs', async ({
  page,
}) => {
  await mockSiteTools(page);
  const binary = await readFile(resolve('test/fixtures/artifacts/bracket.glb'));
  const jsonLength = binary.readUInt32LE(12);
  const source = JSON.parse(binary.subarray(20, 20 + jsonLength).toString());
  const uri =
    'data:application/octet-stream;base64,' + binary.subarray(28 + jsonLength).toString('base64');
  source.buffers[0].uri = uri;
  const frame = await openWritableFixture(
    page,
    'bracket.gltf',
    Buffer.from(JSON.stringify(source)),
  );
  const { canvas } = await pickVisiblePart(frame);
  const objectId = await canvas.getAttribute('data-selected-part');
  await expect(frame.getByRole('button', { name: 'Edit color' })).toHaveCount(0);
  const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
  };
  expect(
    await runSiteTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: { kind: 'set_color', target: objectId, color: '#ff0000' },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const output = JSON.parse(
    Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64').toString(),
  );
  expect(output.buffers).toEqual(source.buffers);
  expect(output.bufferViews).toEqual(source.bufferViews);
  expect(output.materials).toContainEqual(
    expect.objectContaining({
      pbrMetallicRoughness: expect.objectContaining({ baseColorFactor: [1, 0, 0, 1] }),
    }),
  );
});

test('an agent saves the selected STEP face color without replacing the CAD geometry', async ({
  page,
}) => {
  await mockSiteTools(page);
  const original = await readFile(resolve(temp, 'part.step'));
  const frame = await openWritableFixture(page, 'part.step', original);
  await expect(frame.locator(readyModel)).toBeVisible();
  const host = page.locator('html');
  const parserReads = await host.getAttribute('data-parser-reads');
  expect(Number(parserReads)).toBeGreaterThan(0);
  const { canvas } = await pickVisiblePart(frame, true);
  await expect(canvas).toHaveAttribute('data-selected-part', /\/surface\//);
  await expect(frame.getByRole('button', { name: 'Edit color' })).toHaveCount(0);
  const [, objectId, face] = /^(object-\d+)\/surface\/(\d+)$/.exec(
    (await canvas.getAttribute('data-selected-part'))!,
  )!;
  const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
  };
  const bounds = await canvas.boundingBox();
  const autosave = frame.getByRole('group', { name: 'Autosave file edit' });
  await host.evaluate((element) => {
    element.dataset.writeDelay = '800';
  });
  const save = runSiteTool(frame, 'tesseract_stage_fast_edit', {
    artifactId,
    revision,
    action: { kind: 'set_color', target: objectId, faceIndex: Number(face), color: '#ff0000' },
  });
  await expect(host).toHaveAttribute('data-saving-file', 'true');
  await expect(autosave).toHaveCount(0);
  expect(await canvas.boundingBox()).toEqual(bounds);
  expect(await save).toMatchObject({ status: 'staged', autoSave: true });
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const output = Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64').toString();
  expect(/COLOUR_RGB\('',1\.0+,0\.0+,0\.0+\)/.test(output)).toBe(true);
  expect(output.match(/^#\d+\s*=\s*ADVANCED_FACE[^;]+;/gm)).toEqual(
    original.toString().match(/^#\d+\s*=\s*ADVANCED_FACE[^;]+;/gm),
  );
  await expect
    .poll(
      async () =>
        (
          (await runSiteTool(frame, 'tesseract_read_view')) as {
            revision: string;
          }
        ).revision,
    )
    .not.toBe(revision);
  await expect(frame.locator(readyModel)).toBeVisible();
  await expect(autosave).toHaveCount(0);
  expect(await canvas.boundingBox()).toEqual(bounds);
  await expect(host).toHaveAttribute('data-parser-reads', parserReads!);
});

test('Codex can change an SVG background from chat without a viewer color picker', async ({
  page,
}) => {
  await mockSiteTools(page);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>');
  const path = resolve(temp, 'drawing.svg');
  await writeFile(path, svg);
  await open(page, path);
  const frame = page.frameLocator('#app');
  const image = frame.getByRole('img', { name: 'drawing.svg' });
  await expect(image).toBeVisible();
  await expect(frame.locator('input[type="color"]')).toHaveCount(0);
  await expect(frame.getByRole('button', { name: 'Set background' })).toHaveCount(0);
  const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
  };
  expect(
    await runSiteTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: {
        kind: 'replace_text',
        find: '/>',
        text: '><rect width="32" height="32" fill="#224466"/></svg>',
      },
    }),
  ).toMatchObject({ status: 'staged' });
  await expect(image).toBeVisible();
  await expect
    .poll(() =>
      image.evaluate(async (element: HTMLImageElement) => {
        await element.decode();
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(element, 0, 0);
        return [...ctx.getImageData(0, 0, 1, 1).data];
      }),
    )
    .toEqual([34, 68, 102, 255]);
});

test('an agent rotates and saves a writable STL with its facet data intact', async ({ page }) => {
  await mockSiteTools(page);
  const original = await readFile(resolve('test/fixtures/artifacts/bracket.stl'));
  const frame = await openWritableFixture(page, 'bracket.stl', original);
  await expect(frame.locator(readyModel)).toBeVisible();
  await expect(frame.getByRole('button', { name: 'Edit model' })).toHaveCount(0);
  await autosaveAgentFileEdit(frame, { kind: 'transform', rotation: { axis: 'y', degrees: 90 } });
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const output = Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64');
  expect(output.length).toBe(original.length);
  expect(output.subarray(0, 84)).toEqual(original.subarray(0, 84));
  expect(output.readFloatLE(96)).toBe(original.readFloatLE(104));
  expect(output.readFloatLE(100)).toBe(original.readFloatLE(100));
  expect(output.readFloatLE(104)).toBe(-original.readFloatLE(96));
  expect(output.subarray(132, 134)).toEqual(original.subarray(132, 134));
  await expect(frame.locator(readyModel)).toBeVisible();
});

test('an agent autosaves a Radiance exposure edit in the same HDR file', async ({ page }) => {
  await mockSiteTools(page);
  const source = await readFile(resolve('test/fixtures/raster/sample.hdr'));
  const frame = await openWritableFixture(page, 'sample.hdr', source);
  const canvas = frame.getByRole('button', { name: 'Composite preview' });
  await expect(canvas).toBeVisible();
  const readPixel = () =>
    canvas.evaluate((node: HTMLCanvasElement) =>
      Array.from(node.getContext('2d')!.getImageData(0, 0, 1, 1).data),
    );
  const original = await readPixel();
  await expect(frame.getByRole('button', { name: 'Darken', exact: true })).toHaveCount(0);
  const { artifactId, revision } = (await runSiteTool(
    frame,
    'tesseract_read_view',
  )) as ViewIdentity;
  const replacement = Buffer.from(source);
  replacement[48]--;
  expect(await runSiteTool(frame, 'tesseract_read_view')).toMatchObject({
    editing: { fastActions: [], replace: true },
  });
  expect(
    await runSiteTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: { kind: 'darken_image' },
    }),
  ).toMatchObject({ error: expect.stringContaining('same-format file replacement') });
  for (const removed of [
    'edit_model',
    'stage_file_edit',
    'stage_gltf_edit',
    'stage_glb_drill',
    'stage_stl_drill',
    'stage_stl_edit',
  ])
    expect(await runSiteTool(frame, 'tesseract_' + removed)).toBeUndefined();
  expect(
    await runSiteTool(frame, 'tesseract_stage_file_replacement', {
      artifactId,
      revision,
      replacement: { base64: replacement.toString('base64') },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });
  await expect.poll(readPixel).not.toEqual(original);
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const edited = Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64');
  expect(edited.length).toBe(source.length);
  expect(edited[48]).toBe(source[48] - 1);
});

test('an agent trims a FLAC and saves audio with a shorter duration', async ({ page }) => {
  await mockSiteTools(page);
  const source = await readFile(resolve('test/fixtures/media/sample.flac'));
  const frame = await openWritableFixture(page, 'sample.flac', source);
  const audio = frame.locator('audio:visible');
  const getDuration = () => audio.evaluate((element: HTMLAudioElement) => element.duration);
  await expect.poll(getDuration).toBeGreaterThan(0);
  await expect(frame.getByRole('button', { name: 'Trim', exact: true })).toHaveCount(0);
  const duration = await getDuration();
  await autosaveAgentFileEdit(
    frame,
    { kind: 'trim', start: 0, end: duration * 0.65 },
    'tesseract_stage_fast_edit',
  );
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const edited = Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64');
  expect(edited.subarray(0, 4).toString()).toBe('fLaC');
  await expect.poll(getDuration).toBeLessThan(duration);
});

test('shared playback controls operate a native audio preview without saving', async ({ page }) => {
  await mockSiteTools(page);
  const pcm = Buffer.alloc(44 + 32000);
  pcm.write('RIFF', 0);
  pcm.writeUInt32LE(pcm.length - 8, 4);
  pcm.write('WAVEfmt ', 8);
  pcm.writeUInt32LE(16, 16);
  pcm.writeUInt16LE(1, 20); // PCM
  pcm.writeUInt16LE(1, 22);
  pcm.writeUInt32LE(8000, 24);
  pcm.writeUInt32LE(16000, 28);
  pcm.writeUInt16LE(2, 32);
  pcm.writeUInt16LE(16, 34);
  pcm.write('data', 36);
  pcm.writeUInt32LE(pcm.length - 44, 40);
  const path = resolve(temp, 'playback.wav');
  await writeFile(path, pcm);
  await open(page, path);
  const frame = page.frameLocator('#app');
  const audio = frame.locator('audio');
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  const apply = (change: object) =>
    runSiteTool(frame, 'tesseract_change_view', {
      action: { kind: 'playback', ...change },
    });
  await expect
    .poll(read)
    .toMatchObject({ snapshot: { context: { kind: 'media', media: 'audio' } } });
  const duration = await audio.evaluate((node: HTMLAudioElement) => node.duration);
  const end = duration * 0.75;
  expect(
    await apply({ range: { start: 0, end }, seek: end / 2, volume: 0.3, loop: true }),
  ).toHaveProperty('message');
  await expect.poll(read).toMatchObject({
    snapshot: { context: { loop: true, volume: 0.3, range: { start: 0, end } } },
  });
  expect(await apply({ playing: true })).toHaveProperty('message');
  await expect.poll(read).toMatchObject({ snapshot: { context: { playing: true } } });
  expect(await apply({ playing: false, range: null, loop: false })).toHaveProperty('message');
  await expect.poll(read).toMatchObject({ snapshot: { context: { playing: false, loop: false } } });
  expect(await apply({ seek: '1000000000' })).toHaveProperty('error');
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-file', /\S/);
});

test('video preview steps through real frame timestamps', async ({ page }) => {
  await mockSiteTools(page);
  await open(page, 'video.mp4');
  const frame = page.frameLocator('#app');
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  const apply = (change: object) =>
    runSiteTool(frame, 'tesseract_change_view', {
      action: { kind: 'playback', ...change },
    });
  await expect
    .poll(read)
    .toMatchObject({ snapshot: { context: { kind: 'media', media: 'video', time: 0 } } });
  expect(await apply({ step: 'next' })).toHaveProperty('message');
  const video = frame.locator('video');
  await expect
    .poll(() => video.evaluate((node: HTMLVideoElement) => node.currentTime))
    .toBeGreaterThan(0);
  expect(await apply({ step: 'previous' })).toHaveProperty('message');
  await expect
    .poll(() => video.evaluate((node: HTMLVideoElement) => node.currentTime))
    .toBeCloseTo(0, 3);
});

test('shared playback uses the MCAP timeline and its existing transport', async ({ page }) => {
  await mockSiteTools(page);
  await open(page, 'cameras.mcap');
  const frame = page.frameLocator('#app');
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  const apply = (change: object) =>
    runSiteTool(frame, 'tesseract_change_view', {
      action: { kind: 'playback', ...change },
    });
  const video = frame.getByLabel('Recorded camera video');
  await expect(video).toHaveAttribute('data-frame-timestamp-ns', /^\d+$/);
  expect(await apply({ seek: '42100000000' })).toHaveProperty('message');
  await expect(video).toHaveAttribute('data-frame-timestamp-ns', '42100000000');
  expect(await apply({ range: { start: 0.1, end: 0.3 }, loop: true })).toHaveProperty('message');
  await expect.poll(read).toMatchObject({
    snapshot: {
      context: { loop: true, range: { startNs: '42100000000', endNs: '42300000000' } },
    },
  });
  await expect
    .poll(() => video.evaluate((node: HTMLVideoElement) => node.readyState))
    .toBeGreaterThan(1);
  expect(await apply({ playing: true })).toHaveProperty('message');
  await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.paused)).toBe(false);
  expect(await video.evaluate((node: HTMLVideoElement) => node.loop)).toBe(true);
  await expect.poll(read).toMatchObject({ snapshot: { context: { playing: true } } });
  expect(await apply({ playing: false, loop: false, range: null })).toHaveProperty('message');
  await expect.poll(read).toMatchObject({ snapshot: { context: { playing: false, loop: false } } });
});

test('an agent previews, discards, and saves a batched bench vise edit', async ({ page }) => {
  await mockSiteTools(page);
  const source = await readFile(resolve('test/fixtures/artifacts/bench-vise.glb'));
  const frame = await openWritableFixture(page, 'bench-vise.glb', source);
  await expect(frame.locator(readyModel)).toBeVisible();
  type Panel = {
    artifactId: string;
    revision: string;
    snapshot: {
      context: { objects: { name: string; node: number; primitive: number; color?: string }[] };
    };
  };
  const readPanel = async () => (await runSiteTool(frame, 'tesseract_read_view')) as Panel;
  const host = page.locator('html');

  const stageJawCopy = async () => {
    const { artifactId, revision, snapshot } = await readPanel();
    const jaw = snapshot.context.objects.find(({ name }) => name === 'Fixed jaw');
    expect(jaw).toMatchObject({ node: 1, primitive: 0 });
    const bytes = editGltfScene(Uint8Array.from(source).buffer, 'glb', [
      { kind: 'duplicate', node: jaw!.node, as: 'jawCopy', name: 'Blue jaw' },
      { kind: 'translate', node: 'jawCopy', offset: [0.02, 0, 0] },
      { kind: 'set_color', node: 'jawCopy', color: '#0066ff' },
    ]);
    const path = resolve(temp, 'vise-with-copy.glb');
    await writeFile(path, new Uint8Array(bytes));
    expect(
      await runPreviewTool(frame, 'tesseract_stage_file_replacement', {
        artifactId,
        revision,
        replacement: { path },
      }),
    ).toMatchObject({ status: 'staged', name: 'bench-vise.glb' });
    await expect(frame.getByRole('group', { name: 'Review file edit' })).toHaveCount(0);
    await expect
      .poll(async () => (await readPanel()).snapshot.context.objects)
      .toContainEqual(expect.objectContaining({ name: 'Blue jaw', node: 4, color: '#0066ff' }));
    expect(await host.getAttribute('data-saved-file')).toBeNull();
  };

  await stageJawCopy();
  await frame.getByRole('main').evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['Other file'], 'other.txt'));
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
  });
  await expect(frame.getByRole('alert')).toContainText('finish or discard the open edit');
  await finishPreviewEdit(frame, 'discard');
  await expect(frame.locator(readyModel)).toBeVisible();
  await expect.poll(async () => (await readPanel()).snapshot.context.objects).toHaveLength(4);

  await stageJawCopy();
  const { artifactId, revision } = await readPanel();
  await runSiteTool(frame, 'tesseract_finish_file_edit', {
    artifactId,
    revision,
  });
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const bytes = Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64');
  const end = 20 + bytes.readUInt32LE(12);
  const edited = JSON.parse(bytes.toString('utf8', 20, end));
  expect(edited.nodes[4]).toMatchObject({ name: 'Blue jaw', translation: [0.02, 0, 0] });
  expect(bytes.subarray(end)).toEqual(source.subarray(20 + source.readUInt32LE(12)));
  await expect(frame.locator(readyModel)).toBeVisible();
  await expect
    .poll(async () => (await readPanel()).snapshot.context.objects)
    .toContainEqual(expect.objectContaining({ name: 'Blue jaw', node: 4, color: '#0066ff' }));
});

test('an indexed model without a write grant keeps its draft exportable', async ({ page }) => {
  await mockSiteTools(page);
  const path = resolve('test/fixtures/artifacts/bracket.stl');
  const source = await readFile(path);
  const uri = 'host-resource://bracket.stl';
  const input = { file: { name: 'bracket.stl', resourceUri: uri } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    boundFilePath: path,
    fileResource: { uri, mimeType: 'model/stl', blob: source.toString('base64') },
    download: true,
  });
  await expect(frame.locator(readyModel)).toBeVisible();
  const view = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
    editing: { canSave: boolean };
  };
  expect(view.editing.canSave).toBe(false);
  expect(
    await runSiteTool(frame, 'tesseract_stage_fast_edit', {
      artifactId: view.artifactId,
      revision: view.revision,
      action: { kind: 'transform', rotation: { axis: 'y', degrees: 90 } },
    }),
  ).toMatchObject({ status: 'staged', canSave: false });
  await expect(frame.getByRole('group', { name: 'Review file edit' })).toHaveCount(0);
  const host = page.locator('html');
  expect(await host.getAttribute('data-download')).toBeNull();
  await finishPreviewEdit(frame, 'copy');
  await expect(host).toHaveAttribute('data-download', /\S/);
  const contents = JSON.parse((await host.getAttribute('data-download'))!);
  expect(contents[0].resource.blob).not.toBe(source.toString('base64'));
  await expect(host).not.toHaveAttribute('data-saved-file', /\S/);
  await frame.getByRole('main').evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['Another file'], 'another.txt'));
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
  });
  await expect(frame.getByText('Another file', { exact: true })).toBeVisible();
});

test('an indexed model confirms its write grant when a direct edit is requested', async ({
  page,
}) => {
  await mockSiteTools(page);
  const path = resolve('test/fixtures/artifacts/bracket.stl');
  const source = await readFile(path);
  const uri = 'host-resource://bracket.stl';
  const input = { file: { name: 'bracket.stl', resourceUri: uri } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    boundFilePath: path,
    fileResource: { uri, mimeType: 'model/stl', blob: source.toString('base64') },
    writeFile: true,
  });
  await expect(frame.locator(readyModel)).toBeVisible();
  const host = page.locator('html');
  await expect(host).not.toHaveAttribute('data-file-reads', /\S/);
  const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
  };
  expect(
    await runSiteTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: { kind: 'transform', rotation: { axis: 'y', degrees: 90 } },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });
  await expect(host).toHaveAttribute('data-file-reads', '1');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
});

test('a model autosave revision conflict keeps Save copy available', async ({ page }) => {
  await mockSiteTools(page);
  const original = await readFile(resolve('test/fixtures/artifacts/bracket.stl'));
  const frame = await openWritableFixture(page, 'bracket.stl', original, true);
  const host = page.locator('html');
  await expect(frame.locator(readyModel)).toBeVisible();
  await host.evaluate(
    (element, blob) => (element.dataset.externalBeforeWrite = blob),
    original.toString('base64'),
  );
  const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
  };
  expect(
    await runSiteTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: { kind: 'transform', rotation: { axis: 'y', degrees: 90 } },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  const failure = { message: expect.stringContaining('The file changed'), conflict: true };
  await expect.poll(read).toMatchObject({ editing: { draft: 'ready', saveError: failure } });
  await expect(frame.getByRole('group', { name: 'Autosave file edit' })).toHaveCount(0);
  await finishPreviewEdit(frame, 'copy');
  await expect(host).toHaveAttribute('data-download', /\S/);
  expect(await read()).toMatchObject({ editing: { saveError: failure } });
  await expect(host).not.toHaveAttribute('data-saved-file', /\S/);
});

for (const [name, part, primPath] of [
  ['workcell.usda', 'Left_station', '/Workcell/Left_station'],
  ['workcell.usdz', 'Left_station', '/Workcell/Left_station'],
  ['binary.usdz', 'cube', '/World/geom/cube'],
]) {
  test(`Codex stages and saves a rendered prim edit in ${name}`, async ({ page }) => {
    await mockSiteTools(page);
    const crate = name === 'binary.usdz';
    const original = crate
      ? Buffer.from(
          zipSync({ 'scene.usdc': await readFile(resolve(temp, 'scene.usdc')) }, { level: 0 }),
        )
      : await readFile(
          name.endsWith('.usda')
            ? resolve('test/fixtures/artifacts/simulation', name)
            : resolve(temp, name),
        );
    const frame = await openWritableFixture(page, name, original);
    const canvas = frame.locator(readyModel);
    await expect(canvas).toBeVisible();
    type Panel = {
      artifactId: string;
      revision: string;
      editing: { fastActions: string[]; draft?: string };
      snapshot: { context: { objects: { name: string; usdPrimPath: string }[] } };
    };
    const read = async () => (await runSiteTool(frame, 'tesseract_read_view')) as Panel;
    await expect
      .poll(async () => (await read()).snapshot.context?.objects)
      .toContainEqual(expect.objectContaining({ name: part, usdPrimPath: primPath }));
    const { artifactId, revision, editing } = await read();
    expect(editing.fastActions).toContain('transform');
    const result = await runPreviewTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: { kind: 'transform', target: primPath, translation: [1, 0, 0] },
    });
    expect(result).toMatchObject({ status: 'staged' });
    await expect(canvas).toBeVisible();
    await expect
      .poll(async () => (await read()).snapshot.context?.objects)
      .toContainEqual(expect.objectContaining({ usdPrimPath: primPath }));
    const host = page.locator('html');
    expect(await host.getAttribute('data-saved-file')).toBeNull();
    await finishPreviewEdit(frame, 'save');
    await expect(host).toHaveAttribute('data-saved-file', /\S/);
    const bytes = Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64');
    const files = name.endsWith('.usdz') ? unzipSync(bytes) : undefined;
    const edited = files ? Buffer.from(Object.values(files)[0]).toString() : bytes.toString();
    expect(edited).toContain('matrix4d xformOp:transform:tesseract');
    if (crate) expect(files?.['scene.usdc']).toEqual(unzipSync(original)['scene.usdc']);
    await expect.poll(async () => (await read()).editing.draft).toBeUndefined();
    await expect(canvas).toBeVisible();
  });
}

test('model autosave keeps the original file when the edited preview fails', async ({ page }) => {
  await mockSiteTools(page);
  const original = await readFile(resolve('test/fixtures/artifacts/bracket.stl'));
  const frame = await openWritableFixture(page, 'bracket.stl', original);
  await expect(frame.locator(readyModel)).toBeVisible();
  const viewport = frame.getByRole('region', { name: 'Artifact preview' });
  const bounds = await viewport.boundingBox();
  const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
  };
  const base64 = Buffer.from('solid broken\nendsolid broken\n').toString('base64');
  expect(
    await runSiteTool(frame, 'tesseract_stage_file_replacement', {
      artifactId,
      revision,
      replacement: { base64 },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });
  await expect
    .poll(() => runSiteTool(frame, 'tesseract_read_view'))
    .toMatchObject({
      editing: { draft: 'error' },
    });
  await expect(frame.locator(`${readyModel}:visible`)).toBeVisible();
  expect(await viewport.boundingBox()).toEqual(bounds);
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-file', /\S/);
  await finishPreviewEdit(frame, 'discard');
  await expect(frame.locator(readyModel)).toBeVisible();
  expect(await runSiteTool(frame, 'tesseract_read_view')).toMatchObject({ artifactId, revision });
});

test('autosave waits for replacement media to load before writing', async ({ page }) => {
  await mockSiteTools(page);
  const frame = await openWritableFixture(
    page,
    'sample.flac',
    await readFile(resolve('test/fixtures/media/sample.flac')),
  );
  const audio = frame.locator('audio:visible');
  const duration = () => audio.evaluate((node: HTMLAudioElement) => node.duration);
  await expect.poll(duration).toBeGreaterThan(0);
  const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
  };
  const base64 = Buffer.from('fLaC').toString('base64');
  expect(
    await runSiteTool(frame, 'tesseract_stage_file_replacement', {
      artifactId,
      revision,
      replacement: { base64 },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });
  await expect
    .poll(() => runSiteTool(frame, 'tesseract_read_view'))
    .toMatchObject({
      editing: { draft: 'error' },
    });
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-file', /\S/);
  await finishPreviewEdit(frame, 'discard');
  await expect.poll(duration).toBeGreaterThan(0);
});

for (const { name, source, action, verifySaved, tool = 'tesseract_stage_fast_edit' } of [
  {
    name: 'bracket.stl',
    source: 'test/fixtures/artifacts/bracket.stl',
    tool: 'tesseract_stage_fast_edit',
    action: { kind: 'transform', scale: 2, translation: [7, 0, 0] },
    verifySaved: (edited: Buffer, original: Buffer) => {
      expect(edited.readFloatLE(96)).toBeCloseTo(original.readFloatLE(96) * 2 + 7);
      expect(edited.subarray(84, 96)).toEqual(original.subarray(84, 96));
    },
  },
  {
    name: 'cube.stp',
    source: 'node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.stp',
    action: { kind: 'rename', name: 'Autosaved cube' },
    verifySaved: (edited: Buffer) =>
      expect(edited.toString()).toContain("PRODUCT('Cube 10x10','Autosaved cube'"),
  },
  {
    name: 'bracket.obj',
    source: 'test/fixtures/artifacts/bracket.obj',
    action: { kind: 'transform', translation: [2, 3, 4] },
    verifySaved: (edited: Buffer) =>
      expect(edited.toString()).toMatch(/^v 3\.850000023841858 3 4$/m),
  },
]) {
  test(`Codex autosaves ${name} without resizing the viewport`, async ({ page }) => {
    await mockSiteTools(page);
    const original = await readFile(resolve(source));
    const frame = await openWritableFixture(page, name, original);
    const canvas = frame.locator(readyModel);
    await expect(canvas).toBeVisible();
    const bounds = await canvas.boundingBox();
    const host = page.locator('html');
    await host.evaluate((element) => {
      element.dataset.writeDelay = '800';
    });
    const read = async () =>
      (await runSiteTool(frame, 'tesseract_read_view')) as {
        artifactId: string;
        revision: string;
        editing: { draft?: string };
      };
    const { artifactId, revision } = await read();
    expect(await runSiteTool(frame, tool, { artifactId, revision, action })).toMatchObject({
      status: 'staged',
      autoSave: true,
    });
    const autosave = frame.getByRole('group', { name: 'Autosave file edit' });
    await expect(host).toHaveAttribute('data-saving-file', 'true');
    await expect(autosave).toHaveCount(0);
    expect(await canvas.boundingBox()).toEqual(bounds);
    await expect(frame.getByRole('button', { name: /^(Save|Discard)$/ })).toHaveCount(0);
    await expect(host).toHaveAttribute('data-saved-file', /\S/);
    verifySaved(Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64'), original);
    await expect
      .poll(async () => {
        const view = await read();
        return Boolean(view?.artifactId && view.artifactId !== artifactId && !view.editing?.draft);
      })
      .toBe(true);
    await expect(canvas).toBeVisible();
    await expect(autosave).toHaveCount(0);
    expect(await canvas.boundingBox()).toEqual(bounds);
  });
}

test('Codex inspects an STL and exports both split halves', async ({ page }) => {
  await mockSiteTools(page);
  const cube = await readFile(
    resolve('node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.stl'),
  );
  const source = Buffer.from(cube.subarray(0, -50));
  source.writeUInt32LE(cube.readUInt32LE(80) - 1, 80);
  const frame = await openWritableFixture(page, 'cube.stl', source, true);
  await expect(frame.locator(readyModel)).toBeVisible();
  const identity = async () => {
    const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
      artifactId: string;
      revision: string;
    };
    return { artifactId, revision };
  };
  expect(await runSiteTool(frame, 'tesseract_inspect_stl', await identity())).toMatchObject({
    triangles: 11,
    boundaryEdges: 3,
  });
  expect(
    await runPreviewTool(frame, 'tesseract_stage_file_replacement', {
      ...(await identity()),
      replacement: { base64: cube.toString('base64') },
    }),
  ).toMatchObject({ status: 'staged' });
  await expect
    .poll(() => runSiteTool(frame, 'tesseract_read_view'))
    .toMatchObject({
      editing: { draft: 'ready' },
    });
  const info = (await runSiteTool(frame, 'tesseract_read_view')) as {
    snapshot: { context: { stlBounds: { min: number[]; max: number[] } } };
  };
  const { min, max } = info.snapshot.context.stlBounds;
  const z = (min[2] + max[2]) / 2;
  expect(
    await runSiteTool(frame, 'tesseract_export_stl_split', {
      ...(await identity()),
      plane: { kind: 'coordinates', point: [0, 0, z], normal: [0, 0, 1] },
    }),
  ).toMatchObject({ status: 'exported', name: 'cube-split.zip' });
  const host = page.locator('html');
  const downloads = JSON.parse((await host.getAttribute('data-download'))!);
  expect(downloads[0].resource.mimeType).toBe('application/zip');
  const archive = unzipSync(Buffer.from(downloads[0].resource.blob, 'base64'));
  expect(Object.keys(archive).sort()).toEqual(['cube-negative.stl', 'cube-positive.stl']);
  for (const part of Object.values(archive)) {
    const bytes = Buffer.from(part);
    expect(bytes.length).toBe(84 + bytes.readUInt32LE(80) * 50);
  }
  await expect(host).not.toHaveAttribute('data-saved-file', /\S/);
  expect(await runSiteTool(frame, 'tesseract_read_view')).toMatchObject({
    editing: { draft: 'ready' },
  });
});

test('Codex previews STEP part color and a product rename in the same draft', async ({ page }) => {
  await mockSiteTools(page);
  const original = await readFile(
    resolve('node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.stp'),
  );
  const frame = await openWritableFixture(page, 'cube.step', original);
  await expect(frame.locator(readyModel)).toBeVisible();
  const read = async () =>
    (await runSiteTool(frame, 'tesseract_read_view')) as {
      artifactId: string;
      revision: string;
      snapshot: { context: { objects: { id: string; name: string }[] } };
    };
  const first = await read();
  const id = first.snapshot.context.objects[0].id;
  expect(
    await runPreviewTool(frame, 'tesseract_stage_fast_edit', {
      artifactId: first.artifactId,
      revision: first.revision,
      action: { kind: 'set_color', target: id, color: '#ff0000' },
    }),
  ).toMatchObject({ status: 'staged' });
  await expect.poll(read).toMatchObject({ editing: { draft: 'ready' } });
  const draft = await read();
  expect(
    await runPreviewTool(frame, 'tesseract_stage_fast_edit', {
      artifactId: draft.artifactId,
      revision: draft.revision,
      action: { kind: 'rename', name: 'Calibration block' },
    }),
  ).toMatchObject({ status: 'staged' });
  await expect
    .poll(async () => (await read()).snapshot.context.objects)
    .toContainEqual(expect.objectContaining({ name: 'Calibration block' }));
  await finishPreviewEdit(frame, 'save');
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const text = Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64').toString();
  expect(text).toContain('Calibration block');
  expect(text).toMatch(/COLOUR_RGB\('',1\.0+,0\.0+,0\.0+\)/);
  await expect(frame.locator(readyModel)).toBeVisible();
});

test('Codex exports a STEP part in millimeters and opens the exported STL', async ({ page }) => {
  await mockSiteTools(page);
  const original = await readFile(
    resolve('node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.stp'),
  );
  const frame = await openWritableFixture(page, 'cube.stp', original, true);
  await expect(frame.locator(readyModel)).toBeVisible();
  const view = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
    editing: { stepMeshExport: boolean };
    snapshot: { context: { objects: { id: string }[] } };
  };
  expect(view.editing.stepMeshExport).toBe(true);
  const { artifactId, revision } = view;
  expect(
    await runSiteTool(frame, 'tesseract_export_step_mesh', {
      artifactId,
      revision,
      objectId: view.snapshot.context.objects[0].id,
      toleranceMm: 0.05,
    }),
  ).toMatchObject({ status: 'exported', name: 'cube-part-1.stl', units: 'mm', triangles: 12 });
  const host = page.locator('html');
  await expect(host).not.toHaveAttribute('data-saved-file', /\S/);
  const downloads = JSON.parse((await host.getAttribute('data-download'))!);
  const mesh = Buffer.from(downloads[0].resource.blob, 'base64');
  const exported = await openWritableFixture(page, 'cube-part-1.stl', mesh);
  await expect(exported.locator(readyModel)).toBeVisible();
  const preview = (await runSiteTool(exported, 'tesseract_read_view')) as {
    snapshot: { context: { stlBounds: { min: number[]; max: number[] } } };
  };
  const { min, max } = preview.snapshot.context.stlBounds;
  const dimensions = max.map((value, axis) => value - min[axis]);
  for (const dimension of dimensions) expect(dimension).toBeCloseTo(10);
});

test('Codex lists USDZ materials and autosaves a shared scale edit', async ({ page }) => {
  await mockSiteTools(page);
  const root = strToU8(`#usda 1.0
def Cube "Part"
{
    double size = 2
}
def Material "Finish"
{
    token outputs:surface.connect = </Finish/Shader.outputs:surface>
    def Shader "Shader"
    {
        uniform token info:id = "UsdPreviewSurface"
        color3f inputs:diffuseColor = (0, 1, 0)
        token outputs:surface
    }
}
`);
  const asset = Uint8Array.of(1, 2, 3);
  const source = Buffer.from(
    zipSync({ 'scene.usda': root, 'assets/data.bin': asset }, { level: 0 }),
  );
  const frame = await openWritableFixture(page, 'part.usdz', source);
  await expect(frame.locator(readyModel)).toBeVisible();
  const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
  };
  expect(
    await runSiteTool(frame, 'tesseract_list_usd_materials', { artifactId, revision }),
  ).toEqual({ paths: ['/Finish'], total: 1 });
  expect(
    await runSiteTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: {
        kind: 'transform',
        target: '/Part',
        scale: 2,
      },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true, name: 'part.usdz' });
  await expect(frame.getByRole('button', { name: /^(Save|Discard)$/ })).toHaveCount(0);
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const output = unzipSync(Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64'));
  expect([...output['assets/data.bin']]).toEqual([...asset]);
  const text = Buffer.from(output['scene.usda']).toString();
  expect(text).toContain('((2, 0, 0, 0), (0, 2, 0, 0), (0, 0, 2, 0)');
  await expect(frame.locator(readyModel)).toBeVisible();
});

test('Rhino object rename stages against the file UUID and saves the native model', async ({
  page,
}) => {
  test.setTimeout(60000);
  await mockSiteTools(page);
  const source = await readFile(resolve('test/fixtures/geometry/block.3dm'));
  const frame = await openWritableFixture(page, 'block.3dm', source);
  await expect(frame.locator(readyModel)).toBeVisible({ timeout: 15000 });
  const read = async () =>
    (await runSiteTool(frame, 'tesseract_read_view')) as {
      artifactId: string;
      revision: string;
      snapshot: { context: { objects: { name: string; rhinoObjectId: string }[] } };
    };
  const current = await read();
  const target = current.snapshot.context.objects[0];
  expect(target.name).toBe('Fixture block');
  expect(target.rhinoObjectId).toMatch(/^[0-9a-f-]{36}$/);
  const name = 'Machined block';
  expect(
    await runPreviewTool(frame, 'tesseract_stage_fast_edit', {
      artifactId: current.artifactId,
      revision: current.revision,
      action: { kind: 'rename', target: target.rhinoObjectId, name },
    }),
  ).toMatchObject({ status: 'staged' });

  const object = async () => (await read()).snapshot.context?.objects[0];
  await expect.poll(object).toMatchObject({ name, rhinoObjectId: target.rhinoObjectId });
  const host = page.locator('html');
  expect(await host.getAttribute('data-saved-file')).toBeNull();
  await finishPreviewEdit(frame, 'save');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const saved = Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64');
  expect(saved.subarray(0, 32)).toEqual(source.subarray(0, 32));
  await expect(frame.locator(readyModel)).toBeVisible();
  await expect.poll(object).toMatchObject({ name, rhinoObjectId: target.rhinoObjectId });
});

test('Codex can rename an FBX model and save the rendered draft in place', async ({ page }) => {
  await mockSiteTools(page);
  const source = await readFile(resolve('test/fixtures/geometry/block.fbx'));
  const frame = await openWritableFixture(page, 'block.fbx', source);
  await expect(frame.locator(readyModel)).toBeVisible();
  const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
  };
  expect(
    await runPreviewTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: { kind: 'rename', target: '1001', name: 'Rotor' },
    }),
  ).toMatchObject({ status: 'staged' });
  await finishPreviewEdit(frame, 'save');
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  expect(Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64').toString()).toContain(
    'Model::Rotor',
  );
  await expect(frame.locator(readyModel)).toBeVisible();
});

test('Codex autosaves compressed text through the archive worker', async ({ page }) => {
  test.setTimeout(60_000);
  await mockSiteTools(page);
  const source = await readFile(resolve('test/fixtures/archives/notes.txt.xz'));
  const frame = await openWritableFixture(page, 'notes.txt.xz', source);
  await expect(frame.getByRole('button', { name: 'notes.txt', exact: true })).toBeVisible({
    timeout: 20_000,
  });
  await autosaveAgentFileEdit(frame, {
    kind: 'replace_text',
    find: 'preview fixture',
    text: 'autosaved change',
  });
  await frame.getByRole('button', { name: 'notes.txt', exact: true }).click();
  await expect(frame.getByLabel('Text preview')).toContainText('Archive autosaved change');
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const bytes = Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64');
  expect(bytes.subarray(0, 6)).toEqual(source.subarray(0, 6));
});

async function countDecodedTextures(page: Page) {
  await page.addInitScript(() => {
    const decode = window.createImageBitmap.bind(window);
    window.createImageBitmap = async (...args: Parameters<typeof createImageBitmap>) => {
      const bitmap = await decode(...args);
      if (args[0] instanceof Blob && args[0].type === 'image/png') {
        const state = document.documentElement.dataset;
        state.decodedTextures = String(Number(state.decodedTextures ?? 0) + 1);
      }
      return bitmap;
    };
  });
}

test('original office archive previews its textured scene and accepts camera controls', async ({
  page,
}) => {
  const source = process.env.TESSERACT_OFFICE_ZIP;
  test.skip(!source, 'Set TESSERACT_OFFICE_ZIP to the original SafeWorld office ZIP.');
  test.setTimeout(180000);
  const path = resolve(temp, 'office.zip');
  await copyFile(source!, path);
  await countDecodedTextures(page);
  await open(page, path);
  const frame = page.frameLocator('#app');
  await frame.getByRole('button', { name: 'scene.usda', exact: true }).click();
  const canvas = frame.locator(readyModel);
  await expect(canvas).toBeVisible({ timeout: 120000 });
  await expect(frame.getByRole('alert')).toHaveCount(0);
  const initial = await canvas.screenshot();
  await expect(frame.locator('html')).toHaveAttribute('data-decoded-textures', '367');
  await canvas.press('1');
  expect(await canvas.screenshot()).not.toEqual(initial);
});

test('office USDZ loading can be canceled and the file reopened with color', async ({ page }) => {
  const source = process.env.TESSERACT_OFFICE_USDZ;
  test.skip(!source, 'Set TESSERACT_OFFICE_USDZ to the office USDZ.');
  test.setTimeout(180_000);
  const path = resolve(temp, 'office.usdz');
  await copyFile(source!, path);
  await open(page, path);
  const frame = page.frameLocator('#app');
  await frame.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(frame.getByRole('alert')).toHaveText('Model loading canceled.');
  await countDecodedTextures(page);
  const input = { file: { name: 'office.usdz', resourceUri: 'host-resource://office.usdz' } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  expect(result.isError).toBeFalsy();
  await openEmbedded(page, { input, result, boundFilePath: path });
  const canvas = frame.locator(readyModel);
  await expect(canvas).toBeVisible({ timeout: 120_000 });
  await expect(frame.locator('html')).toHaveAttribute('data-decoded-textures', '367');
  const initial = await canvas.screenshot();
  await canvas.press('1');
  expect(await canvas.screenshot()).not.toEqual(initial);
});

test('SafeWorld office crate renders in the native panel', async ({ page }) => {
  const path = resolve('samples/external/safeworld-office/office_preview.usd');
  test.skip(!existsSync(path), 'Local SafeWorld office scene is optional.');
  const frame = await openNativeFixture(page, path);
  await expect(frame.locator(readyModel)).toBeVisible({ timeout: 20000 });
});

test('chat adjusts smooth scroll and selects auto, pivot, or orbit drag behavior', async ({
  page,
}) => {
  test.slow();
  await mockSiteTools(page);
  const frame = await openWritableFixture(
    page,
    'room.usda',
    Buffer.from('#usda 1.0\ndef Cube "Room"\n{\n double size = 2\n}\n'),
  );
  const canvas = await frontView(frame);
  const bounds = (await canvas.boundingBox())!;
  await canvas.evaluate((element) => {
    const gl = (element as HTMLCanvasElement).getContext('webgl2')!;
    const draw = gl.drawElements.bind(gl);
    const record = () => {
      const program = gl.getParameter(gl.CURRENT_PROGRAM);
      const location = gl.getUniformLocation(program, 'modelViewMatrix');
      if (location) {
        const m = new DOMMatrix(
          Array.from(gl.getUniform(program, location) as Float32Array),
        ).inverse();
        element.setAttribute('data-test-eye', JSON.stringify([m.m41, m.m42, m.m43, m.m31]));
      }
    };
    gl.drawElements = (...args) => {
      record();
      draw(...args);
    };
    const arrays = gl.drawArrays.bind(gl);
    gl.drawArrays = (...args) => {
      record();
      arrays(...args);
    };
  });
  const x = bounds.x + bounds.width / 2,
    y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await canvas.press('Home');
  const eye = async () => JSON.parse((await canvas.getAttribute('data-test-eye'))!) as number[];
  const read = () => runSiteTool(frame, 'tesseract_read_view');
  const setNavigation = (
    settings: Omit<Extract<ViewAction, { kind: 'set_model_navigation' }>, 'kind'>,
  ) =>
    runSiteTool(frame, 'tesseract_change_view', {
      action: { kind: 'set_model_navigation', ...settings },
    });
  const scroll = (delta: number, count: number, { repeat = false, reverse = false } = {}) =>
    canvas.evaluate(
      async (element, { delta, count, repeat, reverse }) => {
        const rect = element.getBoundingClientRect();
        const depth = () => JSON.parse(element.getAttribute('data-test-eye')!)[2] as number;
        const wheel = (deltaY: number) =>
          element.dispatchEvent(
            new WheelEvent('wheel', {
              deltaY,
              clientX: rect.x + rect.width / 2,
              clientY: rect.y + rect.height / 2,
              cancelable: true,
              bubbles: true,
            }),
          );
        const positions = [depth()];
        for (let i = 0; i < count; i++) {
          if (i === 0 || repeat) wheel(delta);
          if (i === 1 && reverse) wheel(8);
          await new Promise(requestAnimationFrame);
          positions.push(depth());
        }
        return positions;
      },
      { delta, count, repeat, reverse },
    );

  await expect.poll(read).toMatchObject({
    snapshot: { context: { navigation: { scrollSpeed: 1, rotationMode: 'auto' } } },
  });
  expect(await setNavigation({})).toHaveProperty('error');
  expect(await setNavigation({ scrollSpeed: 0 })).toHaveProperty('error');
  const coarse = await scroll(-100, 12);
  expect(coarse[1]).toBeLessThan(coarse[0]);
  expect(coarse[1]).toBeGreaterThan(coarse.at(-1)!);
  expect(coarse[0] - coarse.at(-1)!).toBeCloseTo(0.104 * Math.sqrt(3), 4);
  const fine = await scroll(-5, 4);
  expect(fine[0] - fine[1]).toBeCloseTo(0.0052 * Math.sqrt(3), 4);
  expect(fine[1]).toBeCloseTo(fine.at(-1)!, 4);
  const reversed = await scroll(-100, 12, { reverse: true });
  expect(reversed[1]).toBeLessThan(reversed[0]);
  expect(reversed.at(-1)! - reversed[1]).toBeCloseTo(0.00832 * Math.sqrt(3), 4);

  await canvas.press('Home');
  expect(await setNavigation({ scrollSpeed: 2 })).toHaveProperty('message');
  const faster = await scroll(-100, 12);
  expect(faster[0] - faster.at(-1)!).toBeCloseTo(2 * (coarse[0] - coarse.at(-1)!), 4);
  expect(await setNavigation({ scrollSpeed: 1 })).toHaveProperty('message');

  const approachWall = async () => {
    await canvas.press('Home');
    expect(
      await runSiteTool(frame, 'tesseract_change_view', {
        action: { kind: 'zoom_model', direction: 'in', factor: 4 },
      }),
    ).toHaveProperty('message');
  };
  const crossWall = async (delta: number) => {
    const positions = await scroll(delta, 92, { repeat: true });
    const steps = positions
      .slice(1)
      .map((position, index) => (position - positions[index]) * Math.sign(delta));
    const wallStep = 0.00024 * 12 * Math.sqrt(3);
    expect(Math.min(...steps)).toBeGreaterThan(wallStep * 0.99);
    expect(Math.min(...steps)).toBeLessThan(wallStep * 1.05);
    return positions.at(-1)!;
  };
  await approachWall();
  expect(await crossWall(-12)).toBeLessThan(0.9);
  const inside = await scroll(-5, 4);
  expect(inside[0] - inside.at(-1)!).toBeCloseTo(0.003 * Math.sqrt(3), 4);
  expect(await crossWall(12)).toBeGreaterThan(1.35);
  await approachWall();
  expect(await crossWall(-12)).toBeLessThan(0.9);
  const drag = async (dx: number, dy: number) => {
    const before = await eye();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 6 });
    await page.mouse.up();
    const after = await eye();
    expect(Math.abs(after[3] - before[3])).toBeGreaterThan(0.05);
    return Math.hypot(...after.slice(0, 3).map((value, index) => value - before[index]));
  };
  expect(await drag(60, 12)).toBeCloseTo(0, 4);

  const beforeModeChange = await eye();
  expect(await setNavigation({ rotationMode: 'orbit' })).toHaveProperty('message');
  expect(await eye()).toEqual(beforeModeChange);
  expect(await read()).toMatchObject({
    snapshot: { context: { navigation: { scrollSpeed: 1, rotationMode: 'orbit' } } },
  });
  expect(await drag(60, 12)).toBeGreaterThan(0.05);

  await canvas.press('1');
  await canvas.press('Home');
  expect(await setNavigation({ rotationMode: 'pivot' })).toHaveProperty('message');
  expect(await read()).toMatchObject({
    snapshot: { context: { navigation: { scrollSpeed: 1, rotationMode: 'pivot' } } },
  });
  expect(await drag(18, 4)).toBeCloseTo(0, 4);

  await canvas.press('1');
  expect(await setNavigation({ rotationMode: 'auto' })).toHaveProperty('message');
  expect(await read()).toMatchObject({
    snapshot: { context: { navigation: { scrollSpeed: 1, rotationMode: 'auto' } } },
  });
  expect(await drag(18, 4)).toBeGreaterThan(0.05);
});

for (const entry of ['configured', 'picker', 'drop'] as const)
  test(`${entry} model XML autosaves valid edits and preserves its source encoding`, async ({
    page,
  }) => {
    await mockSiteTools(page);
    const path = resolve(temp, entry + '-editable-model.xml');
    const xml =
      '<robot name="test"><link name="base"><visual><geometry><box size="1 1 1"/></geometry></visual></link></robot>';
    await writeFile(path, '\uFEFF' + xml + '\r\n');
    const store = new ArtifactStore(
      entry === 'configured'
        ? await FileAccess.create([temp], [path])
        : await FileAccess.create([resolve('test/fixtures/artifacts')]),
    );
    let picks = 0;
    const server = createMcpServer(store, resolve('dist/embedded/index.html'), async () => {
      picks++;
      return path;
    });
    const mcp = new Client({ name: 'xml-save-test', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await mcp.connect(a);
    try {
      const input = entry === 'configured' ? { path, editFile: true } : {};
      const result = await mcp.callTool({
        name: entry === 'configured' ? 'artifact_open' : 'artifact_viewer',
        arguments: input,
      });
      const frame = await openEmbedded(page, { input, result }, mcp);
      if (entry === 'picker') await frame.getByRole('button', { name: 'Open file' }).click();
      if (entry === 'drop') {
        await expect(frame.getByRole('button', { name: 'Open file' })).toBeVisible();
        const transfer = await frame.locator('main').evaluateHandle(
          (_, { xml, name }) => {
            const data = new DataTransfer();
            data.items.add(new File(['\uFEFF' + xml + '\r\n'], name));
            return data;
          },
          { xml, name: basename(path) },
        );
        await frame.locator('main').dispatchEvent('drop', { dataTransfer: transfer });
      }
      await expect(frame.locator(readyModel)).toBeVisible();
      const { artifactId, revision } = (await runSiteTool(
        frame,
        'tesseract_read_view',
      )) as ViewIdentity;
      await runSiteTool(frame, 'tesseract_open_xml_source', { artifactId, revision });
      const editor = frame.getByRole('textbox', { name: 'File text' });
      await expect(editor).toHaveValue(xml + '\n');
      await editor.fill('<robot>');
      await expect(frame.getByRole('alert')).toBeVisible();
      expect(await readFile(path, 'utf8')).toBe('\uFEFF' + xml + '\r\n');
      for (const size of ['1 2 1', '1 3 1']) {
        const next = xml.replace('1 1 1', size);
        await editor.fill(next + '\n');
        await expect.poll(() => readFile(path, 'utf8')).toBe('\uFEFF' + next + '\r\n');
      }
      expect(picks).toBe(entry === 'configured' ? 0 : 1);
      await frame.getByRole('button', { name: 'Preview model' }).click();
      await expect(frame.locator(readyModel)).toBeVisible();
    } finally {
      await mcp.close();
      await server.close();
    }
  });

test('the native picker and a dropped video both play past the decoded file size limit', async ({
  page,
}) => {
  test.slow();
  const path = resolve(temp, 'large-video.mp4');
  const media = await readFile(resolve('test/fixtures/artifacts/video.mp4'));
  const size = 65 * 1024 * 1024;
  const file = await openFile(path, 'w');
  try {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(size - media.length);
    header.write('free', 4);
    await file.writeFile(Buffer.concat([media, header]));
    await file.truncate(size);
  } finally {
    await file.close();
  }
  const store = new ArtifactStore(await FileAccess.create([resolve('test/fixtures/artifacts')]));
  const server = createMcpServer(store, resolve('dist/embedded/index.html'), async () => path);
  const mcp = new Client({ name: 'media-size-test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await mcp.connect(a);
  try {
    const input = {};
    const result = await mcp.callTool({ name: 'artifact_viewer', arguments: input });
    const frame = await openEmbedded(page, { input, result }, mcp);
    await frame.getByRole('button', { name: 'Open file' }).click();
    const video = frame.locator('video');
    await expect(frame.locator('.media-view')).toHaveAttribute('aria-busy', 'false', {
      timeout: 60_000,
    });
    const first = await video.getAttribute('src');
    const duration = await video.evaluate((v) => v.duration);
    expect(duration).toBeGreaterThan(0);
    const transfer = await frame.locator('main').evaluateHandle(
      (_, { media, size }) => {
        const transfer = new DataTransfer();
        const bytes = Uint8Array.from(atob(media), (c) => c.charCodeAt(0));
        const free = new Uint8Array(size - bytes.length);
        new DataView(free.buffer).setUint32(0, free.length);
        free.set([102, 114, 101, 101], 4);
        transfer.items.add(new File([bytes, free], 'large-video.mp4', { type: 'video/mp4' }));
        return transfer;
      },
      { media: media.toString('base64'), size },
    );
    await frame.locator('main').dispatchEvent('drop', { dataTransfer: transfer });
    await expect(video).not.toHaveAttribute('src', first!);
    await expect(frame.locator('.media-view')).toHaveAttribute('aria-busy', 'false');
    await expect(video).toHaveJSProperty('duration', duration);
  } finally {
    await mcp.close();
    await server.close();
  }
});

test('picker and drop show the same timeline and topics for an unindexed MCAP', async ({
  page,
}) => {
  await mockSiteTools(page);
  const path = resolve(temp, 'stream.mcap');
  const parts: Buffer[] = [];
  let size = 0n;
  const writer = new McapWriter({
    useChunks: false,
    useStatistics: false,
    writable: {
      position: () => size,
      async write(bytes) {
        parts.push(Buffer.from(bytes));
        size += BigInt(bytes.length);
      },
    },
  });
  await writer.start({ profile: '', library: 'recorder' });
  const channelId = await writer.registerChannel({
    schemaId: 0,
    topic: '/sensor',
    messageEncoding: 'json',
    metadata: new Map(),
  });
  for (const t of [100n, 200n])
    await writer.addMessage({
      channelId,
      sequence: 0,
      logTime: t,
      publishTime: t,
      data: Buffer.from('{}'),
    });
  await writer.end();
  const bytes = Buffer.concat(parts);
  await writeFile(path, bytes);
  const store = new ArtifactStore(await FileAccess.create([resolve('test/fixtures/artifacts')]));
  const server = createMcpServer(store, resolve('dist/embedded/index.html'), async () => path);
  const mcp = new Client({ name: 'recording-parity', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await mcp.connect(a);
  try {
    const result = await mcp.callTool({ name: 'artifact_viewer', arguments: {} });
    const frame = await openEmbedded(page, { input: {}, result }, mcp);
    await frame.getByRole('button', { name: 'Open file' }).click();
    const view = () => runSiteTool(frame, 'tesseract_read_view');
    const recording = {
      startNs: '100',
      endNs: '200',
      topics: [{ id: channelId, name: '/sensor', schema: '' }],
    };
    await expect.poll(view).toMatchObject({ path, snapshot: { recording } });
    const transfer = await frame.locator('main').evaluateHandle((_, data) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], 'stream.mcap'),
      );
      return transfer;
    }, bytes.toString('base64'));
    await frame.locator('main').dispatchEvent('drop', { dataTransfer: transfer });
    await expect
      .poll(view)
      .toMatchObject({ artifactId: expect.stringMatching(/^local-/), snapshot: { recording } });
  } finally {
    await mcp.close();
    await server.close();
  }
});
