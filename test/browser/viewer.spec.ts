import { zipSync, strToU8, unzipSync } from 'fflate';
import { test, expect, type Page, type FrameLocator, type Locator } from '@playwright/test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { basename, resolve } from 'node:path';
import { existsSync } from 'node:fs';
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
import { RESOURCE_URI } from '../../src/server/mcp.js';
import { viewIdentity, type ViewAction, type ViewIdentity } from '../../src/shared/view.js';
import { writeObjSolid } from '../../src/client/viewers/obj-solid.js';
import { readStlMesh } from '../../src/client/viewers/stl-mesh.js';
import { editModelDescription } from '../../src/client/viewers/machine-model.js';
import { withTfliteDescriptionField } from '../tflite-fixture.js';

let client: Client, transport: StdioClientTransport, temp: string;
test.beforeAll(async () => {
  temp = await mkdtemp(resolve(tmpdir(), 'tesseract-browser-'));
  await copyFile(resolve('samples/bracket.stl'), resolve(temp, 'refresh.stl'));
  await copyFile(resolve('test/fixtures/cameras.mcap'), resolve(temp, 'cameras.mcap'));
  await writeFile(
    resolve(temp, 'bundle.zip'),
    zipSync({ 'nested/readme.txt': strToU8('archive contents') }),
  );
  const models = {
    'bracket.stl': await readFile(resolve('samples/bracket.stl')),
    'bench-vise.glb': await readFile(resolve('samples/bench-vise.glb')),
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
        'scene.usda': await readFile(resolve('samples/simulation/workcell.usda')),
      },
      { level: 0 },
    ),
  );
  const simulationAssets = {
    'models/robot.urdf': Buffer.from(
      (await readFile(resolve('samples/simulation/robot.urdf'), 'utf8')).replace(
        'meshes/tool.obj',
        '../meshes/tool.obj',
      ),
    ),
    'meshes/tool.obj': await readFile(resolve('samples/simulation/meshes/tool.obj')),
    'scenes/workcell.usda': await readFile(resolve('samples/simulation/workcell.usda')),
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
  const glbSource = await readFile(resolve('samples/bracket.glb'));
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
  await huge.truncate(65 * 1024 * 1024);
  await huge.close();
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist/server/index.js'), '--root', resolve('samples'), '--root', temp],
    stderr: 'pipe',
    env: process.env.TESSERACT_FFMPEG
      ? { TESSERACT_FFMPEG: process.env.TESSERACT_FFMPEG }
      : undefined,
  });
  client = new Client({ name: 'tesseract-browser-test', version: '1.0.0' });
  await client.connect(transport);
});
test.afterAll(async () => {
  await client?.close();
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
  ['samples/simulation/workcell.usda', 'workcell.usda'],
  ['test/fixtures/simulation/usd-crate.usdc', 'scene.usdc'],
  ['USDZ', 'workcell.usdz'],
  ['test/fixtures/simulation/sim-arm.urdf', 'arm.urdf'],
  ['samples/simulation/world.sdf', 'world.sdf'],
  ['samples/simulation/scene.xml', 'scene.mjcf'],
  ['samples/simulation/meshes/triangle.dae', 'triangle.dae'],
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
  const controls = (await frame.getByRole('group', { name: '3D view controls' }).boundingBox())!;
  const scene = (await canvas.boundingBox())!;
  expect(scene.x).toBe(viewport.x);
  expect(scene.width).toBe(viewport.width);
  expect(scene.y).toBeGreaterThanOrEqual(controls.y + controls.height);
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
  const paths = [
    { path: resolve('samples/simulation'), entry: 'robot.urdf' },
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
  const review = frame.getByRole('group', { name: 'Review file edit' });
  await review.getByRole('button', { name: 'Save copy', exact: true }).click();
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
  const source = resolve('samples/simulation/robot.urdf');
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
  const preview = (await frame.locator('.media-stage').boundingBox())!;
  const controls = (await frame.getByRole('group', { name: 'Image controls' }).boundingBox())!;
  expect(controls.y).toBeGreaterThanOrEqual(preview.y + preview.height);
  await page.screenshot({ path: 'test-results/image-narrow.png' });
  await frame.getByRole('button', { name: 'Zoom in', exact: true }).click();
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
  await frame.getByRole('button', { name: 'Fit image' }).click();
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
  await expect(frame.getByRole('alert')).toContainText('64 MiB');
  await open(page, 'telemetry.json');
  await expect(frame.locator('pre')).toContainText('base_link');
});
test('a replayed artifact opens with a fresh MCP server', async ({ page }) => {
  const previous = new Client({ name: 'tesseract-previous-session', version: '1.0.0' });
  await previous.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve('dist/server/index.js'), '--root', resolve('samples')],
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
) {
  const resource = await client.readResource({ uri: RESOURCE_URI });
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
      return client.callTool(path ? { ...params, _meta: { 'openai/resource': { path } } } : params);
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

test('fullscreen enters, exits, and resizes on a capable host without losing selection', async ({
  page,
}) => {
  const input = { file: { name: 'bench-vise.glb', resourceUri: 'host-resource://bench-vise.glb' } };
  const result = await client.callTool({ name: 'artifact_open_file', arguments: input });
  const frame = await openEmbedded(page, {
    input,
    result,
    fullscreen: true,
    boundFilePath: resolve('samples/bench-vise.glb'),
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
      boundFilePath: resolve('samples/bench-vise.glb'),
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

test('Open Tesseract previews files outside the workspace through the picker and drop', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 820 });
  const { tools } = await client.listTools();
  expect(tools.find((tool) => tool.name === 'artifact_viewer')?._meta?.['openai/ui']).toEqual({
    entrypoints: [{ type: 'thread' }],
  });
  const input = {};
  const result = await client.callTool({ name: 'artifact_viewer', arguments: input });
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
  const blob = await readFile(resolve('samples/bracket.stl'), 'base64');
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
  await open(page, resolve(temp, 'bundle.zip'));
  const folder = frame.getByRole('button', { name: 'nested', exact: true });
  const nav = frame.getByRole('navigation', { name: 'Folder location' });
  const currentCrumb = nav.locator('[aria-current="location"]');
  const filter = frame.getByRole('searchbox', { name: 'Filter entries' });
  for (const width of [1200, 390]) {
    await page.setViewportSize({ width, height: 820 });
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
  await frame
    .getByRole('group', { name: 'Review file edit' })
    .getByRole('button', { name: 'Save copy', exact: true })
    .click();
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
  const source = await readFile(resolve('samples/bench-vise.glb'));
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

  const controls = frame.getByRole('group', { name: '3D view controls' });
  await controls.getByLabel('View', { exact: true }).selectOption('front');
  const front = (await read()).content[0].data;
  await controls.getByRole('button', { name: 'Zoom in' }).click();
  expect((await read()).content[0].data === front).toBe(false);
  await controls.getByRole('button', { name: 'Zoom out' }).click();
  await controls.getByRole('button', { name: 'Fit model' }).click();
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
});

test('Codex shows model axes in the corner or at the origin and can hide them', async ({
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
  const show = (placement: 'off' | 'corner' | 'origin') =>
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
  'samples/bench-vise.glb',
  'samples/bracket.obj',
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
  const source = await readFile(resolve('samples/simulation/world.sdf'));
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

      const screenshot = await canvas.screenshot({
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
              const accent = channels.every((c) => (theme === 'dark' ? c > 240 : c < 15));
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
      // At 2x, a 2 CSS px stroke covers three or four full device pixels depending on alignment.
      expect(pixels.thickness).toBeGreaterThanOrEqual(3);
      expect(pixels.thickness).toBeLessThanOrEqual(4);
      const point = (action: object) => runSiteTool(frame, 'tesseract_change_view', { action });
      expect(await point({ kind: 'highlight_part', objectId: 'object-1' })).toHaveProperty(
        'message',
      );
      const agentPixels = await readPixels(await canvas.screenshot({ scale: 'device' }));
      expect(agentPixels.thickness).toBe(pixels.thickness);
      expect(await point({ kind: 'clear_highlight' })).toHaveProperty('message');
      await canvas.dblclick({ position: fixed });
      await expect(canvas).toHaveAttribute('data-chat-parts', 'object-1');
      const shared = await canvas.screenshot({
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
  const source = await readFile(resolve('samples/bench-vise.glb'));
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
    await canvas.tap({ position });
    await expect(page.locator('html')).not.toHaveAttribute('data-chat-context', /"viewId"/);
    await canvas.tap({ position });
    const identity = await readPanelReference(page, frame);
    expect(JSON.parse((await page.locator('html').getAttribute('data-attachments'))!)).toEqual([
      { type: 'text', 'openai/group': { title: 'bench-vise.glb' }, 'openai/title': 'Fixed jaw' },
    ]);
    expect((await getView(identity))?.snapshot).toMatchObject({
      selected: { parts: [{ objectName: 'Fixed jaw' }] },
    });
    await canvas.tap({ position });
    await canvas.tap({ position });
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
      blob: await readFile(resolve('samples', name), 'base64'),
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
      await expect(frame.getByRole('button', { name: 'Wrap text' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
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
  const source = await readFile(resolve('samples/scientific/telemetry.bag'));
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
        blob: await readFile(resolve('samples', name), 'base64'),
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
  // Remuxed from samples/video.mp4 using avconvert's PresetPassthrough.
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
  const session = await page.context().newCDPSession(page);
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
  const glb = await readFile(resolve('samples/bracket.glb'));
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
      : resolve('samples/scientific', path);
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

async function autosaveAgentFileEdit(
  frame: FrameLocator,
  action: object,
  tool = 'tesseract_stage_file_edit',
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
  const status = frame.getByRole('group', { name: 'Autosave file edit' }).getByRole('status');
  await expect(status).toHaveText('Saved', { timeout: 20_000 });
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
    kind: 'rename_archive_entry',
    path: 'readme.txt',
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
  const source = await readFile(resolve('samples/robot.mcap'));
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
    editing: { fastActions: [], fileActions: [], replace: true },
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
    const path = urdf ? resolve('samples/simulation', name) : resolve(temp, name);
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
    await expect(frame.getByRole('status').filter({ hasText: /^Saved$/ })).toBeVisible();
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
  await autosaveAgentFileEdit(frame, {
    kind: 'set_simulation_joint_limits',
    joint: 'Elbow joint',
    lower: -0.5,
    upper: 0.75,
  });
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
    await runSiteTool(frame, 'tesseract_stage_file_edit', {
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
  await expect(frame.getByRole('status').filter({ hasText: /^Saved$/ })).toBeVisible();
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
  await expect(frame.getByRole('status').filter({ hasText: /^Changes pending/ })).toBeVisible();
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
  const status = frame.locator('.text-view-editable').getByRole('status');
  await expect(editor).toHaveValue('Original');
  const bounds = await editor.boundingBox();
  await host.evaluate((element) => {
    element.dataset.writeDelay = '500';
  });
  await editor.fill('First');
  expect(await editor.boundingBox()).toEqual(bounds);
  await expect(host).toHaveAttribute('data-saving-file', 'true');
  expect(await editor.boundingBox()).toEqual(bounds);
  await editor.fill('Second');
  await editor.press('ArrowLeft');
  await expect(host).toHaveAttribute('data-saved-file', Buffer.from('First').toString('base64'));
  await expect(host).toHaveAttribute('data-saved-file', Buffer.from('Second').toString('base64'));
  await expect(status).toHaveText('Saved');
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
  await frame.getByRole('searchbox', { name: 'Find in text' }).fill('[term]');
  await frame.getByRole('button', { name: 'Next match' }).click();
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
  await frame.getByRole('button', { name: 'Fit map' }).click();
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
      fileActions: ['rename_map_feature', 'replace_text', 'replace_text_match'],
      fastActions: ['rename'],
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
  const review = frame.getByRole('group', { name: 'Review file edit' });
  await expect(mapFeature.locator('option').filter({ hasText: 'Agent route' })).toHaveCount(1);
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-file', /\S/);
  expect(
    await runSiteTool(frame, 'tesseract_stage_fast_edit', {
      artifactId,
      revision,
      action: { kind: 'rename', target: featureId, name: 'Stale route' },
    }),
  ).toMatchObject({ error: expect.stringMatching(/changed/) });
  await review.getByRole('button', { name: 'Discard' }).click();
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
  await review.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(frame.getByRole('alert')).toContainText('The file changed');
  await expect(review).toBeVisible();
  await expect(mapFeature.locator('option').filter({ hasText: 'Replacement route' })).toHaveCount(
    1,
  );
  await page.locator('html').evaluate((element) => {
    delete element.dataset.forceConflict;
  });
  await review.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute(
    'data-saved-file',
    replacement.toString('base64'),
  );
  await expect(review).toHaveCount(0);
  await expect(mapFeature.locator('option').filter({ hasText: 'Replacement route' })).toHaveCount(
    1,
  );
  await mapFeature.selectOption({ label: 'Replacement route' });
  await autosaveAgentFileEdit(frame, {
    kind: 'rename_map_feature',
    featureId: await mapFeature.inputValue(),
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
    await runSiteTool(frame, 'tesseract_stage_file_edit', {
      artifactId,
      revision,
      action: { kind: 'replace_text', text: 'edited archive entry' },
    }),
  ).toMatchObject({ status: 'staged' });
  await expect(frame.getByText('edited archive entry', { exact: true })).toBeVisible();
  const review = frame.getByRole('group', { name: 'Review file edit' });
  await expect(review.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
  await review.getByRole('button', { name: 'Discard' }).click();
  await expect(frame.getByText('archive contents', { exact: true })).toBeVisible();
  expect(await runSiteTool(frame, 'tesseract_read_view')).toMatchObject({ artifactId, revision });
});

test('a replacement keeps the model camera and selected part through preview and save', async ({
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
  const status = frame.getByRole('group', { name: 'Autosave file edit' }).getByRole('status');
  await expect(status).toHaveText('Saving…');
  await expect(canvas).toHaveAttribute('data-selected-part', objectId!);
  const edited = await read();
  expect(edited.content[0].data).not.toBe(before.content[0].data);
  await expect(host).toHaveAttribute('data-saved-file', replacement.toString('base64'));
  await expect(status).toHaveText('Saved');
  await expect(canvas).toHaveAttribute('data-selected-part', objectId!);
  await expect
    .poll(async () => (await read()).content[0]?.data === edited.content[0].data)
    .toBe(true);

  const saved = (await read()).structuredContent;
  expect(saved.editing.draft).toBeUndefined();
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
  await expect(status).toHaveText('Saved');
  await expect(canvas).toHaveAttribute('data-selected-part', objectId!);
  await expect
    .poll(async () => (await read()).content[0]?.data === before.content[0].data)
    .toBe(true);
});

test('an agent recolors the selected GLB part and the saved material reloads', async ({ page }) => {
  await mockSiteTools(page);
  const original = await readFile(resolve('samples/bracket.glb'));
  const frame = await openWritableFixture(page, 'bracket.glb', original);
  const { canvas } = await pickVisiblePart(frame);
  const objectId = await canvas.getAttribute('data-selected-part');
  await expect(frame.getByRole('button', { name: 'Edit color' })).toHaveCount(0);
  const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
  };
  expect(
    await runSiteTool(frame, 'tesseract_edit_model', {
      artifactId,
      revision,
      action: { kind: 'set_color', objectId, color: '#ff0000' },
    }),
  ).toMatchObject({ message: /^Saved / });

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
  const original = await readFile(resolve('samples/bench-vise.glb'));
  const frame = await openWritableFixture(page, 'bench-vise.glb', original);
  const { canvas } = await pickVisiblePart(frame);
  const objectId = (await canvas.getAttribute('data-selected-part'))!;
  const view = await runSiteTool(frame, 'tesseract_read_view');
  expect(view).toMatchObject({ editing: { fastActions: ['transform', 'rename'] } });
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
  const binary = await readFile(resolve('samples/bracket.glb'));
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
    await runSiteTool(frame, 'tesseract_edit_model', {
      artifactId,
      revision,
      action: { kind: 'set_color', objectId, color: '#ff0000' },
    }),
  ).toMatchObject({ message: /^Saved / });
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
  const status = frame.getByRole('group', { name: 'Autosave file edit' }).getByRole('status');
  await host.evaluate((element) => {
    element.dataset.writeDelay = '800';
  });
  const save = runSiteTool(frame, 'tesseract_edit_model', {
    artifactId,
    revision,
    action: { kind: 'set_face_color', objectId, faceIndex: Number(face), color: '#ff0000' },
  });
  await expect(status).toHaveText('Saving…');
  expect(await canvas.boundingBox()).toEqual(bounds);
  expect(await save).toMatchObject({ message: `Saved face ${Number(face) + 1} color.` });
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
  await expect(status).toHaveText('Saved');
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
    await runSiteTool(frame, 'tesseract_stage_file_edit', {
      artifactId,
      revision,
      action: { kind: 'set_svg_background', color: '#224466' },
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
  const original = await readFile(resolve('samples/bracket.stl'));
  const frame = await openWritableFixture(page, 'bracket.stl', original);
  await expect(frame.locator(readyModel)).toBeVisible();
  await expect(frame.getByRole('button', { name: 'Edit model' })).toHaveCount(0);
  await autosaveAgentFileEdit(frame, { kind: 'rotate_geometry', axis: 'y' });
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
  await autosaveAgentFileEdit(frame, { kind: 'darken_image' });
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
  const source = await readFile(resolve('samples/bench-vise.glb'));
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
  const draft = frame.getByRole('group', { name: 'Review file edit' });
  const host = page.locator('html');

  const stageJawCopy = async () => {
    const { artifactId, revision, snapshot } = await readPanel();
    const jaw = snapshot.context.objects.find(({ name }) => name === 'Fixed jaw');
    expect(jaw).toMatchObject({ node: 1, primitive: 0 });
    expect(
      await runPreviewTool(frame, 'tesseract_stage_gltf_edit', {
        artifactId,
        revision,
        edits: [
          { kind: 'duplicate', node: jaw!.node, as: 'jawCopy', name: 'Blue jaw' },
          { kind: 'translate', node: 'jawCopy', offset: [0.02, 0, 0] },
          { kind: 'set_color', node: 'jawCopy', color: '#0066ff' },
        ],
      }),
    ).toMatchObject({ status: 'staged', name: 'bench-vise.glb' });
    await expect(draft.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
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
  await expect(frame.getByRole('alert')).toContainText('Finish or discard the open edit');
  await expect(draft).toBeVisible();
  await draft.getByRole('button', { name: 'Discard' }).click();
  await expect(draft).toHaveCount(0);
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
  await expect(draft).toHaveCount(0);
  await expect(frame.locator(readyModel)).toBeVisible();
  await expect
    .poll(async () => (await readPanel()).snapshot.context.objects)
    .toContainEqual(expect.objectContaining({ name: 'Blue jaw', node: 4, color: '#0066ff' }));
});

test('an indexed model without a write grant keeps its draft exportable', async ({ page }) => {
  await mockSiteTools(page);
  const path = resolve('samples/bracket.stl');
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
    await runSiteTool(frame, 'tesseract_stage_file_edit', {
      artifactId: view.artifactId,
      revision: view.revision,
      action: { kind: 'rotate_geometry', axis: 'y' },
    }),
  ).toMatchObject({ status: 'staged' });
  const review = frame.getByRole('group', { name: 'Review file edit' });
  await expect(review.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
  await review.getByRole('button', { name: 'Save copy' }).click();
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-download', /\S/);
  const contents = JSON.parse((await host.getAttribute('data-download'))!);
  expect(contents[0].resource.blob).not.toBe(source.toString('base64'));
  await expect(host).not.toHaveAttribute('data-saved-file', /\S/);
});

test('an indexed model confirms its write grant when a direct edit is requested', async ({
  page,
}) => {
  await mockSiteTools(page);
  const path = resolve('samples/bracket.stl');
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
    await runSiteTool(frame, 'tesseract_edit_model', {
      artifactId,
      revision,
      action: { kind: 'rotate_model', axis: 'y' },
    }),
  ).toMatchObject({ message: /Saved 90° rotation/ });
  await expect(host).toHaveAttribute('data-file-reads', '1');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
});

test('a model autosave revision conflict keeps Save copy available', async ({ page }) => {
  await mockSiteTools(page);
  const original = await readFile(resolve('samples/bracket.stl'));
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
    await runSiteTool(frame, 'tesseract_stage_file_edit', {
      artifactId,
      revision,
      action: { kind: 'rotate_geometry', axis: 'y' },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true });
  const controls = frame.getByRole('group', { name: 'Autosave file edit' });
  await expect(controls.getByRole('alert')).toContainText('The file changed');
  await expect(controls.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  await controls.getByRole('button', { name: 'Save copy' }).click();
  await expect(host).toHaveAttribute('data-download', /\S/);
  await expect(controls.getByRole('alert')).toContainText('The file changed');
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
          name.endsWith('.usda') ? resolve('samples/simulation', name) : resolve(temp, name),
        );
    const frame = await openWritableFixture(page, name, original);
    const canvas = frame.locator(readyModel);
    await expect(canvas).toBeVisible();
    type Panel = {
      artifactId: string;
      revision: string;
      editing: { fileActions: string[] };
      snapshot: { context: { objects: { name: string; usdPrimPath: string }[] } };
    };
    const read = async () => (await runSiteTool(frame, 'tesseract_read_view')) as Panel;
    await expect
      .poll(async () => (await read()).snapshot.context?.objects)
      .toContainEqual(expect.objectContaining({ name: part, usdPrimPath: primPath }));
    const { artifactId, revision, editing } = await read();
    expect(editing.fileActions).toContain('edit_usd_prim');
    const result = await runPreviewTool(frame, 'tesseract_stage_file_edit', {
      artifactId,
      revision,
      action: { kind: 'edit_usd_prim', primPath, translation: [1, 0, 0], visible: false },
    });
    expect(result).toMatchObject({ status: 'staged' });
    const review = frame.getByRole('group', { name: 'Review file edit' });
    await expect(review.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
    await expect(canvas).toBeVisible();
    await expect
      .poll(async () => (await read()).snapshot.context?.objects)
      .not.toContainEqual(expect.objectContaining({ usdPrimPath: primPath }));
    const host = page.locator('html');
    expect(await host.getAttribute('data-saved-file')).toBeNull();
    await review.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(host).toHaveAttribute('data-saved-file', /\S/);
    const bytes = Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64');
    const files = name.endsWith('.usdz') ? unzipSync(bytes) : undefined;
    const edited = files ? Buffer.from(Object.values(files)[0]).toString() : bytes.toString();
    expect(edited).toContain('token visibility = "invisible"');
    expect(edited).toContain('matrix4d xformOp:transform:tesseract');
    if (crate) expect(files?.['scene.usdc']).toEqual(unzipSync(original)['scene.usdc']);
    await expect(review).toHaveCount(0);
    await expect(canvas).toBeVisible();
  });
}

test('model autosave keeps the original file when the edited preview fails', async ({ page }) => {
  await mockSiteTools(page);
  const original = await readFile(resolve('samples/bracket.stl'));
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
  const controls = frame.getByRole('group', { name: 'Autosave file edit' });
  await expect(controls.getByRole('status')).toHaveText('Edited preview failed');
  await expect(frame.locator(`${readyModel}:visible`)).toBeVisible();
  expect(await viewport.boundingBox()).toEqual(bounds);
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-file', /\S/);
  await controls.getByRole('button', { name: 'Close preview' }).click();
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
  const status = frame.getByRole('group', { name: 'Autosave file edit' }).getByRole('status');
  await expect(status).toHaveText('Edited preview failed');
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-file', /\S/);
  await frame.getByRole('button', { name: 'Close preview' }).click();
  await expect.poll(duration).toBeGreaterThan(0);
});

for (const { name, source, action, verifySaved, tool = 'tesseract_stage_file_edit' } of [
  {
    name: 'bracket.stl',
    source: 'samples/bracket.stl',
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
    action: { kind: 'rename_step_product', name: 'Autosaved cube' },
    verifySaved: (edited: Buffer) =>
      expect(edited.toString()).toContain("PRODUCT('Cube 10x10','Autosaved cube'"),
  },
  {
    name: 'bracket.obj',
    source: 'samples/bracket.obj',
    action: { kind: 'transform_obj', translation: [2, 3, 4] },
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
    const status = frame.getByRole('group', { name: 'Autosave file edit' }).getByRole('status');
    await expect(status).toHaveText('Saving…');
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
    await expect(status).toHaveText('Saved');
    expect(await canvas.boundingBox()).toEqual(bounds);
  });
}

test('Codex drills an STL from the existing face selection and saves the draft', async ({
  page,
}) => {
  await mockSiteTools(page);
  const original = await readFile(
    resolve('node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.stl'),
  );
  const frame = await openWritableFixture(page, 'cube.stl', original);
  const read = async () =>
    (await runSiteTool(frame, 'tesseract_read_view')) as {
      artifactId: string;
      revision: string;
      snapshot: { selected?: { parts?: { localCoordinates?: [number, number, number] }[] } };
    };
  const drill = async () => {
    const { artifactId, revision } = await read();
    return runPreviewTool(frame, 'tesseract_stage_stl_drill', {
      artifactId,
      revision,
      diameter: 4,
      depth: 12,
    });
  };
  const pick = async (canvas: Locator, x: number) => {
    const bounds = (await canvas.boundingBox())!;
    await canvas.click({
      position: { x: bounds.width * x, y: bounds.height / 2 },
      modifiers: ['Alt'],
    });
  };
  const draft = frame.getByRole('group', { name: 'Review file edit' });
  const host = page.locator('html');
  const canvas = await frontView(frame);
  await expect(frame.getByRole('button', { name: /drill/i })).toHaveCount(0);
  expect(await drill()).toMatchObject({ error: expect.stringMatching(/click/i) });
  await pick(canvas, 0.46);
  await expect(canvas).toHaveAttribute('data-selected-part', /^object-\d+\/(planar|triangle)\//);
  const face = (await canvas.getAttribute('data-selected-part'))!;
  const point = async () => (await read()).snapshot.selected?.parts?.[0]?.localCoordinates;
  const firstPoint = await point();
  expect(firstPoint).toHaveLength(3);
  await pick(canvas, 0.48);
  await expect(canvas).toHaveAttribute('data-selected-part', face);
  const nextPoint = await point();
  expect(nextPoint).toHaveLength(3);
  expect(nextPoint).not.toEqual(firstPoint);
  expect(await drill()).toMatchObject({ status: 'staged', name: 'cube.stl' });

  await expect(draft.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  await expect(host).not.toHaveAttribute('data-saved-file', /\S/);
  const preview = await frontView(frame);
  await pick(preview, 0.48);
  await expect(preview).not.toHaveAttribute('data-selected-part', /.+/);
  await pick(preview, 0.58);
  await expect(preview).toHaveAttribute('data-selected-part', /^object-/);

  const { artifactId, revision } = await read();
  await runSiteTool(frame, 'tesseract_finish_file_edit', { artifactId, revision });
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const saved = Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64');
  expect(saved.readUInt32LE(80)).toBeGreaterThan(original.readUInt32LE(80));
  expect(saved.length).toBe(84 + saved.readUInt32LE(80) * 50);
  await expect(draft).toHaveCount(0);
  const savedPreview = await frontView(frame);
  await pick(savedPreview, 0.48);
  await expect(savedPreview).not.toHaveAttribute('data-selected-part', /.+/);
});

test('Codex chains an STL plane trim and primitive addition without viewport actions', async ({
  page,
}) => {
  await mockSiteTools(page);
  const original = await readFile(
    resolve('node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.stl'),
  );
  const frame = await openWritableFixture(page, 'cube.stl', original);
  type Point = [number, number, number];
  const read = async () =>
    (await runSiteTool(frame, 'tesseract_read_view')) as {
      artifactId: string;
      revision: string;
      snapshot: { context: { stlBounds?: { min: Point; max: Point } } };
    };
  const bounds = async () => (await read()).snapshot.context.stlBounds;
  const identity = async () => {
    const { artifactId, revision } = await read();
    return { artifactId, revision };
  };
  const stage = async (action: object) =>
    runPreviewTool(frame, 'tesseract_stage_stl_edit', { ...(await identity()), action });
  const draft = frame.getByRole('group', { name: 'Review file edit' });
  const save = draft.getByRole('button', { name: 'Save', exact: true });
  const host = page.locator('html');

  await expect(frame.locator(readyModel)).toBeVisible();
  await expect.poll(bounds).toBeDefined();
  const { min, max } = (await bounds())!;
  const mid = min.map((value, i) => (value + max[i]) / 2) as Point;
  const keep = 'positive';
  expect(
    await stage({ kind: 'trim', plane: { kind: 'selected_face', offset: -2 }, keep }),
  ).toMatchObject({ error: expect.stringMatching(/click/i) });
  expect(
    await stage({
      kind: 'trim',
      plane: { kind: 'coordinates', point: mid, normal: [0, 0, 1] },
      keep,
    }),
  ).toMatchObject({ status: 'staged' });
  await expect(save).toBeEnabled();
  await expect.poll(bounds).toMatchObject({ min: [min[0], min[1], mid[2]], max });
  const revision = await identity();

  expect(
    await stage({
      kind: 'primitive',
      operation: 'add',
      center: [max[0], mid[1], mid[2] + 2.5],
      shape: { kind: 'box', size: [4, 4, 4] },
    }),
  ).toMatchObject({ status: 'staged' });
  await expect(save).toBeEnabled();
  const editedBounds = { min: [min[0], min[1], mid[2]], max: [max[0] + 2, max[1], max[2]] };
  await expect.poll(bounds).toMatchObject(editedBounds);
  expect(await identity()).not.toEqual(revision);
  await expect(host).not.toHaveAttribute('data-saved-file', /\S/);

  await runSiteTool(frame, 'tesseract_finish_file_edit', await identity());
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  await expect(draft).toHaveCount(0);
  await expect.poll(bounds).toMatchObject(editedBounds);
});

test('Codex inspects and repairs an open STL, then exports both split halves', async ({ page }) => {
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
    await runPreviewTool(frame, 'tesseract_stage_stl_edit', {
      ...(await identity()),
      action: { kind: 'repair', maxHolePerimeter: 40 },
    }),
  ).toMatchObject({
    status: 'staged',
    report: { before: { boundaryEdges: 3 }, after: { boundaryEdges: 0, triangles: 12 } },
  });
  const draft = frame.getByRole('group', { name: 'Review file edit' });
  await expect(draft.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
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
  await expect(draft).toBeVisible();
});

test('Codex uses another workspace STL as a Boolean operand', async ({ page }) => {
  await mockSiteTools(page);
  const cube = await readFile(
    resolve('node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.stl'),
  );
  const operand = resolve(temp, 'operand-cube.stl');
  await writeFile(operand, cube);
  const frame = await openWritableFixture(page, 'cube.stl', cube);
  await expect(frame.locator(readyModel)).toBeVisible();
  const read = async () =>
    (await runSiteTool(frame, 'tesseract_read_view')) as {
      artifactId: string;
      revision: string;
      snapshot: { context: { stlBounds: { min: number[]; max: number[] } } };
    };
  const { artifactId, revision, snapshot } = await read();
  const { max } = snapshot.context.stlBounds;
  expect(
    await runPreviewTool(frame, 'tesseract_stage_stl_edit', {
      artifactId,
      revision,
      action: { kind: 'boolean', operation: 'add', path: operand, offset: [5, 0, 0] },
    }),
  ).toMatchObject({ status: 'staged' });
  const draft = frame.getByRole('group', { name: 'Review file edit' });
  await expect(draft.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  await expect
    .poll(async () => (await read()).snapshot.context.stlBounds.max)
    .toEqual([max[0] + 5, max[1], max[2]]);
  const next = await read();
  await runSiteTool(frame, 'tesseract_finish_file_edit', {
    artifactId: next.artifactId,
    revision: next.revision,
  });
  await expect(page.locator('html')).toHaveAttribute('data-saved-file', /\S/);
  await expect(draft).toHaveCount(0);
});

test('Codex hollows an STL and reports a drain on the rendered draft', async ({ page }) => {
  await mockSiteTools(page);
  const cube = await readFile(
    resolve('node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.stl'),
  );
  const frame = await openWritableFixture(page, 'cube.stl', cube);
  await expect(frame.locator(readyModel)).toBeVisible();
  const { artifactId, revision, snapshot } = (await runSiteTool(frame, 'tesseract_read_view')) as {
    artifactId: string;
    revision: string;
    snapshot: { context: { stlBounds: { min: number[]; max: number[] } } };
  };
  const { min, max } = snapshot.context.stlBounds;
  const entry = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, max[2]];
  expect(
    await runPreviewTool(frame, 'tesseract_stage_stl_edit', {
      artifactId,
      revision,
      action: {
        kind: 'hollow',
        wallThickness: 2,
        drains: [{ entry, direction: [0, 0, -1], diameter: 2, depth: 4 }],
      },
    }),
  ).toMatchObject({
    status: 'staged',
    report: { drains: 1, resolution: 1, cavityVolume: expect.any(Number) },
  });
  await expect(
    frame.getByRole('group', { name: 'Review file edit' }).getByRole('button', {
      name: 'Save',
      exact: true,
    }),
  ).toBeEnabled();
  await expect(frame.locator(readyModel).filter({ visible: true })).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-file', /\S/);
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
    await runPreviewTool(frame, 'tesseract_stage_file_edit', {
      artifactId: first.artifactId,
      revision: first.revision,
      action: { kind: 'recolor_step_part', objectId: id, color: '#ff0000' },
    }),
  ).toMatchObject({ status: 'staged' });
  const save = frame
    .getByRole('group', { name: 'Review file edit' })
    .getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeEnabled();
  const draft = await read();
  expect(
    await runPreviewTool(frame, 'tesseract_stage_file_edit', {
      artifactId: draft.artifactId,
      revision: draft.revision,
      action: { kind: 'rename_step_product', name: 'Calibration block' },
    }),
  ).toMatchObject({ status: 'staged' });
  await expect(save).toBeEnabled();
  await expect
    .poll(async () => (await read()).snapshot.context.objects)
    .toContainEqual(expect.objectContaining({ name: 'Calibration block' }));
  await save.click();
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const text = Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64').toString();
  expect(text).toContain('Calibration block');
  expect(text).toMatch(/COLOUR_RGB\('',1\.0+,0\.0+,0\.0+\)/);
  await expect(frame.locator(readyModel)).toBeVisible();
});

test('Codex drills an OBJ, reviews the draft, and saves native OBJ geometry', async ({ page }) => {
  await mockSiteTools(page);
  const cube = await readFile(
    resolve('node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.stl'),
  );
  const source = Buffer.from(writeObjSolid(Uint8Array.from(cube).buffer, 'Cube'));
  const frame = await openWritableFixture(page, 'cube.obj', source, true);
  await expect(frame.locator(readyModel)).toBeVisible();
  const read = async () =>
    (await runSiteTool(frame, 'tesseract_read_view')) as {
      artifactId: string;
      revision: string;
      editing: { objGeometry: boolean; fileActions: string[] };
      snapshot: { context: { objBounds: { min: number[]; max: number[] } } };
    };
  const first = await read();
  expect(first.editing.objGeometry).toBe(true);
  expect(first.editing.fileActions).toContain('transform_obj');
  const { min, max } = first.snapshot.context.objBounds;
  const key = ({ artifactId, revision }: Awaited<ReturnType<typeof read>>) => ({
    artifactId,
    revision,
  });
  expect(
    await runPreviewTool(frame, 'tesseract_stage_stl_drill', {
      ...key(first),
      diameter: 2,
      depth: 11,
      placement: {
        entry: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, max[2]],
        direction: [0, 0, -1],
      },
    }),
  ).toMatchObject({ status: 'staged', name: 'cube.obj' });
  const save = frame
    .getByRole('group', { name: 'Review file edit' })
    .getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeEnabled();
  const draft = key(await read());
  expect(await runSiteTool(frame, 'tesseract_inspect_stl', draft)).toMatchObject({
    boundaryEdges: 0,
    triangles: expect.any(Number),
  });
  expect(
    await runSiteTool(frame, 'tesseract_export_stl_split', {
      ...draft,
      plane: { kind: 'coordinates', point: [0, 0, (min[2] + max[2]) / 2], normal: [0, 0, 1] },
    }),
  ).toMatchObject({ status: 'exported', name: 'cube-split.zip' });
  const host = page.locator('html');
  const downloads = JSON.parse((await host.getAttribute('data-download'))!);
  const archive = unzipSync(Buffer.from(downloads[0].resource.blob, 'base64'));
  expect(Object.keys(archive).sort()).toEqual(['cube-negative.obj', 'cube-positive.obj']);
  await expect(host).not.toHaveAttribute('data-saved-file', /\S/);
  await save.click();
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const saved = Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64').toString();
  expect(saved).toMatch(/^o Cube\nv /);
  expect(saved.match(/^f /gm)!.length).toBeGreaterThan(source.toString().match(/^f /gm)!.length);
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

test('Codex lists USDZ materials and autosaves an axis scale and material assignment', async ({
  page,
}) => {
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
    await runSiteTool(frame, 'tesseract_stage_file_edit', {
      artifactId,
      revision,
      action: {
        kind: 'edit_usd_prim',
        primPath: '/Part',
        scale: [2, 1, 0.5],
        materialPath: '/Finish',
      },
    }),
  ).toMatchObject({ status: 'staged', autoSave: true, name: 'part.usdz' });
  await expect(frame.getByRole('button', { name: /^(Save|Discard)$/ })).toHaveCount(0);
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const output = unzipSync(Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64'));
  expect([...output['assets/data.bin']]).toEqual([...asset]);
  const text = Buffer.from(output['scene.usda']).toString();
  expect(text).toContain('rel material:binding = </Finish>');
  expect(text).toContain('((2, 0, 0, 0), (0, 1, 0, 0), (0, 0, 0.5, 0)');
  await expect(frame.locator(readyModel)).toBeVisible();
});

test('Codex trims one USDZ mesh in local coordinates and saves the package', async ({ page }) => {
  await mockSiteTools(page);
  const stl = await readFile(
    resolve('node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.stl'),
  );
  const { positions, indices } = readStlMesh(Uint8Array.from(stl).buffer);
  const points = [];
  for (let i = 0; i < positions.length; i += 3)
    points.push(`(${positions.subarray(i, i + 3).join(', ')})`);
  const root = strToU8(`#usda 1.0
def Mesh "Solid"
{
    point3f[] points = [${points.join(', ')}]
    int[] faceVertexCounts = [${Array(indices.length / 3)
      .fill(3)
      .join(', ')}]
    int[] faceVertexIndices = [${indices.join(', ')}]
    uniform token subdivisionScheme = "none"
    color3f[] primvars:displayColor = [(0, 0, 1)] (
        interpolation = "constant"
    )
    double3 xformOp:translate = (4, 0, 0)
    uniform token[] xformOpOrder = ["xformOp:translate"]
}
def Cube "Other"
{
    double size = 2
}
`);
  const asset = Uint8Array.of(13, 42, 255);
  const source = Buffer.from(
    zipSync({ 'scene.usda': root, 'assets/data.bin': asset }, { level: 0 }),
  );
  const frame = await openWritableFixture(page, 'solids.usdz', source);
  await expect(frame.locator(readyModel)).toBeVisible();
  const key = async () => {
    const { artifactId, revision } = (await runSiteTool(frame, 'tesseract_read_view')) as {
      artifactId: string;
      revision: string;
    };
    return { artifactId, revision };
  };
  const primPath = '/Solid';
  const inspect = async () =>
    runSiteTool(frame, 'tesseract_inspect_usd_mesh', { ...(await key()), primPath });
  const report = (await inspect()) as {
    bounds: { min: number[]; max: number[] };
    topology: { boundaryEdges: number };
  };
  expect(report.topology.boundaryEdges).toBe(0);
  const z = (report.bounds.min[2] + report.bounds.max[2]) / 2;
  expect(
    await runPreviewTool(frame, 'tesseract_stage_file_edit', {
      ...(await key()),
      action: {
        kind: 'edit_usd_mesh',
        primPath,
        edit: { kind: 'trim', point: [0, 0, z], normal: [0, 0, 1] },
      },
    }),
  ).toMatchObject({ status: 'staged', name: 'solids.usdz' });
  const save = frame
    .getByRole('group', { name: 'Review file edit' })
    .getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeEnabled();
  expect(await inspect()).toMatchObject({
    bounds: { min: [report.bounds.min[0], report.bounds.min[1], z], max: report.bounds.max },
    topology: { boundaryEdges: 0 },
  });
  await save.click();
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const output = unzipSync(Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64'));
  expect([...output['assets/data.bin']]).toEqual([...asset]);
  const text = Buffer.from(output['scene.usda']).toString();
  expect(text).toContain('double3 xformOp:translate = (4, 0, 0)');
  expect(text).toContain('def Cube "Other"');
  await expect(frame.locator(readyModel)).toBeVisible();
});

test('Codex can add, duplicate, modify, and remove USDZ parts in one draft', async ({ page }) => {
  await mockSiteTools(page);
  const source = await readFile(resolve(temp, 'workcell.usdz'));
  const frame = await openWritableFixture(page, 'workcell.usdz', source);
  await expect(frame.locator(readyModel)).toBeVisible();
  const read = async () =>
    (await runSiteTool(frame, 'tesseract_read_view')) as {
      artifactId: string;
      revision: string;
      snapshot: { context: { objects: { usdPrimPath: string }[] } };
    };
  const save = frame
    .getByRole('group', { name: 'Review file edit' })
    .getByRole('button', { name: 'Save', exact: true });
  const apply = async (action: object) => {
    const { artifactId, revision } = await read();
    expect(
      await runPreviewTool(frame, 'tesseract_stage_file_edit', { artifactId, revision, action }),
    ).toMatchObject({ status: 'staged' });
    await expect(save).toBeEnabled();
  };

  await apply({
    kind: 'add_usd_part',
    primPath: '/Workcell/Tool',
    shape: { type: 'Cylinder', dimensions: { radius: 0.25, height: 1 } },
  });
  await apply({
    kind: 'duplicate_usd_part',
    primPath: '/Workcell/Left_station',
    name: 'BackupStation',
    translation: [0, -2, 0],
  });
  await apply({ kind: 'edit_usd_prim', primPath: '/Workcell/Tool', dimensions: { height: 2 } });
  await apply({ kind: 'remove_usd_part', primPath: '/Workcell/Left_station' });

  const activePaths = async () =>
    (await read()).snapshot.context.objects.map(({ usdPrimPath }) => usdPrimPath);
  await expect
    .poll(activePaths)
    .toEqual(expect.arrayContaining(['/Workcell/Tool', '/Workcell/BackupStation/Left_station']));
  expect(await activePaths()).not.toContain('/Workcell/Left_station');
  const host = page.locator('html');
  expect(await host.getAttribute('data-saved-file')).toBeNull();
  await save.click();
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const output = unzipSync(Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64'));
  const text = Buffer.from(Object.values(output)[0]).toString();
  expect(text).toContain('double height = 2');
  expect(text).toContain('active = false');
  await expect(frame.locator(readyModel)).toBeVisible();
  await expect.poll(activePaths).toContain('/Workcell/BackupStation/Left_station');
});

test('Codex adds a chair from another USDZ and duplicates it in the scene draft', async ({
  page,
}) => {
  await mockSiteTools(page);
  const sourcePath = resolve(temp, 'chair.usdz');
  const chair = strToU8(`#usda 1.0
(
    defaultPrim = "Chair"
)
def Xform "Chair"
{
    def Cube "Seat"
    {
        double size = 1
        double3 xformOp:scale = (1, 0.15, 1)
        uniform token[] xformOpOrder = ["xformOp:scale"]
    }
    def Cube "Back"
    {
        double size = 1
        double3 xformOp:translate = (0, 0.5, -0.45)
        double3 xformOp:scale = (1, 1, 0.1)
        uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]
    }
}
`);
  const bundled = Uint8Array.of(13, 37);
  await writeFile(
    sourcePath,
    zipSync({ 'chair.usda': chair, 'textures/seat.png': bundled }, { level: 0 }),
  );
  const frame = await openWritableFixture(
    page,
    'room.usdz',
    Buffer.from(
      zipSync(
        {
          'room.usda': strToU8(`#usda 1.0
(
    defaultPrim = "Room"
)
def Xform "Room"
{
    def Cube "Floor"
    {
        double size = 1
        double3 xformOp:translate = (0, -0.5, 0)
        double3 xformOp:scale = (8, 0.1, 8)
        uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]
    }
}
`),
        },
        { level: 0 },
      ),
    ),
  );
  await expect(frame.locator(readyModel)).toBeVisible();
  const read = async () =>
    (await runSiteTool(frame, 'tesseract_read_view')) as {
      artifactId: string;
      revision: string;
      editing: { fileActions: string[] };
      snapshot: { context: { objects: { name: string; usdPrimPath?: string }[] } };
    };
  const save = frame
    .getByRole('group', { name: 'Review file edit' })
    .getByRole('button', { name: 'Save', exact: true });
  const stage = async (action: object) => {
    const { artifactId, revision } = await read();
    expect(
      await runPreviewTool(frame, 'tesseract_stage_file_edit', { artifactId, revision, action }),
    ).toMatchObject({ status: 'staged', name: 'room.usdz' });
    await expect(save).toBeEnabled();
  };
  expect((await read()).editing.fileActions).toContain('import_usd_asset');
  await stage({
    kind: 'import_usd_asset',
    path: sourcePath,
    name: 'Chair',
    translation: [-1, 0, 0],
  });
  const paths = async () =>
    (await read()).snapshot.context.objects.map(({ usdPrimPath }) => usdPrimPath).sort();
  await expect.poll(paths).toEqual(['/Room/Chair', '/Room/Chair', '/Room/Floor']);
  await stage({
    kind: 'duplicate_usd_part',
    primPath: '/Room/Chair',
    name: 'ChairCopy',
    translation: [2, 0, 0],
  });
  await expect
    .poll(paths)
    .toEqual(['/Room/Chair', '/Room/Chair', '/Room/ChairCopy', '/Room/ChairCopy', '/Room/Floor']);
  const host = page.locator('html');
  await expect(host).not.toHaveAttribute('data-saved-file', /\S/);
  await save.click();
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const files = unzipSync(Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64'));
  expect(Object.keys(files)).toEqual([
    'room.usda',
    '__tesseract_imports/1/chair.usda',
    '__tesseract_imports/1/textures/seat.png',
  ]);
  expect([...files['__tesseract_imports/1/chair.usda']]).toEqual([...chair]);
  expect([...files['__tesseract_imports/1/textures/seat.png']]).toEqual([...bundled]);
  expect(
    Buffer.from(files['room.usda'])
      .toString()
      .match(/@\.\/__tesseract_imports\/1\/chair\.usda@<\/Chair>/g),
  ).toHaveLength(2);
  await expect(frame.locator(readyModel)).toBeVisible();
  await expect.poll(paths).toContain('/Room/ChairCopy');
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
    await runPreviewTool(frame, 'tesseract_stage_file_edit', {
      artifactId: current.artifactId,
      revision: current.revision,
      action: { kind: 'rename_rhino_object', objectId: target.rhinoObjectId, name },
    }),
  ).toMatchObject({ status: 'staged' });

  const object = async () => (await read()).snapshot.context?.objects[0];
  await expect.poll(object).toMatchObject({ name, rhinoObjectId: target.rhinoObjectId });
  const host = page.locator('html');
  expect(await host.getAttribute('data-saved-file')).toBeNull();
  await frame
    .getByRole('group', { name: 'Review file edit' })
    .getByRole('button', { name: 'Save', exact: true })
    .click();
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
    await runPreviewTool(frame, 'tesseract_stage_file_edit', {
      artifactId,
      revision,
      action: { kind: 'rename_fbx_model', modelId: '1001', name: 'Rotor' },
    }),
  ).toMatchObject({ status: 'staged' });
  await frame
    .getByRole('group', { name: 'Review file edit' })
    .getByRole('button', { name: 'Save', exact: true })
    .click();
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
    kind: 'replace_compressed_text',
    find: 'preview fixture',
    replacement: 'autosaved change',
  });
  await frame.getByRole('button', { name: 'notes.txt', exact: true }).click();
  await expect(frame.getByLabel('Text preview')).toContainText('Archive autosaved change');
  const host = page.locator('html');
  await expect(host).toHaveAttribute('data-saved-file', /\S/);
  const bytes = Buffer.from((await host.getAttribute('data-saved-file'))!, 'base64');
  expect(bytes.subarray(0, 6)).toEqual(source.subarray(0, 6));
});

test('SafeWorld office crate renders in the native panel', async ({ page }) => {
  const path = resolve('samples/external/safeworld-office/office_preview.usd');
  test.skip(!existsSync(path), 'Local SafeWorld office scene is optional.');
  const frame = await openNativeFixture(page, path);
  await expect(frame.locator(readyModel)).toBeVisible({ timeout: 20000 });
});

test('a drag just inside a mesh rotates at the camera position', async ({ page }) => {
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
  await page.mouse.wheel(0, -3000);
  const eye = async () => JSON.parse((await canvas.getAttribute('data-test-eye'))!) as number[];
  await expect.poll(async () => (await eye())?.[2]).toBeLessThan(1);
  const before = await eye();
  expect(before[2]).toBeGreaterThan(0.45);
  // Back toward the front wall, cross it, then return to the original interior view.
  const motion = await canvas.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const depth = () => JSON.parse(element.getAttribute('data-test-eye')!)[2] as number;
    const steps: number[] = [];
    for (let i = 0; i < 50; i++) {
      const start = depth();
      element.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: 12,
          clientX: rect.x + rect.width / 2,
          clientY: rect.y + rect.height / 2,
          cancelable: true,
          bubbles: true,
        }),
      );
      steps.push(depth() - start);
    }
    return { steps, end: depth() };
  });
  expect(motion.end).toBeGreaterThan(1);
  expect(motion.steps[0] / motion.steps.at(-1)!).toBeCloseTo(1, 2);
  const slowest = Math.min(...motion.steps) / Math.max(...motion.steps);
  expect(slowest).toBeGreaterThan(0.249);
  expect(slowest).toBeLessThan(0.27);
  await canvas.press('Home');
  await page.mouse.wheel(0, -3000);
  await expect.poll(async () => (await eye())[2]).toBeCloseTo(before[2], 4);
  await page.mouse.down();
  await page.mouse.move(x + 60, y + 12, { steps: 6 });
  await page.mouse.up();
  const after = await eye();
  expect(Math.abs(after[3] - before[3])).toBeGreaterThan(0.05);
  for (let i = 0; i < 3; i++) expect(after[i]).toBeCloseTo(before[i], 4);
});
