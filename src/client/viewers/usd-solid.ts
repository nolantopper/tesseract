import { readStlMesh, stlTriangleLimit, writeStlMesh, type StlPoint } from './stl-mesh';
import { usdPrimPath, type UsdSpecs } from './usd';

export const usdMeshGeometry = [
  'points',
  'faceVertexCounts',
  'faceVertexIndices',
  'extent',
] as const;
const safeProperties = new Set<string>([
  ...usdMeshGeometry,
  'subdivisionScheme',
  'orientation',
  'doubleSided',
  'purpose',
  'visibility',
  'xformOpOrder',
  'material:binding',
  'primvars:displayColor',
  'primvars:displayOpacity',
]);

function meshBounds(positions: Float32Array) {
  const min: StlPoint = [Infinity, Infinity, Infinity];
  const max: StlPoint = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i++) {
    const axis = i % 3;
    min[axis] = Math.min(min[axis], positions[i]);
    max[axis] = Math.max(max[axis], positions[i]);
  }
  return { min, max };
}

export function readUsdSolid(specs: UsdSpecs, path: string) {
  const prim = specs[path];
  if (!usdPrimPath.test(path) || prim?.fields.typeName !== 'Mesh')
    throw new Error('Choose a USD Mesh prim for solid editing.');
  const unsupported = () =>
    new Error(
      'USD solid edits require a static triangle mesh with subdivision off and no UVs, normals, dependent primvars, or child prims.',
    );
  for (let ancestor = path; ancestor; ancestor = ancestor.slice(0, ancestor.lastIndexOf('/'))) {
    const fields = specs[ancestor]?.fields;
    if (
      !fields ||
      fields.active === false ||
      fields.instanceable === true ||
      fields.references ||
      fields.payload ||
      fields.inheritPaths ||
      fields.specializes ||
      fields.variantSelection ||
      fields.variantSetNames
    )
      throw unsupported();
  }
  const prefix = `${path}.`;
  for (const [key, { fields }] of Object.entries(specs)) {
    if (key.startsWith(`${path}/`) || key.startsWith(`${path}{`)) throw unsupported();
    if (!key.startsWith(prefix)) continue;
    const property = key.slice(prefix.length);
    if (property.startsWith('xformOp:')) continue;
    if (!safeProperties.has(property) || fields.timeSamples || fields.connectionPaths)
      throw unsupported();
    if (
      property.startsWith('primvars:') &&
      ((fields.interpolation && fields.interpolation !== 'constant') ||
        fields.default?.length !== (property === 'primvars:displayColor' ? 3 : 1))
    )
      throw unsupported();
  }
  const attr = (key: string) => specs[`${prefix}${key}`]?.fields.default;
  const points = attr('points');
  const counts = attr('faceVertexCounts');
  const indices = attr('faceVertexIndices');
  if (
    attr('subdivisionScheme') !== 'none' ||
    (attr('orientation') ?? 'rightHanded') !== 'rightHanded' ||
    !Array.isArray(points) ||
    points.length < 9 ||
    points.length % 3 ||
    points.length > 9 * stlTriangleLimit ||
    !Array.isArray(counts) ||
    !counts.length ||
    counts.length > stlTriangleLimit ||
    counts.some((count) => count !== 3) ||
    !Array.isArray(indices) ||
    indices.length !== counts.length * 3 ||
    indices.some((index) => !Number.isSafeInteger(index) || index < 0 || index >= points.length / 3)
  )
    throw unsupported();
  const positions = Float32Array.from(points);
  if (!positions.every(Number.isFinite)) throw new Error('USD mesh has invalid points.');
  return { positions, indices: Uint32Array.from(indices), hasExtent: attr('extent') !== undefined };
}

export function usdSolidInput(specs: UsdSpecs, path: string) {
  const { positions, indices } = readUsdSolid(specs, path);
  return { bytes: writeStlMesh(positions, indices), bounds: meshBounds(positions) };
}

export function usdSolidOpinions(bytes: ArrayBuffer, hasExtent: boolean) {
  const { positions, indices } = readStlMesh(bytes);
  const points: string[] = [];
  for (let i = 0; i < positions.length; i += 3)
    points.push(`(${positions[i]}, ${positions[i + 1]}, ${positions[i + 2]})`);
  const opinions = new Map([
    ['points', { type: 'point3f[]', value: `[${points.join(', ')}]` }],
    [
      'faceVertexCounts',
      {
        type: 'int[]',
        value: `[${Array(indices.length / 3)
          .fill(3)
          .join(', ')}]`,
      },
    ],
    ['faceVertexIndices', { type: 'int[]', value: `[${indices.join(', ')}]` }],
  ]);
  if (hasExtent) {
    const { min, max } = meshBounds(positions);
    opinions.set('extent', {
      type: 'float3[]',
      value: `[(${min.join(', ')}), (${max.join(', ')})]`,
    });
  }
  return opinions;
}
