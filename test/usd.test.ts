import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { zipSync } from 'fflate';
import { Box3, Mesh, MeshPhysicalMaterial, Points, Vector3 } from 'three';
import { editUsdPrim, listUsdMaterials } from '../src/client/viewers/usd-edits.js';
import { readUsdPackage, writeUsdPackage } from '../src/client/viewers/usdz-edits.js';
import { parseUsd } from '../src/client/viewers/usd.js';
import { partsFromObject } from '../src/client/viewers/model-parts.js';

const buffer = (text: string) => new TextEncoder().encode(text).buffer;
const missing = async (path: string): Promise<ArrayBuffer> => {
  throw new Error(`Missing ${path}`);
};
const scene = (body: string, metadata = '') => buffer(`#usda 1.0\n${metadata}\n${body}\n`);
const meshes = (object: Awaited<ReturnType<typeof parseUsd>>['object']) => {
  const result: Mesh[] = [];
  object.traverse((child) => {
    if (child instanceof Mesh && child.geometry.getAttribute('position')) result.push(child);
  });
  return result;
};
const cube = `def Cube "body"\n{\n double size = 2\n color3f[] primvars:displayColor = [(1, 0, 0)]\n double3 xformOp:translate = (3, 0, 0)\n uniform token[] xformOpOrder = ["xformOp:translate"]\n}`;

test('USD primitives preserve names, material colors, transforms, axis and stage orientation', async () => {
  const parsed = await parseUsd(scene(cube), missing);
  const mesh = meshes(parsed.object)[0];
  assert.equal(mesh.name, 'body');
  assert.equal((mesh.material as MeshPhysicalMaterial).color.getHexString(), 'ff0000');
  assert.deepEqual(
    new Box3().setFromObject(parsed.object).getCenter(new Vector3()).toArray(),
    [3, 0, 0],
  );
  assert.deepEqual(
    new Box3().setFromObject(parsed.object).getSize(new Vector3()).toArray(),
    [2, 2, 2],
  );
  const kinds = ['Sphere', 'Cylinder', 'Cone', 'Capsule', 'Plane'];
  const primitives = await parseUsd(
    scene(
      kinds
        .map(
          (kind) =>
            `def ${kind} "${kind}"\n{\n double radius = 1\n double height = 2\n token axis = "X"\n}`,
        )
        .join('\n'),
      '(\n upAxis = "Z"\n)',
    ),
    missing,
  );
  assert.equal(meshes(primitives.object).length, 5);
  assert.equal(primitives.object.rotation.x, -Math.PI / 2);
  assert.deepEqual(primitives.warnings, []);
});

test('USD polygon meshes preserve geometry and report static animation', async () => {
  const data = scene(
    `def Mesh "triangle"\n{\n point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]\n int[] faceVertexCounts = [3]\n int[] faceVertexIndices = [0, 1, 2]\n double3 xformOp:translate.timeSamples = {\n 0: (0, 0, 0),\n 1: (2, 0, 0)\n }\n}\ndef Shader "texture"\n{\n asset inputs:file = @image.png@\n}`,
  );
  const parsed = await parseUsd(data, missing);
  assert.equal(meshes(parsed.object)[0].geometry.getAttribute('position').count, 3);
  assert(parsed.warnings.some((warning) => warning.includes('initial pose')));
});

test('USD relative references and payloads are loaded without network paths or basename collisions', async () => {
  const requested: string[] = [];
  const files = new Map([
    [
      'assets/root.usda',
      scene(`def Xform "root" (\n prepend references = @../parts/body.usda@\n)\n{\n}`),
    ],
    ['parts/body.usda', scene(cube)],
  ]);
  const data = scene(
    `def Xform "reference" (\n prepend references = @assets/root.usda@\n)\n{\n}\ndef Xform "payload" (\n payload = @parts/body.usda@\n)\n{\n}`,
  );
  const parsed = await parseUsd(data, async (path) => {
    requested.push(path);
    const data = files.get(path);
    if (!data) return missing(path);
    return data;
  });
  assert.deepEqual(requested, ['assets/root.usda', 'parts/body.usda']);
  assert.equal(meshes(parsed.object).length, 2);
  await assert.rejects(
    parseUsd(
      scene(`def Xform "bad" (\n prepend references = @https://example.com/scene.usd@\n)\n{\n}`),
      missing,
    ),
    /Unsupported USD asset path/,
  );
  await assert.rejects(
    parseUsd(scene(`def Xform "bad" (\n prepend references = @missing.usda@\n)\n{\n}`), missing),
    /Couldn’t load USD layer/,
  );
});

test('USD sublayers merge stronger primitive attributes and detect cyclic layers', async () => {
  const sphere = scene('def Sphere "sphere"\n{\n double radius = 1\n}');
  const root = scene('over "sphere"\n{\n double radius = 2\n}', '(\n subLayers = [@base.usda@]\n)');
  const parsed = await parseUsd(root, async () => sphere);
  const size = new Box3().setFromObject(parsed.object).getSize(new Vector3());
  assert(Math.abs(size.x - 4) < 1e-5);
  const cyclic = scene('def Xform "ref" (\n prepend references = @scene.usd@\n)\n{\n}');
  await assert.rejects(
    parseUsd(cyclic, async () => cyclic),
    /Cyclic USD layer reference/,
  );
});

test('USDZ composes internal relative references and rejects traversal, damaged entries and oversized packages', async () => {
  const data = zipSync({
    'layers/root.usda': new Uint8Array(
      scene('def Xform "root" (\n prepend references = @../geometry.usda@\n)\n{\n}'),
    ),
    'geometry.usda': new Uint8Array(scene(cube)),
  });
  const parsed = await parseUsd(data.buffer, missing);
  assert.equal(meshes(parsed.object).length, 1);
  const escaped = zipSync({
    'root.usda': new Uint8Array(
      scene('def Xform "root" (\n prepend references = @../outside.usda@\n)\n{\n}'),
    ),
  });
  await assert.rejects(parseUsd(escaped.buffer, missing), /escapes its package/);
  const bad = data.slice();
  bad[50] ^= 1;
  await assert.rejects(parseUsd(bad.buffer, missing), /ZIP|USD/);
  const huge = zipSync({
    'root.usda': new Uint8Array(scene(cube)),
    padding: new Uint8Array(0),
  });
  // Advertise an oversized member without allocating or expanding it.
  const central = Buffer.from(huge.buffer).lastIndexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  new DataView(huge.buffer).setUint32(central + 24, 256 * 1024 * 1024, true);
  await assert.rejects(parseUsd(huge.buffer, missing), /expands beyond/);
});

test('unused shader declarations leave the texture budget available to visible meshes', async () => {
  const shaders = Array.from(
    { length: 513 },
    (_, i) => `def Shader "Unused${i}"\n{\n asset inputs:file = @unused-${i}.png@\n}`,
  ).join('\n');
  const panel = `#usda 1.0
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
            color3f inputs:diffuseColor = (1, 0, 0)
            color3f inputs:diffuseColor.connect = </Panel/Paint/Image.outputs:rgb>
            token outputs:surface
        }
        def Shader "Image"
        {
            uniform token info:id = "UsdUVTexture"
            asset inputs:file = @paint.png@
            float3 outputs:rgb
        }
    }
}
`.replace('#usda 1.0', '#usda 1.0\n' + shaders);
  const png = Uint8Array.from(
    await readFile(new URL('./fixtures/artifacts/image.png', import.meta.url)),
  );
  const requested: string[] = [];
  const linked = await parseUsd(buffer(panel), async (path) => {
    requested.push(path);
    return png.buffer;
  });
  assert.deepEqual(requested, ['paint.png']);
  assert.deepEqual([...linked.images.keys()], ['paint.png']);
  const packed = zipSync({
    'scene.usda': new Uint8Array(buffer(panel)),
    'paint.png': png,
    'unused-0.png': png,
  });
  assert.deepEqual([...(await parseUsd(packed.buffer, missing)).images.keys()], ['paint.png']);
  const deferred = await parseUsd(buffer(panel), missing, 'scene.usda', true);
  const material = partsFromObject(deferred.object)[0].materials![0];
  assert.deepEqual(material.color, [1, 0, 0]);
  assert.deepEqual(material.mappedColor, [1, 1, 1]);
  assert.equal(material.maps?.map?.image, 'paint.png');
});

test('the preview worker returns geometry without waiting for external texture reads', async () => {
  const input = scene(cube + '\ndef Shader "Image"\n{\n asset inputs:file = @texture.png@\n}');
  let reads = 0;
  const parsed = await parseUsd(
    input,
    async () => {
      reads++;
      throw new Error('Texture not ready');
    },
    'scene.usda',
    true,
  );
  assert.equal(meshes(parsed.object).length, 1);
  assert.equal(reads, 0);
});

test('guide geometry keeps transforms for children with an explicit render purpose', async () => {
  const data = scene(`def Cube "Guide"
{
  uniform token purpose = "guide"
  double3 xformOp:translate = (4, 0, 0)
  def Cube "Hidden"
  {
  }
  def Cube "Shown"
  {
    uniform token purpose = "render"
  }
}`);
  const { object } = await parseUsd(data, missing);
  assert.deepEqual(
    meshes(object).map((mesh) => mesh.name),
    ['Shown'],
  );
  assert.equal(new Box3().setFromObject(object).getCenter(new Vector3()).x, 4);
});

test('local purpose opinions override the referenced prim before guide filtering', async () => {
  const reference = (purpose: string) =>
    scene(
      `def Xform "Instance" (\n prepend references = @asset.usda@</body>\n)\n{\n uniform token purpose = "${purpose}"\n}`,
    );
  const guide = scene(cube.replace('double size', 'uniform token purpose = "guide"\n double size'));
  assert.equal(meshes((await parseUsd(reference('render'), async () => guide)).object).length, 1);
  assert.equal((await parseUsd(reference('guide'), async () => scene(cube))).empty, true);
  const localChild = scene(
    'def Xform "Instance" (\n prepend references = @asset.usda@</body>\n)\n{\n def Cube "Local"\n {\n }\n}',
  );
  assert.equal((await parseUsd(localChild, async () => guide)).empty, true);
});

test('an implicit reference inherits purpose from the default prim with sibling roots present', async () => {
  const parent = scene(
    'def Xform "Instance" (\n prepend references = @asset.usda@\n)\n{\n def Cube "Local"\n {\n }\n}',
  );
  const asset = scene(
    'def Cube "body"\n{\n uniform token purpose = "guide"\n}\ndef Cube "Sibling"\n{\n}',
    '(\n defaultPrim = "body"\n)',
  );
  assert.equal((await parseUsd(parent, async () => asset)).empty, true);
  for (const separator of ['', ' ']) {
    const explicit = buffer(
      new TextDecoder()
        .decode(parent)
        .replace('@asset.usda@', `@asset.usda@${separator}</Sibling>`),
    );
    const parsed = await parseUsd(explicit, async () => asset);
    assert.deepEqual(
      meshes(parsed.object)
        .map((mesh) => mesh.name)
        .sort(),
      ['Local', 'Sibling'],
    );
  }
});

test('a real OpenUSD binary USDC crate renders supported intrinsic geometry', async () => {
  const bytes = await readFile(new URL('./fixtures/simulation/usd-crate.usdc', import.meta.url));
  const parsed = await parseUsd(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    missing,
  );
  const names = meshes(parsed.object)
    .map((mesh) => mesh.name)
    .sort();
  assert.deepEqual(names, ['capsule', 'cone', 'cube', 'cylinder', 'sphere']);
  assert.equal(partsFromObject(parsed.object).length, 5);
  assert(parsed.warnings.some((warning) => warning.includes('BasisCurves')));
  await assert.rejects(parseUsd(new Uint8Array([80, 88, 82, 45, 85, 83, 68, 67]).buffer, missing));
});

test('referenced prim transforms compose instead of overwriting the source transform', async () => {
  const child = scene(`def Xform "asset"\n{\n${cube}\n}`);
  const parent = scene(
    'def Xform "instance" (\n prepend references = @part.usda@</asset/body>\n)\n{\n double3 xformOp:translate = (2, 0, 0)\n uniform token[] xformOpOrder = ["xformOp:translate"]\n}',
  );
  const parsed = await parseUsd(parent, async () => child);
  const center = new Box3().setFromObject(parsed.object).getCenter(new Vector3());
  assert.deepEqual(center.toArray(), [5, 0, 0]);
});

test('USD hidden geometry is omitted and malformed topology fails before composing', async () => {
  const parsed = await parseUsd(
    scene(
      `${cube}\ndef Sphere "hidden"\n{\n token visibility = "invisible"\n double radius = 100\n}`,
    ),
    missing,
  );
  assert.equal(meshes(parsed.object).length, 1);
  await assert.rejects(
    parseUsd(
      scene(
        'def Mesh "invalid"\n{\n point3f[] points = [(0,0,0), (1,0,0), (0,1,0)]\n int[] faceVertexIndices = [0,1,999]\n int[] faceVertexCounts = [3]\n}',
      ),
      missing,
    ),
    /face index/,
  );
});

test('USD Points remain pickable point geometry with their authored positions and transforms', async () => {
  const parsed = await parseUsd(
    scene(
      'def Points "lidar"\n{\n point3f[] points = [(0,0,0), (1,2,3), (-1,0,0)]\n double3 xformOp:translate = (2,0,0)\n uniform token[] xformOpOrder = ["xformOp:translate"]\n}',
    ),
    missing,
  );
  let points: Points | undefined;
  parsed.object.traverse((child) => {
    if (child instanceof Points) points = child;
  });
  assert.equal(points?.name, 'lidar');
  assert.equal(points?.geometry.getAttribute('position').count, 3);
  assert.deepEqual(
    new Box3().setFromObject(parsed.object).getCenter(new Vector3()).toArray(),
    [2, 1, 1.5],
  );
  assert.deepEqual(parsed.warnings, []);
});

test('USDA edits keep the existing transform stack and nested prim definitions', async () => {
  const data = scene(`def Xform "scene"
{
# def Cube "body" { token visibility = "invisible" }
${cube}
    def Cube "other"
    {
        double size = 1
    }
}`);
  const target = '/scene/body';
  const first = await editUsdPrim(
    data,
    'edit.usda',
    { primPath: target, translation: [1, 0, 0], color: '#00ff00' },
    missing,
  );
  const second = await editUsdPrim(
    first.buffer,
    'edit.usda',
    { primPath: target, rotationDegrees: [0, 0, 90], scale: 2 },
    missing,
  );
  const text = new TextDecoder().decode(second);
  assert.match(text, /# def Cube "body" \{ token visibility = "invisible" \}/);
  assert.match(text, /double3 xformOp:translate = \(3, 0, 0\)/);
  assert.match(text, /\["xformOp:transform:tesseract","xformOp:translate"\]/);
  assert.equal(text.match(/matrix4d xformOp:transform:tesseract/g)?.length, 1);
  const edited = await parseUsd(second.buffer, missing);
  const body = meshes(edited.object)[0];
  assert.equal((body.material as MeshPhysicalMaterial).color.getHexString(), '00ff00');
  const bounds = new Box3().setFromObject(body);
  assert.ok(bounds.getCenter(new Vector3()).distanceTo(new Vector3(0, 8, 0)) < 1e-7);
  assert.ok(bounds.getSize(new Vector3()).distanceTo(new Vector3(4, 4, 4)) < 1e-7);
  assert.equal(partsFromObject(edited.object)[0].usdPrimPath, target);

  const hidden = await editUsdPrim(
    second.buffer,
    'edit.usda',
    { primPath: target, visible: false },
    missing,
  );
  assert.deepEqual(
    meshes((await parseUsd(hidden.buffer, missing)).object).map((mesh) => mesh.name),
    ['other'],
  );
  const shown = await editUsdPrim(
    hidden.buffer,
    'edit.usda',
    { primPath: target, visible: true },
    missing,
  );
  assert.equal(meshes((await parseUsd(shown.buffer, missing)).object).length, 2);
});

test('USDZ applies independent axis scales and a native material binding while preserving assets', async () => {
  const data = scene(`
${cube}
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
def Material "Inactive" (active = false) {}
`);
  const image = Uint8Array.of(0, 42, 255).buffer;
  const source = writeUsdPackage(
    new Map([
      ['scene.usda', data],
      ['textures/albedo.png', image],
    ]),
  );
  assert.deepEqual(await listUsdMaterials(source.buffer, 'scene.usdz', missing), {
    paths: ['/Finish'],
    total: 1,
  });
  const result = await editUsdPrim(
    source.buffer,
    'scene.usdz',
    {
      primPath: '/body',
      materialPath: '/Finish',
      scale: [2, 3, 0.5],
    },
    missing,
  );
  const entries = await readUsdPackage(result.buffer);
  assert.deepEqual(entries.get('textures/albedo.png'), image);
  const layer = new TextDecoder().decode(entries.get('scene.usda'));
  assert.match(layer, /prepend apiSchemas = \["MaterialBindingAPI"\]/);
  assert.match(layer, /rel material:binding = <\/Finish>/);
  const edited = await parseUsd(result.buffer, missing, 'scene.usdz');
  const body = meshes(edited.object)[0];
  assert.equal((body.material as MeshPhysicalMaterial).color.getHexString(), '00ff00');
  assert.deepEqual(new Box3().setFromObject(body).getSize(new Vector3()).toArray(), [4, 6, 1]);
  const rebound = await editUsdPrim(
    result.buffer,
    'scene.usdz',
    {
      primPath: '/body',
      materialPath: '/Finish',
    },
    missing,
  );
  assert.deepEqual(rebound, result);
});

test('USDZ adds an override layer for USDC without changing the original crate or assets', async () => {
  const crate = Uint8Array.from(
    await readFile(new URL('./fixtures/simulation/usd-crate.usdc', import.meta.url)),
  );
  const texture = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const source = writeUsdPackage(
    new Map([
      ['layers/scene.usdc', crate.buffer],
      ['textures/appearance.png', texture.buffer],
    ]),
  );
  const sourceObject = (await parseUsd(source.buffer, missing)).object;
  const edit = await editUsdPrim(
    source.buffer,
    'edit.usdz',
    { primPath: '/World/geom/cube', translation: [4, 0, 0], color: '#ff0000' },
    missing,
  );
  const entries = await readUsdPackage(edit.buffer);
  assert.deepEqual(
    [...entries.keys()],
    ['__tesseract_edits.usda', 'layers/scene.usdc', 'textures/appearance.png'],
  );
  assert.deepEqual(entries.get('layers/scene.usdc'), crate.buffer);
  assert.deepEqual(entries.get('textures/appearance.png'), texture.buffer);
  const edited = (await parseUsd(edit.buffer, missing)).object;
  const center = (mesh: Mesh) => new Box3().setFromObject(mesh).getCenter(new Vector3());
  const originalCube = meshes(sourceObject).find((mesh) => mesh.name === 'cube')!;
  const editedCube = meshes(edited).find((mesh) => mesh.name === 'cube')!;
  assert.ok(Math.abs(center(editedCube).x - center(originalCube).x - 4) < 1e-7);
  assert.equal((editedCube.material as MeshPhysicalMaterial).color.getHexString(), 'ff0000');
});

test('USDZ imports and duplicates an embedded model with its authored units, axes, and assets', async () => {
  const stage = scene(
    `def Xform "Room"
{
}`,
    '(\n    defaultPrim = "Room"\n    upAxis = "Y"\n    metersPerUnit = 0.25\n)',
  );
  const model = scene(
    `def Xform "Model"
{
    def Cube "Seat"
    {
        double size = 2
        double3 xformOp:scale = (1, 2, 3)
        uniform token[] xformOpOrder = ["xformOp:scale"]
        rel material:binding = </Model/Finish>
    }
    def Material "Finish"
    {
        token outputs:surface.connect = </Model/Finish/Shader.outputs:surface>
        def Shader "Shader"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0, 1, 0)
            token outputs:surface
        }
        def Shader "Texture"
        {
            uniform token info:id = "UsdUVTexture"
            asset inputs:file = @../images/finish.png@
        }
    }
}`,
    '(\n    defaultPrim = "Model"\n    upAxis = "Z"\n    metersPerUnit = 0.5\n)',
  );
  const texture = Uint8Array.of(12, 34, 56).buffer;
  const source = writeUsdPackage(
    new Map([
      ['layers/asset.usda', model],
      ['images/finish.png', texture],
    ]),
  );
  const destination = writeUsdPackage(
    new Map([
      ['layers/room.usda', stage],
      ['images/finish.png', new ArrayBuffer(1)],
    ]),
  );
  const first = await editUsdPrim(
    destination.buffer,
    'room.usdz',
    {
      kind: 'import_usd_asset',
      source: { name: 'chair.usdz', bytes: source.buffer },
      name: 'Chair',
      translation: [7, 3, -2],
    },
    missing,
  );
  const original = await readUsdPackage(first.buffer);
  const root = new TextDecoder().decode(original.get('layers/room.usda'));
  assert.match(
    root,
    /prepend references = @\.\.\/__tesseract_imports\/1\/layers\/asset.usda@<\/Model>/,
  );
  assert.deepEqual(original.get('__tesseract_imports/1/images/finish.png'), texture);
  assert.deepEqual(original.get('__tesseract_imports/1/layers/asset.usda'), model);
  assert.deepEqual(original.get('images/finish.png'), new ArrayBuffer(1));

  const copy = await editUsdPrim(
    first.buffer,
    'room.usdz',
    {
      kind: 'duplicate_usd_part',
      primPath: '/Room/Chair',
      name: 'SecondChair',
      translation: [8, 0, 0],
    },
    missing,
  );
  const entries = await readUsdPackage(copy.buffer);
  assert.deepEqual([...entries.keys()], [...original.keys()]);
  const preview = await parseUsd(copy.buffer, missing, 'room.usdz');
  const pieces = meshes(preview.object);
  assert.equal(pieces.length, 2);
  assert.deepEqual(
    partsFromObject(preview.object)
      .map(({ usdPrimPath }) => usdPrimPath)
      .sort(),
    ['/Room/Chair', '/Room/SecondChair'],
  );
  const bounds = pieces.map((mesh) => new Box3().setFromObject(mesh));
  const centers = bounds.map((box) => box.getCenter(new Vector3())).sort((a, b) => a.x - b.x);
  assert.ok(centers[0].distanceTo(new Vector3(7, 3, -2)) < 1e-7);
  assert.ok(centers[1].distanceTo(new Vector3(15, 3, -2)) < 1e-7);
  for (const [i, box] of bounds.entries()) {
    assert.ok(box.getSize(new Vector3()).distanceTo(new Vector3(4, 12, 8)) < 1e-7);
    assert.equal((pieces[i].material as MeshPhysicalMaterial).color.getHexString(), '00ff00');
  }
  const second = await editUsdPrim(
    copy.buffer,
    'room.usdz',
    {
      kind: 'import_usd_asset',
      source: { name: 'chair.usdz', bytes: source.buffer },
      name: 'Spare',
    },
    missing,
  );
  const combined = await readUsdPackage(second.buffer);
  assert.deepEqual(combined.get('__tesseract_imports/1/images/finish.png'), texture);
  assert.deepEqual(combined.get('__tesseract_imports/2/images/finish.png'), texture);
});

test('USDZ import rejects out-of-tree bindings and imports a self-contained layer into a binary-root package', async () => {
  const crate = Uint8Array.from(
    await readFile(new URL('./fixtures/simulation/usd-crate.usdc', import.meta.url)),
  ).buffer;
  const destination = writeUsdPackage(new Map([['scene.usdc', crate]]));
  const makeImport = (bytes: ArrayBuffer) => ({
    kind: 'import_usd_asset' as const,
    name: 'Chair',
    parentPath: '/World',
    source: { name: 'chair.usda', bytes },
  });
  const boundOutside = scene(`def Cube "Chair"
{
    rel material:binding = </Other>
}
def Material "Other"
{
}`);
  await assert.rejects(
    editUsdPrim(destination.buffer, 'room.usdz', makeImport(boundOutside), missing),
    /outside its model tree/,
  );
  const model = scene(`def Cube "Seat"
{
    double size = 2
}`);
  const output = await editUsdPrim(destination.buffer, 'room.usdz', makeImport(model), missing);
  const files = await readUsdPackage(output.buffer);
  assert.deepEqual(files.get('scene.usdc'), crate);
  assert.deepEqual(files.get('__tesseract_imports/1/chair.usda'), model);
  const parsed = await parseUsd(output.buffer, missing, 'room.usdz');
  assert.ok(
    partsFromObject(parsed.object).some(({ usdPrimPath }) => usdPrimPath === '/World/Chair'),
  );
});

test('USDA adds and resizes a primitive, then deactivates and restores a selected group', async () => {
  let data = scene(`def Xform "Stage"
{
    def Xform "Group" (
        kind = "group"
    )
    {
        ${cube}
    }
}`);
  const edit = async (action: Parameters<typeof editUsdPrim>[2]) => {
    data = (await editUsdPrim(data, 'scene.usda', action, missing)).buffer;
    return meshes((await parseUsd(data, missing)).object).map((mesh) => mesh.name);
  };
  const primPath = '/Stage/Tool';
  assert.deepEqual(
    await edit({
      kind: 'add_usd_part',
      primPath,
      shape: { type: 'Cube', dimensions: { size: 2 } },
    }),
    ['Tool', 'body'],
  );
  await edit({ primPath, dimensions: { size: 4 } });
  const [tool] = meshes((await parseUsd(data, missing)).object);
  assert.deepEqual(new Box3().setFromObject(tool).getSize(new Vector3()).toArray(), [4, 4, 4]);
  assert.deepEqual(await edit({ kind: 'remove_usd_part', primPath: '/Stage/Group' }), ['Tool']);
  assert.match(new TextDecoder().decode(data), /active = false/);
  assert.match(new TextDecoder().decode(data), /kind = "group"/);
  assert.deepEqual(
    await edit({ kind: 'remove_usd_part', primPath: '/Stage/Group', restore: true }),
    ['Tool', 'body'],
  );
  await assert.rejects(
    edit({ kind: 'add_usd_part', primPath, shape: { type: 'Sphere' } }),
    /already exists/,
  );
});

test('USD adds triangle meshes and duplicates independently editable geometry', async () => {
  const source = scene(cube);
  const added = await editUsdPrim(
    source,
    'scene.usda',
    {
      kind: 'add_usd_part',
      primPath: '/Blade',
      shape: {
        type: 'Mesh',
        points: [
          [0, 0, 0],
          [1, 0, 0],
          [0, 1, 0],
        ],
        triangles: [[0, 1, 2]],
      },
    },
    missing,
  );
  const duplicated = await editUsdPrim(
    added.buffer,
    'scene.usda',
    {
      kind: 'duplicate_usd_part',
      primPath: '/Blade',
      name: 'Copy',
      translation: [2, 0, 0],
    },
    missing,
  );
  const removed = await editUsdPrim(
    duplicated.buffer,
    'scene.usda',
    {
      kind: 'remove_usd_part',
      primPath: '/Blade',
    },
    missing,
  );
  const parts = partsFromObject((await parseUsd(removed.buffer, missing)).object);
  assert.deepEqual(
    parts.map((part) => part.usdPrimPath),
    ['/body', '/Copy/Blade'],
  );
  const copy = parts[1].attributes.position.array;
  assert.equal(copy[0], 2);
  assert.deepEqual([...copy.slice(0, 9)], [2, 0, 0, 3, 0, 0, 2, 1, 0]);
});

test('USDZ duplicates and removes a binary part while retaining the crate', async () => {
  const crate = Uint8Array.from(
    await readFile(new URL('./fixtures/simulation/usd-crate.usdc', import.meta.url)),
  );
  const source = writeUsdPackage(new Map([['scene.usdc', crate.buffer]]));
  const duplicate = await editUsdPrim(
    source.buffer,
    'scene.usdz',
    {
      kind: 'duplicate_usd_part',
      primPath: '/World/geom/cube',
      name: 'SecondCube',
      translation: [5, 0, 0],
    },
    missing,
  );
  const output = await editUsdPrim(
    duplicate.buffer,
    'scene.usdz',
    {
      kind: 'remove_usd_part',
      primPath: '/World/geom/cube',
    },
    missing,
  );
  assert.deepEqual((await readUsdPackage(output.buffer)).get('scene.usdc'), crate.buffer);
  const parts = partsFromObject((await parseUsd(output.buffer, missing)).object);
  assert(!parts.some((part) => part.usdPrimPath === '/World/geom/cube'));
  assert(parts.some((part) => part.usdPrimPath === '/World/geom/SecondCube/cube'));
});

test('removing the last USD part yields an intentionally empty scene', async () => {
  const removed = await editUsdPrim(
    scene(cube),
    'scene.usda',
    {
      kind: 'remove_usd_part',
      primPath: '/body',
    },
    missing,
  );
  const parsed = await parseUsd(removed.buffer, missing);
  assert.equal(parsed.empty, true);
  assert.equal(meshes(parsed.object).length, 0);
});

test('compressed USD paths support thousands of sibling prims with properties', async () => {
  const { CrateArrayParser } = await import('../src/client/viewers/usdc-parser.js');
  const parser = new CrateArrayParser();
  const count = 16000;
  const indices = Int32Array.from({ length: 1 + count * 2 }, (_, i) => i);
  const tokens = new Int32Array(indices.length);
  const jumps = new Int32Array(indices.length).fill(-2);
  parser.tokens = ['', 'Box', 'size'];
  parser.paths = [];
  jumps[0] = -1;
  for (let i = 1; i < indices.length; i += 2) {
    tokens[i] = 1;
    tokens[i + 1] = -2;
    jumps[i] = i + 2 < indices.length ? 2 : -1;
  }
  parser._buildPathsFromCompressed(indices, tokens, jumps);
  assert.equal(parser.paths.length, indices.length);
  assert.equal(parser.paths.at(-1), '/Box.size');
});
